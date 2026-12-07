// Provider adapters. Internal (neutral) conversation format:
//   { role: 'user', content: [ {type:'text',text} | {type:'image',mediaType,data} ] }
//   { role: 'assistant', content: [ {type:'text',text} | {type:'thinking',text} | {type:'tool_call',id,name,input,error?} ],
//     raw?: { kind: 'anthropic'|'gemini', data } }      // provider-native blocks replayed verbatim
//   { role: 'tool', results: [ {id, name, content:[text|image blocks], isError} ] }
//
// Each adapter: stream({ profile, system, messages, tools, signal, emit }) -> { content, raw, stopReason, usage }
// emit(event): {type:'text', delta} | {type:'thinking', delta} | {type:'tool_start', id, name} | {type:'tool_input', id, delta}

import { t } from './i18n.js';

export const PRESETS = {
  anthropic: { label: 'Anthropic (Claude)', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5', keyHint: 'sk-ant-…' },
  openai: { label: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: '', keyHint: 'sk-…' },
  gemini: { label: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: '', keyHint: 'AIza…' },
  openrouter: { label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: '', keyHint: 'sk-or-…' },
  groq: { label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: '', keyHint: 'gsk_…' },
  deepseek: { label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: '', keyHint: 'sk-…' },
  mistral: { label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', model: '', keyHint: '' },
  xai: { label: 'xAI (Grok)', kind: 'openai', baseUrl: 'https://api.x.ai/v1', model: '', keyHint: 'xai-…' },
  together: { label: 'Together AI', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', model: '', keyHint: '' },
  ollama: { label: 'Ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1', model: '', keyHint: '—', noKey: true },
  lmstudio: { label: 'LM Studio', kind: 'openai', baseUrl: 'http://localhost:1234/v1', model: '', keyHint: '—', noKey: true },
  custom: { label: 'Custom (OpenAI-compatible)', kind: 'openai', baseUrl: '', model: '', keyHint: '' },
  'custom-anthropic': { label: 'Custom (Anthropic-compatible)', kind: 'anthropic', baseUrl: '', model: '', keyHint: '' },
};

const trimSlash = (u) => String(u || '').replace(/\/+$/, '');

async function httpError(res) {
  let detail = '';
  try {
    const body = await res.text();
    try {
      const j = JSON.parse(body);
      detail = j.error?.message || j.error?.error?.message || j.message || (typeof j.error === 'string' ? j.error : '') || body;
    } catch {
      detail = body;
    }
  } catch {}
  const hint =
    res.status === 401 || res.status === 403
      ? t('prov.checkKey') + (res.status === 403 && /localhost|127\.0\.0\.1/.test(res.url) ? t('prov.ollama') : '')
      : res.status === 404
        ? t('prov.badModel')
        : res.status === 429
          ? t('prov.rate')
          : '';
  const err = new Error(`HTTP ${res.status}: ${String(detail).slice(0, 600)}${hint}`);
  err.status = res.status;
  err.detail = String(detail);
  return err;
}

// Generic SSE reader: calls onEvent(eventName, dataString) for each event.
async function readSSE(res, onEvent, signal) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const flush = (block) => {
    let ev = 'message';
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length) onEvent(ev, data.join('\n'));
  };
  while (true) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
      flush(block);
    }
  }
  if (buf.trim()) flush(buf);
}

function parseArgs(str) {
  if (!str || !str.trim()) return { input: {} };
  try {
    const v = JSON.parse(str);
    if (v && typeof v === 'object' && !Array.isArray(v)) return { input: v };
    return { input: {}, error: 'Tool input must be a JSON object.' };
  } catch {
    return { input: {}, error: 'INVALID_JSON: tool input could not be parsed (possibly truncated). Re-issue the call with valid JSON.' };
  }
}

function toolResultText(r) {
  const t = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return t || (r.content.some((c) => c.type === 'image') ? '(image attached)' : '(no output)');
}

// =================================================================== Anthropic

const ADAPTIVE_RE = /claude-(fable|mythos|opus-5|opus-4-[678]|sonnet-5|sonnet-4-6|haiku-5)/;
const FALLBACK_RE = /claude-(fable-5-[12]|mythos-5-[12]|opus-5|sonnet-5-5)/;

function anthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({
        role: 'user',
        content: m.content.map((c) =>
          c.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: c.mediaType, data: c.data } } : { type: 'text', text: c.text },
        ),
      });
    } else if (m.role === 'assistant') {
      if (m.raw?.kind === 'anthropic') {
        out.push({ role: 'assistant', content: m.raw.data });
      } else {
        const content = [];
        for (const c of m.content) {
          if (c.type === 'text' && c.text) content.push({ type: 'text', text: c.text });
          if (c.type === 'tool_call') content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input || {} });
        }
        if (!content.length) content.push({ type: 'text', text: '(no content)' });
        out.push({ role: 'assistant', content });
      }
    } else if (m.role === 'tool') {
      out.push({
        role: 'user',
        content: m.results.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.id,
          is_error: !!r.isError,
          content: r.content.map((c) =>
            c.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: c.mediaType, data: c.data } } : { type: 'text', text: c.text || ' ' },
          ),
        })),
      });
    }
  }
  return out;
}

async function anthropicStream({ profile, system, messages, tools, signal, emit }) {
  const base = trimSlash(profile.baseUrl || 'https://api.anthropic.com');
  const firstParty = /api\.anthropic\.com/.test(base);
  const model = profile.model;
  const body = {
    model,
    max_tokens: Number(profile.maxTokens) || 32000,
    system,
    messages: anthropicMessages(messages),
    stream: true,
    cache_control: { type: 'ephemeral' },
  };
  if (tools.length) {
    body.tools = tools.map((t) => {
      const d = { name: t.name, description: t.description, input_schema: t.input_schema };
      if (firstParty) d.eager_input_streaming = true;
      return d;
    });
  }
  if (profile.thinking !== 'off' && ADAPTIVE_RE.test(model)) {
    body.thinking = { type: 'adaptive', display: 'summarized' };
  }
  if (profile.effort) body.output_config = { effort: profile.effort };

  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (profile.apiKey) headers['x-api-key'] = profile.apiKey;
  const useFallback = firstParty && profile.fallbacks !== false && FALLBACK_RE.test(model);
  if (useFallback) {
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    body.fallbacks = 'default';
  }

  let res = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!res.ok && res.status === 400 && useFallback) {
    const err = await httpError(res);
    if (!/fallback/i.test(err.detail)) throw err;
    delete body.fallbacks;
    delete headers['anthropic-beta'];
    res = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify(body), signal });
  }
  if (!res.ok) throw await httpError(res);

  const blocks = []; // raw blocks being built
  const partial = new Map(); // index -> json string
  let stopReason = null;
  let stopDetails = null;
  const usage = { input: 0, output: 0, cacheRead: 0 };
  let streamError = null;

  await readSSE(
    res,
    (ev, data) => {
      let d;
      try {
        d = JSON.parse(data);
      } catch {
        return;
      }
      switch (d.type) {
        case 'message_start': {
          const u = d.message?.usage || {};
          usage.input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
          usage.cacheRead = u.cache_read_input_tokens || 0;
          break;
        }
        case 'content_block_start': {
          const b = { ...d.content_block };
          if (b.type === 'tool_use') {
            b.input = {};
            partial.set(d.index, '');
            emit({ type: 'tool_start', id: b.id, name: b.name });
          }
          if (b.type === 'text') b.text = b.text || '';
          if (b.type === 'thinking') b.thinking = b.thinking || '';
          blocks[d.index] = b;
          break;
        }
        case 'content_block_delta': {
          const b = blocks[d.index];
          const dl = d.delta || {};
          if (!b) break;
          if (dl.type === 'text_delta') {
            b.text += dl.text;
            emit({ type: 'text', delta: dl.text });
          } else if (dl.type === 'thinking_delta') {
            b.thinking += dl.thinking;
            emit({ type: 'thinking', delta: dl.thinking });
          } else if (dl.type === 'signature_delta') {
            b.signature = (b.signature || '') + dl.signature;
          } else if (dl.type === 'input_json_delta') {
            partial.set(d.index, partial.get(d.index) + dl.partial_json);
            emit({ type: 'tool_input', id: b.id, delta: dl.partial_json });
          } else if (dl.type === 'citations_delta') {
            (b.citations = b.citations || []).push(dl.citation);
          }
          break;
        }
        case 'content_block_stop': {
          const b = blocks[d.index];
          if (b && b.type === 'tool_use') {
            const p = parseArgs(partial.get(d.index));
            b.input = p.input;
            if (p.error) b.__error = p.error;
          }
          break;
        }
        case 'message_delta':
          if (d.delta?.stop_reason) stopReason = d.delta.stop_reason;
          if (d.delta?.stop_details) stopDetails = d.delta.stop_details;
          if (d.usage?.output_tokens) usage.output = d.usage.output_tokens;
          break;
        case 'error':
          streamError = new Error(d.error?.message || 'Stream error');
          break;
      }
    },
    signal,
  );
  if (streamError) throw streamError;

  const raw = blocks.filter(Boolean);
  const content = [];
  for (const b of raw) {
    if (b.type === 'text' && b.text) content.push({ type: 'text', text: b.text });
    else if (b.type === 'thinking' && b.thinking) content.push({ type: 'thinking', text: b.thinking });
    else if (b.type === 'tool_use') content.push({ type: 'tool_call', id: b.id, name: b.name, input: b.input, error: b.__error });
  }
  const cleanRaw = raw.map((b) => {
    if (b.type !== 'tool_use') return b;
    const { __error, ...rest } = b;
    return rest;
  });
  if (stopReason === 'refusal') {
    content.push({ type: 'text', text: `\n\n_${t('prov.refused')}${stopDetails?.category ? ` (${stopDetails.category})` : ''}._` });
  }
  return { content, raw: { kind: 'anthropic', data: cleanRaw }, stopReason, usage };
}

async function anthropicModels(profile) {
  const base = trimSlash(profile.baseUrl || 'https://api.anthropic.com');
  const res = await fetch(`${base}/v1/models?limit=1000`, {
    headers: { 'x-api-key': profile.apiKey || '', 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
  });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  return (j.data || []).map((m) => m.id);
}

// =================================================================== OpenAI-compatible

function openaiMessages(system, messages, profile) {
  const vision = profile.vision !== false;
  const keepReasoning = /deepseek/i.test(profile.baseUrl || '');
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') {
      const parts = m.content
        .filter((c) => c.type === 'text' || vision)
        .map((c) => (c.type === 'image' ? { type: 'image_url', image_url: { url: `data:${c.mediaType};base64,${c.data}` } } : { type: 'text', text: c.text }));
      out.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
    } else if (m.role === 'assistant') {
      const txt = m.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
      const calls = m.content.filter((c) => c.type === 'tool_call');
      const msg = { role: 'assistant', content: txt || (calls.length ? null : ' ') };
      if (calls.length) {
        msg.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input || {}) } }));
      }
      if (keepReasoning) {
        const r = m.content.filter((c) => c.type === 'thinking').map((c) => c.text).join('');
        if (r) msg.reasoning_content = r;
      }
      out.push(msg);
    } else if (m.role === 'tool') {
      const images = [];
      for (const r of m.results) {
        out.push({ role: 'tool', tool_call_id: r.id, content: (r.isError ? 'ERROR: ' : '') + toolResultText(r) });
        for (const c of r.content) if (c.type === 'image') images.push(c);
      }
      if (images.length && vision) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: 'Image(s) returned by the tool call(s) above:' },
            ...images.map((c) => ({ type: 'image_url', image_url: { url: `data:${c.mediaType};base64,${c.data}` } })),
          ],
        });
      }
    }
  }
  return out;
}

async function openaiStream({ profile, system, messages, tools, signal, emit }) {
  const base = trimSlash(profile.baseUrl);
  if (!base) throw new Error(t('prov.noBase'));
  const body = {
    model: profile.model,
    messages: openaiMessages(system, messages, profile),
    stream: true,
  };
  if (tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));
  }
  if (/api\.openai\.com|openrouter\.ai/.test(base)) body.stream_options = { include_usage: true };
  if (profile.maxTokens && !/api\.openai\.com/.test(base)) body.max_tokens = Number(profile.maxTokens);
  if (profile.maxTokens && /api\.openai\.com/.test(base)) body.max_completion_tokens = Number(profile.maxTokens);
  if (profile.effort && /api\.openai\.com|openrouter\.ai/.test(base)) body.reasoning_effort = profile.effort === 'max' || profile.effort === 'xhigh' ? 'high' : profile.effort;

  const headers = { 'content-type': 'application/json' };
  if (profile.apiKey) headers.authorization = `Bearer ${profile.apiKey}`;
  if (/openrouter\.ai/.test(base)) {
    headers['HTTP-Referer'] = 'https://github.com/omni-browser-agent';
    headers['X-Title'] = 'Omni Browser Agent';
  }
  const res = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!res.ok) throw await httpError(res);

  let textOut = '';
  let thinking = '';
  const calls = []; // index -> {id,name,args}
  let stopReason = null;
  const usage = { input: 0, output: 0 };
  let streamError = null;

  await readSSE(
    res,
    (_ev, data) => {
      if (data === '[DONE]') return;
      let d;
      try {
        d = JSON.parse(data);
      } catch {
        return;
      }
      if (d.error) {
        streamError = new Error(d.error.message || JSON.stringify(d.error));
        return;
      }
      if (d.usage) {
        usage.input = d.usage.prompt_tokens || usage.input;
        usage.output = d.usage.completion_tokens || usage.output;
      }
      const ch = d.choices && d.choices[0];
      if (!ch) return;
      const dl = ch.delta || {};
      const r = dl.reasoning_content ?? dl.reasoning;
      if (typeof r === 'string' && r) {
        thinking += r;
        emit({ type: 'thinking', delta: r });
      }
      if (typeof dl.content === 'string' && dl.content) {
        textOut += dl.content;
        emit({ type: 'text', delta: dl.content });
      }
      for (const tc of dl.tool_calls || []) {
        const i = tc.index ?? calls.length;
        if (!calls[i]) {
          calls[i] = { id: tc.id || `call_${Date.now()}_${i}`, name: '', args: '' };
        }
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) {
          const first = !calls[i].name;
          calls[i].name += tc.function.name;
          if (first) emit({ type: 'tool_start', id: calls[i].id, name: calls[i].name });
        }
        if (tc.function?.arguments) {
          calls[i].args += tc.function.arguments;
          emit({ type: 'tool_input', id: calls[i].id, delta: tc.function.arguments });
        }
      }
      if (ch.finish_reason) stopReason = ch.finish_reason;
    },
    signal,
  );
  if (streamError) throw streamError;

  const content = [];
  if (thinking) content.push({ type: 'thinking', text: thinking });
  if (textOut) content.push({ type: 'text', text: textOut });
  for (const c of calls.filter(Boolean)) {
    const p = parseArgs(c.args);
    content.push({ type: 'tool_call', id: c.id, name: c.name, input: p.input, error: p.error });
  }
  return { content, raw: null, stopReason, usage };
}

async function openaiModels(profile) {
  const base = trimSlash(profile.baseUrl);
  const headers = {};
  if (profile.apiKey) headers.authorization = `Bearer ${profile.apiKey}`;
  const res = await fetch(`${base}/models`, { headers });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  return (j.data || j.models || []).map((m) => m.id || m.name).filter(Boolean).sort();
}

// =================================================================== Gemini

function geminiSchema(s) {
  if (Array.isArray(s)) return s.map(geminiSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'anyOf' || k === 'oneOf') continue;
    if (k === 'type' && Array.isArray(v)) {
      const nonNull = v.filter((x) => x !== 'null');
      out.type = nonNull.length === 1 ? nonNull[0] : 'string';
      continue;
    }
    out[k] = geminiSchema(v);
  }
  const union = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
  if (union && !out.properties) {
    const nonNull = union.filter((x) => x && x.type !== 'null').map(geminiSchema);
    if (nonNull.length === 1) {
      const merged = { ...nonNull[0], ...out };
      if (!merged.description && nonNull[0].description) merged.description = nonNull[0].description;
      return merged;
    }
    if (nonNull.length > 1) {
      const types = [...new Set(nonNull.map((x) => x.type).filter(Boolean))];
      if (!out.type) out.type = types.length === 1 ? types[0] : 'string';
      if (!out.description) {
        const desc = nonNull.map((x) => x.description).filter(Boolean).join('; ');
        if (desc) out.description = desc;
      }
      if (types.length === 1 && types[0] === 'object') {
        const props = Object.assign({}, ...nonNull.map((x) => x.properties || {}));
        if (Object.keys(props).length) out.properties = props;
      }
    }
  }
  return out;
}

function geminiContents(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({
        role: 'user',
        parts: m.content.map((c) => (c.type === 'image' ? { inlineData: { mimeType: c.mediaType, data: c.data } } : { text: c.text })),
      });
    } else if (m.role === 'assistant') {
      if (m.raw?.kind === 'gemini') {
        out.push({ role: 'model', parts: m.raw.data });
      } else {
        const parts = [];
        for (const c of m.content) {
          if (c.type === 'text' && c.text) parts.push({ text: c.text });
          if (c.type === 'tool_call') parts.push({ functionCall: { name: c.name, args: c.input || {} } });
        }
        out.push({ role: 'model', parts: parts.length ? parts : [{ text: ' ' }] });
      }
    } else if (m.role === 'tool') {
      const parts = [];
      const images = [];
      for (const r of m.results) {
        const fr = { name: r.name, response: r.isError ? { error: toolResultText(r) } : { result: toolResultText(r) } };
        if (r.gid) fr.id = r.gid;
        parts.push({ functionResponse: fr });
        for (const c of r.content) if (c.type === 'image') images.push({ inlineData: { mimeType: c.mediaType, data: c.data } });
      }
      out.push({ role: 'user', parts: [...parts, ...images] });
    }
  }
  return out;
}

async function geminiStream({ profile, system, messages, tools, signal, emit }) {
  const base = trimSlash(profile.baseUrl || 'https://generativelanguage.googleapis.com/v1beta');
  const model = String(profile.model || '').replace(/^models\//, '');
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: geminiContents(messages),
  };
  if (tools.length) {
    body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: geminiSchema(t.input_schema) })) }];
  }
  const gen = {};
  if (profile.maxTokens) gen.maxOutputTokens = Number(profile.maxTokens);
  if (profile.thinking !== 'off') gen.thinkingConfig = { includeThoughts: true };
  if (Object.keys(gen).length) body.generationConfig = gen;

  const res = await fetch(`${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': profile.apiKey || '' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw await httpError(res);

  const rawParts = [];
  const content = [];
  let textOut = '';
  let thinking = '';
  let stopReason = null;
  const usage = { input: 0, output: 0 };
  let n = 0;

  await readSSE(
    res,
    (_ev, data) => {
      let d;
      try {
        d = JSON.parse(data);
      } catch {
        return;
      }
      if (d.error) throw new Error(d.error.message);
      if (d.usageMetadata) {
        usage.input = d.usageMetadata.promptTokenCount || usage.input;
        usage.output = (d.usageMetadata.candidatesTokenCount || 0) + (d.usageMetadata.thoughtsTokenCount || 0);
      }
      const cand = d.candidates && d.candidates[0];
      if (!cand) return;
      if (cand.finishReason) stopReason = cand.finishReason;
      for (const p of cand.content?.parts || []) {
        rawParts.push(p);
        if (p.functionCall) {
          const id = p.functionCall.id || `g_${Date.now()}_${n++}`;
          emit({ type: 'tool_start', id, name: p.functionCall.name });
          content.push({ type: 'tool_call', id, gid: p.functionCall.id, name: p.functionCall.name, input: p.functionCall.args || {} });
        } else if (typeof p.text === 'string') {
          if (p.thought) {
            thinking += p.text;
            emit({ type: 'thinking', delta: p.text });
          } else {
            textOut += p.text;
            emit({ type: 'text', delta: p.text });
          }
        }
      }
    },
    signal,
  );
  const final = [];
  if (thinking) final.push({ type: 'thinking', text: thinking });
  if (textOut) final.push({ type: 'text', text: textOut });
  final.push(...content);
  if (!final.length && stopReason && stopReason !== 'STOP') final.push({ type: 'text', text: `_${t('prov.empty', { reason: stopReason })}_` });
  return { content: final, raw: { kind: 'gemini', data: rawParts }, stopReason, usage };
}

async function geminiModels(profile) {
  const base = trimSlash(profile.baseUrl || 'https://generativelanguage.googleapis.com/v1beta');
  const res = await fetch(`${base}/models?pageSize=1000`, { headers: { 'x-goog-api-key': profile.apiKey || '' } });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  return (j.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .sort();
}

// =================================================================== public

const ADAPTERS = {
  anthropic: { stream: anthropicStream, models: anthropicModels },
  openai: { stream: openaiStream, models: openaiModels },
  gemini: { stream: geminiStream, models: geminiModels },
};

export function kindOf(profile) {
  return profile.kind || PRESETS[profile.preset]?.kind || 'openai';
}

export function streamChat(args) {
  return ADAPTERS[kindOf(args.profile)].stream(args);
}

export function listModels(profile) {
  if (kindOf(profile) === 'local') return Promise.resolve(profile.models || ['default']);
  return ADAPTERS[kindOf(profile)].models(profile);
}

// The tool result carries Gemini's call id so it can be echoed back.
export function geminiCallId(call) {
  return call.gid;
}
