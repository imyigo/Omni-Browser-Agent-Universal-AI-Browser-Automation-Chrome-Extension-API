// Chat runs live in the background service worker, not in the side panel. So a run keeps going when the panel
// is closed or shows another tab, and several chats run at the same time: every tab (or Omni tab group) has its
// own chat. The side panel is only a view: it asks for the chat of the tab it shows and renders live updates.
//
// Panel -> runner (port "omni-ui"):
//   view {tabId} · send {tabId, windowId, convId, text, image, profileId} · stop {convId}
//   approval {convId, key, decision} · retry {convId, tabId, windowId, profileId}
//   new-chat {tabId} · open-conv {tabId, convId} · deleted {convId} · cleared
// Runner -> panels (broadcast; each panel keeps what is for the chat it shows):
//   state {tabId, conv, running, runTabId, live, notices} (reply to view / new-chat / open-conv)
//   append {convId, from, messages} · live {convId, live} · tool {convId, id, state|result}
//   status {convId, running, tabId} · notice {convId, notice} · tab-conv {tabId, convId} · reset

import { runAgent } from './agent.js';
import { loadSettings, loadConversation, saveConversation, newConversation } from './storage.js';
import { executeTool, describeTarget, beginRun, endRun, setRunState, setRunTabListener, isOmniGroup } from './tools.js';
import { t, locale, setLang } from './i18n.js';

const ports = new Set();
const cache = new Map(); // convId -> conv (running chats and chats open in a panel)
const runs = new Map(); // convId -> run
const notices = new Map(); // convId -> [{text, kind, retry}]
const tabConv = new Map(); // tabId -> convId
let local = null; // { start(params, handlers) -> runId, stop(runId) } from background.js (local AI through the bridge)

const PREVIEW_TOOLS = ['click', 'type', 'key', 'form_input', 'hover', 'navigate', 'javascript', 'tabs_close', 'tabs_create', 'tabs_switch'];

export function configureRunner(opts) {
  local = opts.local;
}

const ready = chrome.storage.session
  .get('omniTabConv')
  .then(({ omniTabConv }) => {
    for (const [k, v] of Object.entries(omniTabConv || {})) if (!tabConv.has(+k)) tabConv.set(+k, v);
  })
  .catch(() => {});
const saveTabs = () => chrome.storage.session.set({ omniTabConv: Object.fromEntries(tabConv) }).catch(() => {});

function post(msg) {
  for (const p of ports) {
    try {
      p.postMessage(msg);
    } catch {}
  }
}

const short = (s, n) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const isLocal = (p) => !!p && p.kind === 'local';
const profileTitle = (p) => (isLocal(p) ? `${p.name}${p.model && p.model !== 'default' ? ' · ' + p.model : ''}` : p.model || p.name);

async function getConv(id) {
  if (!id) return null;
  if (cache.has(id)) return cache.get(id);
  const c = await loadConversation(id);
  if (c) cache.set(id, c);
  return c;
}

function serialize(c) {
  return c ? { ...c, alwaysAllowed: [...(c.alwaysAllowed || [])] } : null;
}

// ---------------------------------------------------------------- tab <-> chat

function bindTab(tabId, convId) {
  if (!Number.isInteger(tabId) || (tabConv.get(tabId) || null) === (convId || null)) return;
  if (convId) tabConv.set(tabId, convId);
  else tabConv.delete(tabId);
  saveTabs();
  post({ type: 'tab-conv', tabId, convId: convId || null });
}

async function convIdForTab(tabId) {
  await ready;
  const id = tabConv.get(tabId);
  if (id) return id;
  // A tab inside an Omni group shows that group's chat.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && tab.groupId > -1 && (await isOmniGroup(tab.groupId))) {
    const mates = await chrome.tabs.query({ groupId: tab.groupId }).catch(() => []);
    for (const m of mates) {
      const c = tabConv.get(m.id);
      if (c) {
        bindTab(tabId, c);
        return c;
      }
    }
  }
  return null;
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (tabConv.delete(tabId)) saveTabs();
});

// The agent opened or switched to another tab: that tab now shows this chat too.
setRunTabListener((key, tabId) => {
  const run = runs.get(key);
  if (!run) return;
  run.tabId = tabId;
  bindTab(tabId, key);
  postStatus(key);
});

// ---------------------------------------------------------------- view state

function liveOf(run) {
  if (!run) return null;
  const L = run.live;
  return { msg: L.msg, results: L.results, running: L.running, approval: L.approval };
}

async function viewState(tabId) {
  const convId = Number.isInteger(tabId) ? await convIdForTab(tabId) : null;
  const conv = convId ? await getConv(convId) : null;
  if (convId && !conv) bindTab(tabId, null);
  trimCache();
  const run = conv ? runs.get(conv.id) : null;
  return {
    type: 'state',
    tabId,
    conv: serialize(conv),
    running: !!run,
    runTabId: run?.tabId ?? null,
    runs: runList(),
    live: liveOf(run),
    notices: (conv && notices.get(conv.id)) || [],
  };
}

function runList() {
  return [...runs.values()].map((r) => ({ convId: r.convId, tabId: r.tabId, title: cache.get(r.convId)?.title || '', approval: !!r.live.approval }));
}

function postStatus(convId) {
  const run = runs.get(convId);
  post({ type: 'status', convId, running: !!run, tabId: run?.tabId ?? null });
  post({ type: 'runs', list: runList() });
}

// Keep only chats that are running or shown in a tab in memory.
function trimCache() {
  if (cache.size <= 30) return;
  const keep = new Set([...runs.keys(), ...tabConv.values()]);
  for (const id of cache.keys()) if (!keep.has(id)) cache.delete(id);
}

function notice(convId, text, kind = '', retry = false) {
  const n = { text, kind, retry };
  notices.set(convId, [...(notices.get(convId) || []), n].slice(-5));
  post({ type: 'notice', convId, notice: n });
}

// Send messages added to the chat since the last flush.
function flush(conv, run) {
  const from = run.sent;
  if (conv.messages.length <= from) return;
  run.sent = conv.messages.length;
  post({ type: 'append', convId: conv.id, from, messages: conv.messages.slice(from) });
}

function pushLive(run, now = false) {
  const send = () => {
    run.liveTimer = 0;
    post({ type: 'live', convId: run.convId, live: liveOf(run) });
  };
  if (now) {
    clearTimeout(run.liveTimer);
    send();
  } else if (!run.liveTimer) run.liveTimer = setTimeout(send, 60);
}

// Make the transcript valid again after an abort/error (every tool call needs a result).
function repair(conv) {
  const last = conv.messages[conv.messages.length - 1];
  if (last?.role !== 'assistant') return;
  const calls = last.content.filter((c) => c.type === 'tool_call');
  if (!calls.length) return;
  conv.messages.push({
    role: 'tool',
    results: calls.map((c) => ({ id: c.id, gid: c.gid, name: c.name, content: [{ type: 'text', text: 'Stopped by the user before this action ran.' }], isError: true })),
  });
}

function askUser(run, conv, call, preview) {
  return new Promise((resolve) => {
    run.live.approval = { key: call.id, call, preview };
    run.approvals.set(call.id, resolve);
    setRunState(run.convId, 'approval').catch(() => {});
    pushLive(run, true);
    post({ type: 'runs', list: runList() });
  }).then((decision) => {
    run.approvals.delete(call.id);
    run.live.approval = null;
    if (decision === 'always') conv.alwaysAllowed.add(call.name);
    if (runs.get(run.convId) === run) setRunState(run.convId, 'running').catch(() => {});
    pushLive(run, true);
    post({ type: 'runs', list: runList() });
    return decision;
  });
}

// ---------------------------------------------------------------- runs

async function send(m) {
  await ready;
  let conv = await getConv(m.convId);
  if (conv && runs.has(conv.id)) return;
  if (!conv) {
    conv = newConversation();
    if (m.convId) conv.id = m.convId;
    cache.set(conv.id, conv);
  }
  if (!(conv.alwaysAllowed instanceof Set)) conv.alwaysAllowed = new Set(conv.alwaysAllowed || []);
  const tab = Number.isInteger(m.tabId) ? await chrome.tabs.get(m.tabId).catch(() => null) : null;
  const content = [];
  if (tab) content.push({ type: 'text', meta: true, text: `[Context: your working tab id ${tab.id} · "${tab.title || ''}" · ${tab.url || ''} · ${new Date().toLocaleString(locale())}]` });
  if (m.image) content.push(m.image);
  if (m.text) content.push({ type: 'text', text: m.text });
  if (!m.image && !m.text) return;
  notices.delete(conv.id);
  const from = conv.messages.length;
  repair(conv);
  if (!from) conv.title = short(m.text || t('chat.shotTitle'), 60);
  conv.messages.push({ role: 'user', content });
  await saveConversation(conv);
  post({ type: 'append', convId: conv.id, from, messages: conv.messages.slice(from) });
  bindTab(m.tabId, conv.id);
  startRun(conv, m);
}

async function startRun(conv, { tabId, windowId, profileId }) {
  if (runs.has(conv.id)) return;
  const settings = await loadSettings();
  setLang(settings.language);
  const profile = settings.profiles.find((p) => p.id === profileId) || settings.profiles.find((p) => p.id === settings.activeProfileId) || settings.profiles[0];
  if (!profile) return notice(conv.id, t('model.add'), 'err');
  if (!(conv.alwaysAllowed instanceof Set)) conv.alwaysAllowed = new Set(conv.alwaysAllowed || []);
  conv.profileId = profile.id;
  if (!Number.isInteger(tabId)) tabId = [...tabConv].find(([, c]) => c === conv.id)?.[0];
  const run = {
    convId: conv.id,
    controller: new AbortController(),
    tabId,
    windowId,
    sent: conv.messages.length,
    live: { msg: null, results: {}, running: null, approval: null },
    approvals: new Map(),
    liveTimer: 0,
  };
  runs.set(conv.id, run);
  postStatus(conv.id);
  // Extension API calls keep the service worker alive while a model is thinking.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
  try {
    const b = await beginRun(conv.id, { tabId, windowId }).catch(() => null);
    if (b?.tabId) {
      run.tabId = b.tabId;
      bindTab(b.tabId, conv.id);
      postStatus(conv.id);
    }
    if (isLocal(profile)) await runLocal(run, conv, profile, settings);
    else await runApi(run, conv, profile, settings);
  } catch (e) {
    repair(conv);
    if (e?.name === 'AbortError' || run.controller.signal.aborted) notice(conv.id, t('chat.stopped'));
    else notice(conv.id, e?.message || String(e), 'err', true);
  } finally {
    clearInterval(keepAlive);
    clearTimeout(run.liveTimer);
    for (const r of [...run.approvals.values()]) r('deny');
    runs.delete(conv.id);
    await saveConversation(conv).catch(() => {});
    flush(conv, run);
    post({ type: 'live', convId: conv.id, live: null });
    postStatus(conv.id);
    await endRun(conv.id).catch(() => {});
  }
}

async function runApi(run, conv, profile, settings) {
  const ctx = { windowId: run.windowId, run: conv.id };
  const L = run.live;
  const hooks = {
    emit(ev) {
      switch (ev.type) {
        case 'assistant_start':
          L.msg = { role: 'assistant', content: [] };
          L.results = {};
          L.running = null;
          return pushLive(run, true);
        case 'thinking':
        case 'text': {
          const b = L.msg?.content[L.msg.content.length - 1];
          if (b && b.type === ev.type) b.text += ev.delta;
          else L.msg?.content.push({ type: ev.type, text: ev.delta });
          return pushLive(run);
        }
        case 'tool_start':
          L.msg?.content.push({ type: 'tool_call', id: ev.id, name: ev.name, input: {} });
          return pushLive(run);
        case 'assistant_end':
          if (ev.usage && (ev.usage.input || ev.usage.output)) ev.message.usage = { input: ev.usage.input || 0, output: ev.usage.output || 0 };
          L.msg = null;
          flush(conv, run);
          return pushLive(run, true);
        case 'tool_running':
          L.running = ev.call.id;
          return post({ type: 'tool', convId: conv.id, id: ev.call.id, state: 'running' });
        case 'tool_result':
          L.results[ev.call.id] = ev.result;
          L.running = null;
          return post({ type: 'tool', convId: conv.id, id: ev.call.id, result: ev.result });
        case 'notice':
          return notice(conv.id, ev.text);
      }
    },
    async preview(call) {
      if (!PREVIEW_TOOLS.includes(call.name)) return null;
      return describeTarget(call.name, call.input, ctx).catch(() => null);
    },
    approve: (call, preview) => askUser(run, conv, call, preview),
    execTool: (call) => executeTool(call.name, call.input, ctx),
    async save() {
      await saveConversation(conv);
      flush(conv, run);
    },
  };
  await runAgent({ profile, settings, conv, signal: run.controller.signal, hooks });
}

function lastUserText(conv) {
  for (let i = conv.messages.length - 1; i >= 0; i--) {
    const m = conv.messages[i];
    if (m.role === 'user') return m.content.filter((c) => c.type === 'text' && !c.meta).map((c) => c.text).join('\n');
  }
  return '';
}

function transcriptForContext(conv, limit = 12) {
  const out = [];
  for (const m of conv.messages.slice(0, -1)) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = (m.content || []).filter((c) => c.type === 'text' && !c.meta).map((c) => c.text).join('\n');
    if (text) out.push({ role: m.role, text: text.slice(0, 4000) });
  }
  return out.slice(-limit);
}

// Local AI mode: a CLI agent (Claude Code, Codex, Gemini CLI) on this computer runs the task through the bridge.
async function runLocal(run, conv, profile, settings) {
  if (!local) throw new Error(t('bridge.neededLocal'));
  const lastUser = conv.messages[conv.messages.length - 1];
  if (lastUser?.content?.some((c) => c.type === 'image')) notice(conv.id, t('chat.localNoImage'));
  const same = !!conv.local && conv.local.agent === profile.agent && conv.local.model === profile.model && !!conv.local.sessionId;
  const history = transcriptForContext(conv);
  let prompt = lastUserText(conv);
  if (!same && history.length) {
    prompt = 'Conversation so far (for context):\n' + history.map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.text}`).join('\n\n') + '\n\n---\nNew message:\n' + prompt;
  }
  const msg = { role: 'assistant', content: [], model: profileTitle(profile), local: true };
  const results = { role: 'tool', results: [], local: true };
  const L = run.live;
  L.msg = msg;
  pushLive(run, true);
  const last = () => msg.content[msg.content.length - 1];
  let breakText = false;
  let localId = null;

  const done = await new Promise((resolve) => {
    let finished = false;
    const finish = (ev) => {
      if (!finished) {
        finished = true;
        resolve(ev);
      }
    };
    const handlers = {
      event(ev) {
        switch (ev.kind) {
          case 'session':
            conv.local = { agent: profile.agent, model: profile.model, sessionId: ev.id };
            return;
          case 'text': {
            const b = last();
            if (b?.type === 'text' && !breakText) b.text += ev.delta;
            else msg.content.push({ type: 'text', text: ev.delta });
            breakText = false;
            return pushLive(run);
          }
          case 'thinking': {
            const b = last();
            if (b?.type === 'thinking') b.text += ev.delta;
            else msg.content.push({ type: 'thinking', text: ev.delta });
            return pushLive(run);
          }
          case 'turn_end':
            breakText = true;
            return;
          case 'tool_start':
          case 'tool': {
            let c = msg.content.find((x) => x.type === 'tool_call' && x.id === ev.id);
            if (!c) msg.content.push((c = { type: 'tool_call', id: ev.id, name: ev.name, input: {} }));
            if (ev.input) c.input = ev.input;
            L.running = ev.id;
            return pushLive(run);
          }
          case 'tool_result': {
            const r = { id: ev.id, name: msg.content.find((x) => x.id === ev.id)?.name || '', content: [{ type: 'text', text: ev.text || '' }], isError: !!ev.isError };
            results.results.push(r);
            L.results[ev.id] = r;
            L.running = null;
            return pushLive(run);
          }
          case 'done':
            return finish(ev);
        }
      },
      approve: (call, preview) => askUser(run, conv, call, preview),
    };
    run.controller.signal.addEventListener('abort', () => {
      if (localId) local.stop(localId);
      setTimeout(() => finish({ kind: 'done', error: t('chat.stopped'), stopped: true }), 4000);
    });
    try {
      localId = local.start(
        {
          wsKey: conv.id,
          agent: profile.agent,
          model: profile.model,
          prompt,
          sessionId: same ? conv.local.sessionId : null,
          system: settings.customInstructions || '',
          history,
          mode: settings.permissionMode || 'risky',
          alwaysAllowed: [...conv.alwaysAllowed],
          windowId: run.windowId,
        },
        handlers,
      );
    } catch (e) {
      finish({ kind: 'done', error: e.message });
    }
  });

  L.msg = null;
  // Tool calls without a result (stopped mid-way) get one so the transcript stays consistent.
  for (const c of msg.content) {
    if (c.type === 'tool_call' && !results.results.some((r) => r.id === c.id)) results.results.push({ id: c.id, name: c.name, content: [{ type: 'text', text: 'Not completed.' }], isError: true });
  }
  if (done.usage && (done.usage.input || done.usage.output)) msg.usage = { input: done.usage.input || 0, output: done.usage.output || 0, name: profile.name };
  if (msg.content.length) {
    conv.messages.push(msg);
    if (results.results.length) conv.messages.push(results);
  }
  const stopped = done.stopped || run.controller.signal.aborted;
  if (done.error) notice(conv.id, stopped ? t('chat.stopped') : done.error, stopped ? '' : 'err', !stopped);
}

function stop(convId) {
  const run = runs.get(convId);
  if (!run) return;
  for (const r of [...run.approvals.values()]) r('deny');
  run.controller.abort();
}

// ---------------------------------------------------------------- panel connection

export function attachPort(port) {
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener(async (m) => {
    try {
      switch (m?.type) {
        case 'view':
          port.postMessage(await viewState(m.tabId));
          break;
        case 'send':
          await send(m);
          break;
        case 'stop':
          stop(m.convId);
          break;
        case 'approval':
          runs.get(m.convId)?.approvals.get(m.key)?.(m.decision);
          break;
        case 'retry': {
          const c = await getConv(m.convId);
          if (c && !runs.has(c.id)) {
            notices.delete(c.id);
            startRun(c, m);
          }
          break;
        }
        case 'new-chat': {
          await ready;
          const id = tabConv.get(m.tabId);
          if (id) stop(id);
          bindTab(m.tabId, null);
          port.postMessage(await viewState(m.tabId));
          break;
        }
        case 'open-conv':
          await ready;
          bindTab(m.tabId, m.convId);
          port.postMessage(await viewState(m.tabId));
          break;
        case 'deleted':
          await ready;
          stop(m.convId);
          cache.delete(m.convId);
          notices.delete(m.convId);
          for (const [tab, c] of [...tabConv]) if (c === m.convId) bindTab(tab, null);
          break;
        case 'cleared':
          await ready;
          for (const id of [...runs.keys()]) stop(id);
          cache.clear();
          notices.clear();
          tabConv.clear();
          saveTabs();
          post({ type: 'reset' });
          break;
      }
    } catch (e) {
      console.warn('Omni runner:', e);
    }
  });
}

// For tests and the bridge: which chats are running, and in which tab.
export function runnerStatus() {
  return [...runs.values()].map((r) => ({ convId: r.convId, tabId: r.tabId }));
}
