const http = require('http');
const PAGE = `<!doctype html><html><head><title>Omni Test Page</title></head><body>
<h1>Test Formu</h1>
<label for="ad">Ad</label><input id="ad" placeholder="Adın">
<select id="sehir"><option value="ist">İstanbul</option><option value="ank">Ankara</option></select>
<label><input type="checkbox" id="ok"> Kabul ediyorum</label>
<button id="inc" onclick="c.textContent=+c.textContent+1">Artır</button>
<p>Sayaç: <span id="c">0</span></p>
<script>console.log('page loaded'); </script>
</body></html>`;
const log = [];
function sseRaw(res, chunks, delay = 5) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let i = 0;
  const next = () => {
    if (i >= chunks.length) return res.end();
    res.write(chunks[i++]);
    setTimeout(next, delay);
  };
  next();
}
const oaiChunk = (delta, finish) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish || null }] })}\n\n`;
function oaiToolCalls(calls) {
  const out = [];
  calls.forEach((c, i) => {
    const args = JSON.stringify(c.args);
    out.push(oaiChunk({ tool_calls: [{ index: i, id: 'call_' + i + '_' + Date.now(), type: 'function', function: { name: c.name, arguments: '' } }] }));
    for (let k = 0; k < args.length; k += 7) out.push(oaiChunk({ tool_calls: [{ index: i, function: { arguments: args.slice(k, k + 7) } }] }));
  });
  out.push(oaiChunk({}, 'tool_calls'));
  out.push('data: [DONE]\n\n');
  return out;
}
const refOf = (text, re) => {
  const m = text.match(re);
  return m && m[1];
};

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.url === '/page' || req.url.startsWith('/page?')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(PAGE);
      }
      if (req.url === '/log/reset') { log.length = 0; res.writeHead(200); return res.end('ok'); }
      if (req.url === '/log') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(log));
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'mock-gpt' }, { id: 'mock-gpt-mini' }] }));
      }
      if (req.url === '/v1/chat/completions') {
        const b = JSON.parse(body);
        const nTool = b.messages.filter((m) => m.role === 'tool').length;
        // "yavaş" (slow) in the task: stream slowly, so that several chats are running at the same time.
        const slow = body.includes('yavaş');
        const sse = (r, chunks) => sseRaw(r, chunks, slow ? 45 : 5);
        const tt = b.messages.filter((m) => m.role === 'tool').map((t) => t.content).join('\n');
        log.push({ api: 'openai', nTool, tools: (b.tools || []).length, hasImageMsg: b.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')) });
        if (!b.tools || !b.tools.length) return sse(res, [oaiChunk({ content: 'OK' }), oaiChunk({}, 'stop'), 'data: [DONE]\n\n']);
        if (nTool === 0) return sse(res, [oaiChunk({ content: 'Önce sayfaya bakıyorum. ' }), ...oaiToolCalls([{ name: 'read_page', args: { filter: 'interactive' } }])]);
        if (nTool === 1) {
          const ad = refOf(tt, /textbox "Ad"[^\[]*\[ref=(e\d+)\]/);
          const btn = refOf(tt, /button "Artır"[^\[]*\[ref=(e\d+)\]/);
          const sel = refOf(tt, /combobox[^\[]*\[ref=(e\d+)\]/);
          const cb = refOf(tt, /checkbox[^\[]*\[ref=(e\d+)\]/);
          log.push({ refs: { ad, btn, sel, cb }, tree: tt.slice(0, 1500) });
          return sse(
            res,
            oaiToolCalls([
              { name: 'type', args: { ref: ad, text: 'Ada' } },
              { name: 'click', args: { ref: btn } },
              { name: 'form_input', args: { ref: sel, value: 'Ankara' } },
              { name: 'form_input', args: { ref: cb, value: true } },
            ]),
          );
        }
        if (nTool === 5)
          return sse(res, oaiToolCalls([{ name: 'javascript', args: { code: 'JSON.stringify({ad: ad.value, sayac: c.textContent, sehir: sehir.value, ok: ok.checked})' } }, { name: 'screenshot', args: {} }]));
        log.push({ final: tt.slice(-800) });
        return sse(res, [oaiChunk({ content: 'Tamamlandı: **form dolduruldu**.\n\n| alan | değer |\n|---|---|\n| ad | Ada |' }), oaiChunk({}, 'stop'), 'data: [DONE]\n\n']);
      }
      if (req.url === '/anthropic/v1/messages') {
        const sse = sseRaw;
        const b = JSON.parse(body);
        const toolResults = b.messages.filter((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_result'));
        const asst = b.messages.filter((m) => m.role === 'assistant');
        const thinkingReplayed = asst.every((m) => m.content.some((c) => c.type === 'thinking' && c.signature === 'sig-abc'));
        log.push({
          api: 'anthropic',
          n: toolResults.length,
          thinkingReplayed,
          thinkingParam: b.thinking,
          eager: b.tools && b.tools[0] && b.tools[0].eager_input_streaming,
          headerVersion: req.headers['anthropic-version'],
          browserAccess: req.headers['anthropic-dangerous-direct-browser-access'],
          cache: b.cache_control,
          temperature: b.temperature,
        });
        if (asst.length && !thinkingReplayed) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { message: 'thinking block not replayed' } }));
        }
        const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
        const start = [
          ev('message_start', { message: { usage: { input_tokens: 100, cache_read_input_tokens: 50 } } }),
          ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
          ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Sayfayı incelemeliyim.' } }),
          ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } }),
          ev('content_block_stop', { index: 0 }),
        ];
        if (toolResults.length === 0) {
          const args = JSON.stringify({ query: 'Artır' });
          return sse(res, [
            ...start,
            ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
            ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Butonu arıyorum.' } }),
            ev('content_block_stop', { index: 1 }),
            ev('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'find', input: {} } }),
            ev('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: args.slice(0, 5) } }),
            ev('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: args.slice(5) } }),
            ev('content_block_stop', { index: 2 }),
            ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }),
            ev('message_stop', {}),
          ]);
        }
        if (toolResults.length === 1) {
          const txt = toolResults[0].content.find((c) => c.type === 'tool_result').content.map((c) => c.text).join('\n');
          const ref = refOf(txt, /button "Artır"[^\[]*\[ref=(e\d+)\]/);
          log.push({ anthropicFind: txt.slice(0, 400), ref });
          return sse(res, [
            ...start,
            ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_2', name: 'click', input: {} } }),
            ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ ref }) } }),
            ev('content_block_stop', { index: 1 }),
            ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }),
            ev('message_stop', {}),
          ]);
        }
        return sse(res, [
          ...start,
          ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
          ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Anthropic akışı tamam.' } }),
          ev('content_block_stop', { index: 1 }),
          ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }),
          ev('message_stop', {}),
        ]);
      }
      res.writeHead(404);
      res.end();
    });
  })
  .listen(18999, '127.0.0.1', () => console.log('mock on 18999'));
