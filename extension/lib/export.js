// Chat export as Markdown. Runs in the side panel; downloads via a blob link (no "downloads" permission needed).

const RESUME = {
  'claude-code': (id) => `claude --resume ${id}`,
  codex: (id) => `codex resume ${id}`,
};

function fence(text) {
  const s = String(text ?? '');
  const ticks = (s.match(/`{3,}/g) || []).reduce((n, m) => Math.max(n, m.length + 1), 3);
  return '`'.repeat(ticks) + '\n' + s + '\n' + '`'.repeat(ticks);
}

function quote(text) {
  return String(text || '')
    .split('\n')
    .map((l) => '> ' + l)
    .join('\n');
}

/**
 * @param conv   stored conversation
 * @param opts   { modelName, t, locale, tools: boolean }
 */
export function conversationToMarkdown(conv, { modelName = '', t, locale = 'en', tools = true } = {}) {
  const out = [];
  const date = (ms) => (ms ? new Date(ms).toLocaleString(locale) : '');
  out.push(`# ${conv.title || t('hist.untitled')}`);
  const meta = [];
  if (modelName) meta.push(`**${t('exp.model')}:** ${modelName}`);
  if (conv.createdAt) meta.push(`**${t('exp.started')}:** ${date(conv.createdAt)}`);
  if (conv.updatedAt) meta.push(`**${t('exp.updated')}:** ${date(conv.updatedAt)}`);
  if (meta.length) out.push(meta.join('  \n'));
  if (conv.local?.sessionId && RESUME[conv.local.agent]) {
    out.push(
      `${t('exp.resume')}\n\n` +
        fence(`cd ~/.omni-browser-agent/workspace\n${RESUME[conv.local.agent](conv.local.sessionId)}`),
    );
  }
  const results = new Map();
  for (const m of conv.messages || []) if (m.role === 'tool') for (const r of m.results || []) results.set(r.id, r);
  for (const m of conv.messages || []) {
    if (m.role === 'user') {
      const parts = [];
      for (const c of m.content || []) {
        if (c.type === 'text' && c.meta) parts.push(`_${c.text}_`);
        else if (c.type === 'text') parts.push(c.text);
        else if (c.type === 'image') parts.push(`_[${t('exp.image')}]_`);
      }
      out.push(`---\n\n## ${t('exp.you')}\n\n${parts.join('\n\n')}`);
    } else if (m.role === 'assistant') {
      const parts = [];
      for (const c of m.content || []) {
        if (c.type === 'text' && c.text) parts.push(c.text);
        else if (c.type === 'thinking' && c.text) parts.push(`<details><summary>${t('chat.thought')}</summary>\n\n${quote(c.text)}\n\n</details>`);
        else if (c.type === 'tool_call' && tools) {
          const r = results.get(c.id);
          let line = `- 🔧 \`${c.name}\` ${'`' + JSON.stringify(c.input || {}).slice(0, 300) + '`'}`;
          if (r) {
            const text = (r.content || []).filter((x) => x.type === 'text').map((x) => x.text).join('\n');
            const first = text.split('\n').filter(Boolean).slice(-1)[0] || '';
            line += r.isError ? ` → ❌ ${first.slice(0, 200)}` : first ? ` → ${first.slice(0, 200)}` : ' → ✓';
          }
          parts.push(line);
        }
      }
      if (parts.length) out.push(`## ${modelName || t('exp.assistant')}\n\n${parts.join('\n\n')}`);
    }
  }
  return out.join('\n\n') + '\n';
}

export function fileSafe(name) {
  return (
    String(name || 'chat')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || 'chat'
  );
}

export function downloadText(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
