import { runAgent } from './lib/agent.js';
import { PRESETS, listModels, streamChat, kindOf } from './lib/providers.js';
import { renderMarkdown } from './lib/markdown.js';
import { conversationToMarkdown, downloadText, fileSafe } from './lib/export.js';
import { t, setLang, applyI18n, locale } from './lib/i18n.js';
import { installCommand, downloadInstaller } from './lib/installer.js';
import {
  loadSettings,
  saveSettings,
  newProfile,
  listConversations,
  loadConversation,
  saveConversation,
  deleteConversation,
  newConversation,
  newLocalProfile,
} from './lib/storage.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
};
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let settings;
let conv = newConversation();
let running = null; // { controller }
let windowId = null;
let pendingShot = null; // {mediaType, data}
let pendingApproval = null; // resolve fn
let editingProfile = null;
let port = null; // long-lived connection to background for local-AI runs
let lastBridge = null;
let directLocalAgents = [];
const portHandlers = new Set();

async function scanDirectLocalServers() {
  try {
    directLocalAgents = (await chrome.runtime.sendMessage({ type: 'scan-local-servers' })) || [];
  } catch {
    directLocalAgents = [];
  }
  renderAgentList();
}

function localPort() {
  if (port) return port;
  port = chrome.runtime.connect({ name: 'omni-local' });
  port.onMessage.addListener((m) => portHandlers.forEach((h) => h(m)));
  port.onDisconnect.addListener(() => (port = null));
  return port;
}

function detectAgents(refresh = false) {
  try {
    localPort().postMessage({ type: 'detect', refresh });
  } catch {}
}

// ------------------------------------------------------------------ icons

const ICONS = {
  read_page: '<path d="M4 5h16M4 10h16M4 15h10M4 20h7"/>',
  find: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  get_page_text: '<path d="M6 3h9l4 4v14H6z"/><path d="M9 12h7M9 16h7M9 8h3"/>',
  screenshot: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  click: '<path d="M9 3v3M3 9h3M5 5l2 2M12 12l8 3-3.5 1.5L15 20z"/>',
  type: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/>',
  key: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 14h10"/>',
  form_input: '<rect x="3" y="5" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/>',
  scroll: '<path d="M12 4v16M8 8l4-4 4 4M8 16l4 4 4-4"/>',
  hover: '<path d="M5 3l14 8-6 2-2 6z"/>',
  navigate: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  tabs_list: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 9h18M8 5v4"/>',
  tabs_create: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M12 10v6M9 13h6"/>',
  tabs_switch: '<path d="M7 7h11l-3-3M17 17H6l3 3"/>',
  tabs_close: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M9.5 10.5l5 5M14.5 10.5l-5 5"/>',
  javascript: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4"/>',
  read_console: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>',
  wait: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
};
const svg = (p) => `<svg viewBox="0 0 24 24">${p}</svg>`;

function host(u) {
  try {
    return new URL(/^[a-z]+:/i.test(u) ? u : 'https://' + u).host;
  } catch {
    return u;
  }
}
const short = (s, n = 48) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

function toolLabel(call) {
  const i = call.input || {};
  const target = i.ref ? i.ref : i.coordinate ? `(${i.coordinate.join(', ')})` : '';
  switch (call.name) {
    case 'read_page': return [t('tool.read_page'), i.filter === 'interactive' ? t('tool.read_page.interactive') : ''];
    case 'find': return [t('tool.find'), `“${short(i.query, 40)}”`];
    case 'get_page_text': return [t('tool.get_page_text'), ''];
    case 'screenshot': return [t('tool.screenshot'), ''];
    case 'click': return [i.click_count === 2 ? t('tool.dblclick') : t('tool.click'), target];
    case 'type': return [t('tool.type'), `“${short(i.text, 40)}”`];
    case 'key': return [t('tool.key'), i.keys];
    case 'form_input': return [t('tool.form_input'), `${i.ref} = “${short(i.value, 30)}”`];
    case 'scroll': return [t('tool.scroll'), i.direction || i.ref || ''];
    case 'hover': return [t('tool.hover'), target];
    case 'navigate': return [t('tool.navigate'), ['back', 'forward', 'reload'].includes(i.url) ? i.url : host(i.url || '')];
    case 'tabs_list': return [t('tool.tabs_list'), ''];
    case 'tabs_create': return [t('tool.tabs_create'), i.url ? host(i.url) : ''];
    case 'tabs_switch': return [t('tool.tabs_switch'), `#${i.tabId}`];
    case 'tabs_close': return [t('tool.tabs_close'), `#${i.tabId}`];
    case 'javascript': return [t('tool.javascript'), short(i.code, 40)];
    case 'read_console': return [t('tool.read_console'), ''];
    case 'wait': return [t('tool.wait'), `${i.seconds}s`];
    default: return [call.name, ''];
  }
}

// ------------------------------------------------------------------ init

async function init() {
  settings = await loadSettings();
  setLang(settings.language);
  applyI18n();
  const win = await chrome.windows.getCurrent();
  windowId = win.id;
  syncPanelGroup(conv.title || '');
  $('version').textContent = 'v' + chrome.runtime.getManifest().version + ' · ' + chrome.runtime.id;
  $('modeSelect').value = settings.permissionMode;
  bindUI();
  renderModelButton();
  renderConversation();
  refreshTab();
  refreshBridge();
  checkPendingPrompt();
  $('input').focus();
  setTimeout(() => detectAgents(false), 800);
}

function activeProfile() {
  return settings.profiles.find((p) => p.id === settings.activeProfileId) || settings.profiles[0] || null;
}

// ------------------------------------------------------------------ tab chip

async function refreshTab() {
  try {
    // While a run is going, show the agent's working tab (it may differ from the tab the user is looking at).
    let tab = running?.tabId ? await chrome.tabs.get(running.tabId).catch(() => null) : null;
    $('tabChip').classList.toggle('working', !!tab);
    $('tabChip').title = tab ? t('tab.working') : '';
    if (!tab) [tab] = await chrome.tabs.query({ active: true, windowId });
    if (!tab) return;
    $('tabTitle').textContent = tab.title || tab.url || '';
    $('tabFavicon').src = tab.favIconUrl || 'icons/icon16.png';
    $('tabFavicon').onerror = () => ($('tabFavicon').src = 'icons/icon16.png');
  } catch {}
}
chrome.tabs.onActivated.addListener((i) => i.windowId === windowId && refreshTab());
chrome.tabs.onUpdated.addListener((id, info, tab) => (id === running?.tabId || (tab.active && tab.windowId === windowId)) && (info.title || info.status === 'complete') && refreshTab());

// Each run gets its own working tab (and tab group) so the user can keep browsing while it works.
function newRunKey() {
  return 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}
function syncPanelGroup(title = '') {
  chrome.runtime.sendMessage({ type: 'panel-group', windowId, title }).catch(() => {});
}
async function workingTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
  return tab || null;
}
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'run-tab' && running && msg.run === running.runId) {
    running.tabId = msg.tabId;
    refreshTab();
  }
});

// ------------------------------------------------------------------ bridge status

function pickReadyAgent() {
  const all = [...(lastBridge?.agents || []), ...directLocalAgents];
  const localOk = all.find((a) => a.mode === 'local' && a.loggedIn !== false);
  if (localOk) return localOk;
  const apiLocal = all.find((a) => a.mode === 'api-local' && a.models?.length);
  if (apiLocal) return apiLocal;
  return all.find((a) => a.mode === 'local' || a.mode === 'api-local') || null;
}

async function autoActivateDetected() {
  if (!settings || settings.profiles.length) return false;
  const best = pickReadyAgent();
  if (!best) return false;
  await addDetected(best, true);
  renderModelButton();
  renderProfiles();
  renderDefaultProfileSelect();
  renderAgentList();
  if (!conv.messages.length) renderConversation();
  return true;
}

function applyBridge(st) {
  const hadAgents = !!lastBridge?.agents;
  lastBridge = st;
  if (st?.state === 'on' && !st.agents && !hadAgents) detectAgents(false);
  renderBrowserList();
  renderAgentList();
  if (settings && !settings.profiles.length && st?.agents?.length) {
    autoActivateDetected();
  } else if (settings && !settings.profiles.length && !conv.messages.length && st?.agents) {
    renderConversation();
  }
  const dot = $('bridgeDot');
  dot.className = 'bridge-dot ' + (st?.state || 'off');
  const labels = { off: t('bridge.off'), connecting: t('bridge.connecting'), on: t('bridge.on'), error: t('bridge.error', { error: bridgeError(st) }) };
  dot.title = labels[st?.state || 'off'];
  $('mcpStatusDot').className = 'bridge-dot ' + (st?.state || 'off');
  $('mcpStatusText').textContent = labels[st?.state || 'off'];
  const act = $('mcpActivity');
  act.innerHTML = '';
  for (const a of (st?.activity || []).slice().reverse().slice(0, 15)) {
    const d = el('div');
    d.innerHTML = `<span>${a.ok === undefined ? '⏳' : a.ok ? '✓' : '✗'}</span><b>${escapeHtml(a.name)}</b><code>${escapeHtml(a.input)}</code>`;
    act.appendChild(d);
  }
}
// Background sends error codes ({code, id}) so the text follows the panel language.
function bridgeError(st) {
  const e = st?.error;
  if (!e) return t('bridge.noConn');
  if (e === 'untrusted') return t('bridge.untrusted', { id: st.extensionId || chrome.runtime.id });
  if (e === 'unreachable') return t('bridge.cannotConnect');
  return e;
}

async function refreshBridge() {
  try {
    applyBridge(await chrome.runtime.sendMessage({ type: 'bridge-status' }));
  } catch {}
}
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'bridge-update') applyBridge(msg.status);
});

// ------------------------------------------------------------------ context-menu prompts

async function checkPendingPrompt() {
  const { pendingPrompt } = await chrome.storage.session.get('pendingPrompt');
  if (!pendingPrompt || pendingPrompt.windowId !== windowId || Date.now() - pendingPrompt.at > 30000) return;
  await chrome.storage.session.remove('pendingPrompt');
  if (running) return;
  $('input').value = pendingPrompt.text;
  autoGrow();
  if (pendingPrompt.autoSend) send();
  else $('input').focus();
}
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area === 'session' && changes.pendingPrompt?.newValue) checkPendingPrompt();
  // Keep in sync when settings change in another window's panel.
  if (area === 'local' && changes.settings && settings) {
    const before = settings.language;
    settings = await loadSettings();
    if (settings.language !== before) relocalize();
    renderModelButton();
    $('modeSelect').value = settings.permissionMode;
  }
});

// ------------------------------------------------------------------ model menu

const isLocal = (p) => !!p && p.kind === 'local';
const profileTitle = (p) => (isLocal(p) ? `${p.name}${p.model && p.model !== 'default' ? ' · ' + p.model : ''}` : p.model || p.name);

function renderModelButton() {
  const p = activeProfile();
  $('modelName').textContent = p ? profileTitle(p) + (isLocal(p) ? ' ' + t('model.local') : '') : t('model.add');
  $('modelBtn').title = p ? `${p.name} · ${p.model}${isLocal(p) ? t('model.titleLocal') : t('model.titleApi')}` : t('model.add');
}

async function selectProfile(id) {
  settings.activeProfileId = id;
  await saveSettings(settings);
  renderModelButton();
}

async function addDetected(agent, activate = true) {
  let p;
  if (agent.mode === 'local') {
    p = settings.profiles.find((x) => x.kind === 'local' && x.agent === agent.id);
    if (!p) {
      p = newLocalProfile(agent);
      settings.profiles.push(p);
    }
  } else if (agent.mode === 'api-local') {
    p = newProfile(agent.id === 'ollama' ? 'ollama' : 'lmstudio');
    p.model = agent.models?.[0] || '';
    settings.profiles.push(p);
  } else return null;
  if (activate) settings.activeProfileId = p.id;
  await saveSettings(settings);
  renderModelButton();
  return p;
}

function openModelMenu() {
  const m = $('modelMenu');
  m.innerHTML = '';
  const item = (p) => {
    const b = el('button', 'menu-item' + (p.id === settings.activeProfileId ? ' active' : ''));
    b.innerHTML = `<b>${escapeHtml(profileTitle(p) || t('model.none'))}</b><small>${escapeHtml(isLocal(p) ? t('model.localSub') : p.name)}</small>`;
    b.onclick = async () => {
      await selectProfile(p.id);
      m.classList.add('hidden');
    };
    return b;
  };
  const local = settings.profiles.filter(isLocal);
  const api = settings.profiles.filter((p) => !isLocal(p));
  const detected = (lastBridge?.agents || []).filter((a) => a.mode === 'local' && !local.some((p) => p.agent === a.id));
  if (local.length || detected.length) {
    m.appendChild(el('div', 'menu-group', escapeHtml(t('menu.local'))));
    local.forEach((p) => m.appendChild(item(p)));
    for (const a of detected) {
      const b = el('button', 'menu-item ghost', `<b>+ ${escapeHtml(a.name)}</b><small>${escapeHtml(t('menu.foundSub'))}</small>`);
      b.onclick = async () => {
        await addDetected(a);
        m.classList.add('hidden');
      };
      m.appendChild(b);
    }
  }
  if (api.length) {
    m.appendChild(el('div', 'menu-group', escapeHtml(t('menu.api'))));
    api.forEach((p) => m.appendChild(item(p)));
  }
  m.appendChild(el('div', 'menu-sep'));
  const add = el('button', 'menu-item', `<b>${escapeHtml(t('menu.addTitle'))}</b><small>${escapeHtml(t('menu.addSub'))}</small>`);
  add.onclick = () => {
    m.classList.add('hidden');
    openSettings();
  };
  m.appendChild(add);
  m.classList.toggle('hidden');
}

// ------------------------------------------------------------------ rendering

function scrollBottom(force) {
  const c = $('chat');
  const near = c.scrollHeight - c.scrollTop - c.clientHeight < 160;
  if (force || near) c.scrollTop = c.scrollHeight;
}

const SUGGESTIONS = () => [
  ['get_page_text', t('sug.summarize'), t('sug.summarizeP')],
  ['find', t('sug.table'), t('sug.tableP')],
  ['form_input', t('sug.form'), t('sug.formP')],
  ['navigate', t('sug.research'), t('sug.researchP')],
];

function renderEmpty() {
  const box = el('div', 'empty');
  box.innerHTML = `<div class="logo"><span></span></div><h1>${escapeHtml(t('empty.title'))}</h1><p>${escapeHtml(t('empty.body'))}</p>`;
  if (!settings.profiles.length) {
    const found = (lastBridge?.agents || []).filter((a) => a.mode === 'local');
    if (found.length) {
      box.appendChild(el('p', '', `<b>${escapeHtml(t('empty.found'))}</b>`));
      const g = el('div', 'onboard');
      for (const a of found) {
        const b = el('button', '', escapeHtml(a.name));
        b.onclick = async () => {
          await addDetected(a);
          renderConversation();
        };
        g.appendChild(b);
      }
      box.appendChild(g);
    }
    const p = el('p', '', `<b>${escapeHtml(found.length ? t('empty.orApi') : t('empty.startApi'))}:</b>`);
    box.appendChild(p);
    const grid = el('div', 'onboard');
    for (const key of ['anthropic', 'openai', 'gemini', 'openrouter', 'ollama', 'custom']) {
      const b = el('button', '', escapeHtml(PRESETS[key].label));
      b.onclick = () => openProfileEditor(newProfile(key), true);
      grid.appendChild(b);
    }
    box.appendChild(grid);
  } else {
    const list = el('div', 'suggestions');
    for (const [ico, title, prompt] of SUGGESTIONS()) {
      const b = el('button', 'suggestion', `<span class="ico">${svg(ICONS[ico])}</span><span>${escapeHtml(title)}</span>`);
      b.onclick = () => {
        $('input').value = prompt;
        autoGrow();
        $('input').focus();
        if (!prompt.endsWith(': ')) send();
      };
      list.appendChild(b);
    }
    box.appendChild(list);
  }
  return box;
}

function renderUser(m) {
  const wrap = el('div', 'msg-user');
  const imgs = m.content.filter((c) => c.type === 'image');
  if (imgs.length) {
    const row = el('div', 'imgs');
    for (const im of imgs) row.appendChild(imgEl(im));
    wrap.appendChild(row);
  }
  const txt = m.content.filter((c) => c.type === 'text' && !c.meta).map((c) => c.text).join('\n');
  if (txt) wrap.appendChild(el('div', 'bubble', escapeHtml(txt)));
  return wrap;
}

function imgEl(im) {
  const i = document.createElement('img');
  i.src = `data:${im.mediaType};base64,${im.data}`;
  i.onclick = () => {
    const lb = el('div', 'lightbox');
    const big = document.createElement('img');
    big.src = i.src;
    lb.appendChild(big);
    lb.onclick = () => lb.remove();
    document.body.appendChild(lb);
  };
  return i;
}

function toolCard(call, result, state) {
  const [verb, sub] = toolLabel(call);
  const card = el('div', 'tool ' + state);
  card.dataset.id = call.id;
  const head = el('div', 'tool-head');
  head.innerHTML = `<span class="tool-ico">${svg(ICONS[call.name] || ICONS.javascript)}</span><span class="tool-label"><b>${escapeHtml(verb)}</b><span class="sub">${escapeHtml(sub || '')}</span></span><span class="tool-state"></span>`;
  head.onclick = () => card.classList.toggle('open');
  const body = el('div', 'tool-body');
  card.append(head, body);
  card.__call = call;
  fillToolBody(card, result);
  return card;
}

function fillToolBody(card, result) {
  const call = card.__call;
  const body = card.querySelector('.tool-body');
  body.innerHTML = '';
  if (call.input && Object.keys(call.input).length) {
    body.appendChild(el('div', 'cap', t('tool.input')));
    body.appendChild(el('pre', '', escapeHtml(JSON.stringify(call.input, null, 2))));
  }
  if (result) {
    body.appendChild(el('div', 'cap', result.isError ? t('tool.error') : t('tool.result')));
    const out = el('div', 'tool-out');
    for (const c of result.content || []) {
      if (c.type === 'image') out.appendChild(imgEl(c));
      else {
        const t = c.text || '';
        out.appendChild(el('pre', '', escapeHtml(t.length > 6000 ? t.slice(0, 6000) + '\n…' : t)));
      }
    }
    body.appendChild(out);
    const first = (result.content || []).find((c) => c.type === 'text');
    if (first && (call.name === 'click' || call.name === 'navigate' || result.isError)) {
      const sub = card.querySelector('.sub');
      sub.textContent = short(first.text.split('\n').filter(Boolean).slice(-1)[0], 70);
    }
    card.className = 'tool ' + (result.isError ? 'err' : 'ok') + (card.classList.contains('open') ? ' open' : '');
  }
}

function renderAssistant(m, resultsById, container) {
  const turn = container || el('div', 'turn');
  turn.innerHTML = '';
  const cards = new Map();
  let tools = null;
  for (const c of m.content) {
    if (c.type === 'thinking' && c.text) {
      tools = null;
      const d = el('details', 'thinking');
      d.innerHTML = `<summary>${escapeHtml(t('chat.thought'))}</summary><div class="md">${escapeHtml(c.text)}</div>`;
      turn.appendChild(d);
    } else if (c.type === 'text' && c.text) {
      tools = null;
      turn.appendChild(el('div', 'md', renderMarkdown(c.text)));
    } else if (c.type === 'tool_call') {
      if (!tools) {
        tools = el('div', 'tools');
        turn.appendChild(tools);
      }
      const r = resultsById.get(c.id);
      const card = toolCard(c, r, r ? (r.isError ? 'err' : 'ok') : 'pending');
      cards.set(c.id, card);
      tools.appendChild(card);
    }
  }
  turn.__cards = cards;
  return turn;
}

function renderConversation() {
  const box = $('messages');
  box.innerHTML = '';
  if (!conv.messages.length) {
    box.appendChild(renderEmpty());
    return;
  }
  const results = new Map();
  for (const m of conv.messages) if (m.role === 'tool') for (const r of m.results) results.set(r.id, r);
  for (const m of conv.messages) {
    if (m.role === 'user') box.appendChild(renderUser(m));
    else if (m.role === 'assistant') box.appendChild(renderAssistant(m, results));
  }
  scrollBottom(true);
}

function notice(text, kind = '', retry = false) {
  const n = el('div', 'notice ' + kind, escapeHtml(text));
  if (retry) {
    const b = el('button', 'btn sm', escapeHtml(t('chat.retry')));
    b.onclick = () => {
      n.remove();
      startRun();
    };
    n.appendChild(el('br'));
    n.appendChild(b);
  }
  $('messages').appendChild(n);
  scrollBottom(true);
  return n;
}

// ------------------------------------------------------------------ composer

function autoGrow() {
  const t = $('input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 220) + 'px';
}

function setRunning(on) {
  const b = $('sendBtn');
  b.classList.toggle('stop', on);
  b.title = on ? t('btn.stop') : t('btn.send');
}

function renderAttachments() {
  const a = $('attachments');
  a.innerHTML = '';
  $('shotBtn').classList.toggle('on', !!pendingShot);
  if (!pendingShot) return;
  const w = el('div', 'att');
  w.appendChild(imgEl(pendingShot));
  const x = el('button', 'x', '×');
  x.onclick = () => {
    pendingShot = null;
    renderAttachments();
  };
  w.appendChild(x);
  a.appendChild(w);
}

async function takeShot() {
  if (pendingShot) {
    pendingShot = null;
    return renderAttachments();
  }
  const r = await chrome.runtime.sendMessage({ type: 'tool', name: 'screenshot', input: {}, ctx: { windowId } });
  const im = (r.content || []).find((c) => c.type === 'image');
  if (!im) return notice((r.content?.[0]?.text) || t('chat.shotFailed'), 'err');
  pendingShot = { type: 'image', mediaType: im.mediaType, data: im.data };
  renderAttachments();
}

async function send() {
  if (running) return stop();
  const textVal = $('input').value.trim();
  if (!textVal && !pendingShot) return;
  let profile = activeProfile();
  if (!profile) {
    await autoActivateDetected();
    profile = activeProfile();
  }
  if (!profile) {
    notice(t('chat.needModel'), 'err', false);
    if (!conv.messages.length) renderConversation();
    return;
  }
  if (!profile.model && !isLocal(profile)) {
    openProfileEditor(profile);
    return;
  }
  let tabInfo = '';
  try {
    const tab = await workingTab();
    if (tab) tabInfo = `[Context: your working tab id ${tab.id} · "${tab.title || ''}" · ${tab.url || ''} · ${new Date().toLocaleString(locale())}]`;
  } catch {}
  const content = [];
  if (tabInfo) content.push({ type: 'text', text: tabInfo, meta: true });
  if (pendingShot) content.push(pendingShot);
  if (textVal) content.push({ type: 'text', text: textVal });
  if (!conv.messages.length) {
    $('messages').innerHTML = '';
    conv.title = short(textVal || t('chat.shotTitle'), 60);
  }
  const m = { role: 'user', content };
  conv.messages.push(m);
  $('messages').appendChild(renderUser(m));
  $('input').value = '';
  pendingShot = null;
  renderAttachments();
  autoGrow();
  scrollBottom(true);
  await saveConversation(conv);
  startRun(textVal || conv.title || t('chat.shotTitle'));
}

// Make the transcript valid again after an abort/error (every tool call needs a result).
function repairConversation() {
  const last = conv.messages[conv.messages.length - 1];
  if (last?.role === 'assistant') {
    const calls = last.content.filter((c) => c.type === 'tool_call');
    if (calls.length) {
      conv.messages.push({
        role: 'tool',
        results: calls.map((c) => ({ id: c.id, gid: c.gid, name: c.name, content: [{ type: 'text', text: 'Stopped by the user before this action ran.' }], isError: true })),
      });
    }
  }
}

async function startRun(taskTitle = '') {
  const profile = activeProfile();
  if (!profile) return;
  const runTitle = taskTitle || conv.title || '';
  conv.profileId = profile.id;
  if (isLocal(profile)) return startLocalRun(profile, runTitle);
  const controller = new AbortController();
  const runId = newRunKey();
  const startTab = await workingTab();
  running = { controller, runId, tabId: startTab?.id };
  setRunning(true);
  const ctx = { windowId, run: runId };
  try {
    const b = await chrome.runtime.sendMessage({ type: 'run-begin', run: runId, tabId: startTab?.id, windowId, title: runTitle });
    if (b?.tabId) running.tabId = b.tabId;
  } catch {}
  refreshTab();
  settings.permissionMode = $('modeSelect').value;

  let turn = null;
  let textEl = null;
  let thinkEl = null;
  let textBuf = '';
  let thinkBuf = '';
  let raf = 0;
  let liveTools = null;
  const liveCards = new Map();
  const typing = el('div', 'typing', '<i></i><i></i><i></i>');

  const flush = () => {
    raf = 0;
    if (textEl) {
      textEl.innerHTML = renderMarkdown(textBuf);
      textEl.classList.add('cursor');
    }
    if (thinkEl) thinkEl.querySelector('.md').textContent = thinkBuf;
    scrollBottom();
  };
  const schedule = () => raf || (raf = requestAnimationFrame(flush));

  const hooks = {
    emit(ev) {
      switch (ev.type) {
        case 'assistant_start':
          turn = el('div', 'turn');
          turn.appendChild(typing);
          $('messages').appendChild(turn);
          textEl = thinkEl = null;
          textBuf = thinkBuf = '';
          liveTools = null;
          liveCards.clear();
          scrollBottom();
          break;
        case 'thinking':
          typing.remove();
          if (!thinkEl) {
            thinkEl = el('details', 'thinking');
            thinkEl.innerHTML = `<summary>${escapeHtml(t('chat.thinking'))}</summary><div class="md"></div>`;
            turn.appendChild(thinkEl);
          }
          thinkBuf += ev.delta;
          schedule();
          break;
        case 'text':
          typing.remove();
          if (!textEl) {
            textEl = el('div', 'md');
            turn.appendChild(textEl);
            liveTools = null;
          }
          textBuf += ev.delta;
          schedule();
          break;
        case 'tool_start': {
          typing.remove();
          if (!liveTools) {
            liveTools = el('div', 'tools');
            turn.appendChild(liveTools);
          }
          const card = toolCard({ id: ev.id, name: ev.name, input: {} }, null, 'pending');
          liveCards.set(ev.id, card);
          liveTools.appendChild(card);
          textEl = null;
          textBuf = '';
          scrollBottom();
          break;
        }
        case 'assistant_end': {
          cancelAnimationFrame(raf);
          raf = 0;
          typing.remove();
          renderAssistant(ev.message, new Map(), turn);
          if (ev.usage && (ev.usage.input || ev.usage.output)) {
            const u = el('div', 'usage', escapeHtml(t('chat.usage', { input: (ev.usage.input || 0).toLocaleString(locale()), output: (ev.usage.output || 0).toLocaleString(locale()) })));
            turn.appendChild(u);
          }
          scrollBottom();
          break;
        }
        case 'approval':
          break;
        case 'tool_running': {
          const card = turn?.__cards?.get(ev.call.id);
          if (card) card.className = 'tool running';
          break;
        }
        case 'tool_result': {
          const card = turn?.__cards?.get(ev.call.id);
          if (card) fillToolBody(card, ev.result);
          scrollBottom();
          break;
        }
        case 'notice':
          notice(ev.text);
          break;
      }
    },
    async preview(call) {
      if (!['click', 'type', 'key', 'form_input', 'hover', 'navigate', 'javascript', 'tabs_close', 'tabs_create', 'tabs_switch'].includes(call.name)) return null;
      try {
        return await chrome.runtime.sendMessage({ type: 'describe', name: call.name, input: call.input, ctx });
      } catch {
        return null;
      }
    },
    async approve(call, preview) {
      chrome.runtime.sendMessage({ type: 'run-state', run: runId, state: 'approval' }).catch(() => {});
      const d = await approvalCard(turn, call, preview);
      chrome.runtime.sendMessage({ type: 'run-state', run: runId, state: 'running' }).catch(() => {});
      return d;
    },
    execTool(call) {
      return chrome.runtime.sendMessage({ type: 'tool', name: call.name, input: call.input, ctx });
    },
    save: () => saveConversation(conv),
  };

  try {
    await runAgent({ profile, settings, conv, signal: controller.signal, hooks });
  } catch (e) {
    typing.remove();
    textEl?.classList.remove('cursor');
    repairConversation();
    if (e?.name === 'AbortError') notice(t('chat.stopped'));
    else notice(e?.message || String(e), 'err', true);
  } finally {
    if (textEl) textEl.classList.remove('cursor');
    running = null;
    pendingApproval = null;
    setRunning(false);
    chrome.runtime.sendMessage({ type: 'run-end', run: runId }).catch(() => {});
    await saveConversation(conv);
    refreshTab();
  }
}

function approvalCard(turn, call, preview) {
      return new Promise((resolve) => {
        const [verb, sub] = toolLabel(call);
        const card = el('div', 'approval');
        const target = preview?.target?.name ? ` “${short(preview.target.name, 60)}”` : sub ? ` ${sub}` : '';
        let extra = '';
        if (call.name === 'type') extra = `<div class="where">${escapeHtml(t('appr.text', { text: short(call.input.text, 140) }))}</div>`;
        if (call.name === 'javascript') extra = `<pre class="where">${escapeHtml(short(call.input.code, 400))}</pre>`;
        card.innerHTML = `<div class="what">${escapeHtml(t('appr.wants', { verb, target }))}</div>${extra}<div class="where">${escapeHtml(preview?.host || preview?.url || '')}</div>`;
        const btns = el('div', 'btns');
        const mk = (label, cls, val) => {
          const b = el('button', 'btn sm ' + cls, label);
          b.onclick = () => {
            card.classList.add('done');
            btns.innerHTML = `<span class="muted small">${escapeHtml(val === 'deny' ? t('appr.denied') : t('appr.allowed'))}</span>`;
            pendingApproval = null;
            resolve(val);
          };
          return b;
        };
        btns.append(mk(escapeHtml(t('appr.allow')), 'primary', 'allow'), mk(escapeHtml(t('appr.always')), '', 'always'), mk(escapeHtml(t('appr.deny')), 'danger', 'deny'));
        card.appendChild(btns);
        const toolCardEl = turn?.__cards?.get(call.id);
        if (toolCardEl) toolCardEl.after(card);
        else (turn || $('messages')).appendChild(card);
        scrollBottom(true);
        pendingApproval = () => resolve('deny');
      });
}

// ------------------------------------------------------------------ local AI mode (CLI agents through the broker)

function lastUserText() {
  for (let i = conv.messages.length - 1; i >= 0; i--) {
    const m = conv.messages[i];
    if (m.role === 'user') return m.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  }
  return '';
}

function transcriptForContext(limit = 12) {
  const out = [];
  for (const m of conv.messages.slice(0, -1)) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const t = (m.content || []).filter((c) => c.type === 'text' && !c.meta).map((c) => c.text).join('\n');
    if (t) out.push({ role: m.role, text: t.slice(0, 4000) });
  }
  return out.slice(-limit);
}

async function startLocalRun(profile, taskTitle = '') {
  const runId = newRunKey();
  const controller = new AbortController();
  const startTab = await workingTab();
  running = { controller, runId, tabId: startTab?.id };
  setRunning(true);
  refreshTab();
  settings.permissionMode = $('modeSelect').value;
  if (!(conv.alwaysAllowed instanceof Set)) conv.alwaysAllowed = new Set(conv.alwaysAllowed || []);

  const lastUser = conv.messages[conv.messages.length - 1];
  if (lastUser?.content?.some((c) => c.type === 'image')) notice(t('chat.localNoImage'));

  const same = !!conv.local && conv.local.agent === profile.agent && conv.local.model === profile.model && !!conv.local.sessionId;
  const history = transcriptForContext();
  let prompt = lastUserText();
  if (!same && history.length) {
    prompt = 'Conversation so far (for context):\n' + history.map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.text}`).join('\n\n') + '\n\n---\nNew message:\n' + prompt;
  }

  const msg = { role: 'assistant', content: [], model: profileTitle(profile), local: true };
  const results = { role: 'tool', results: [], local: true };
  const resultsById = new Map();
  const turn = el('div', 'turn');
  const typing = el('div', 'typing', '<i></i><i></i><i></i>');
  turn.appendChild(typing);
  $('messages').appendChild(turn);
  scrollBottom(true);

  let raf = 0;
  const paint = () => {
    raf = 0;
    renderAssistant(msg, resultsById, turn);
    const mds = turn.querySelectorAll(':scope > .md');
    if (mds.length) mds[mds.length - 1].classList.add('cursor');
    if (!msg.content.length) turn.appendChild(typing);
    scrollBottom();
  };
  const schedule = () => raf || (raf = requestAnimationFrame(paint));
  const lastBlock = () => msg.content[msg.content.length - 1];
  let breakText = false;

  const done = await new Promise((resolve) => {
    const onMsg = async (m) => {
      if (m.runId && m.runId !== runId) return;
      if (m.type === 'approve') {
        const d = await approvalCard(turn, m.call, m.preview);
        if (d === 'always') conv.alwaysAllowed.add(m.call.name);
        try {
          localPort().postMessage({ type: 'approval', key: m.key, decision: d });
        } catch {}
        return;
      }
      if (m.type !== 'event') return;
      const ev = m.event;
      switch (ev.kind) {
        case 'session':
          conv.local = { agent: profile.agent, model: profile.model, sessionId: ev.id };
          break;
        case 'text': {
          const b = lastBlock();
          if (b?.type === 'text' && !breakText) b.text += ev.delta;
          else msg.content.push({ type: 'text', text: ev.delta });
          breakText = false;
          schedule();
          break;
        }
        case 'thinking': {
          const b = lastBlock();
          if (b?.type === 'thinking') b.text += ev.delta;
          else msg.content.push({ type: 'thinking', text: ev.delta });
          schedule();
          break;
        }
        case 'turn_end':
          breakText = true;
          break;
        case 'tool_start':
        case 'tool': {
          let c = msg.content.find((x) => x.type === 'tool_call' && x.id === ev.id);
          if (!c) msg.content.push((c = { type: 'tool_call', id: ev.id, name: ev.name, input: {} }));
          if (ev.input) c.input = ev.input;
          schedule();
          break;
        }
        case 'tool_result': {
          const r = { id: ev.id, name: msg.content.find((x) => x.id === ev.id)?.name || '', content: [{ type: 'text', text: ev.text || '' }], isError: !!ev.isError };
          resultsById.set(ev.id, r);
          results.results.push(r);
          schedule();
          break;
        }
        case 'done':
          portHandlers.delete(onMsg);
          resolve(ev);
          break;
      }
    };
    portHandlers.add(onMsg);
    controller.signal.addEventListener('abort', () => {
      try {
        localPort().postMessage({ type: 'stop', runId });
      } catch {}
      setTimeout(() => {
        if (portHandlers.has(onMsg)) {
          portHandlers.delete(onMsg);
          resolve({ kind: 'done', error: t('chat.stopped'), stopped: true });
        }
      }, 4000);
    });
    try {
      localPort().postMessage({
        type: 'run',
        runId,
        agent: profile.agent,
        model: profile.model,
        prompt,
        sessionId: same ? conv.local.sessionId : null,
        system: settings.customInstructions || '',
        history,
        mode: settings.permissionMode,
        alwaysAllowed: [...conv.alwaysAllowed],
        windowId,
        tabId: startTab?.id,
        title: taskTitle || conv.title || '',
      });
    } catch (e) {
      portHandlers.delete(onMsg);
      resolve({ kind: 'done', error: e.message });
    }
  });

  cancelAnimationFrame(raf);
  typing.remove();
  // Tool calls without a result (stopped mid-way) get one so the transcript stays consistent.
  for (const c of msg.content) {
    if (c.type === 'tool_call' && !resultsById.has(c.id)) {
      const r = { id: c.id, name: c.name, content: [{ type: 'text', text: 'Not completed.' }], isError: true };
      resultsById.set(c.id, r);
      results.results.push(r);
    }
  }
  if (msg.content.length) {
    conv.messages.push(msg);
    if (results.results.length) conv.messages.push(results);
  }
  renderAssistant(msg, resultsById, turn);
  if (done.usage && (done.usage.input || done.usage.output)) {
    turn.appendChild(el('div', 'usage', escapeHtml(t('chat.usageLocal', { name: profile.name, input: (done.usage.input || 0).toLocaleString(locale()), output: (done.usage.output || 0).toLocaleString(locale()) }))));
  }
  const stopped = done.stopped || controller.signal.aborted;
  if (done.error) notice(stopped ? t('chat.stopped') : done.error, stopped ? '' : 'err', !stopped);
  running = null;
  pendingApproval = null;
  setRunning(false);
  await saveConversation(conv);
  refreshTab();
}

function stop() {
  if (!running) return;
  if (pendingApproval) pendingApproval();
  running.controller.abort();
}

// ------------------------------------------------------------------ history

async function openHistory() {
  $('historyPanel').classList.remove('hidden');
  $('historySearch').value = '';
  renderHistory('');
  $('historySearch').focus();
}

async function renderHistory(q) {
  const list = $('historyList');
  list.innerHTML = '';
  const items = (await listConversations()).filter((c) => !q || (c.title || '').toLowerCase().includes(q.toLowerCase()));
  if (!items.length) {
    list.appendChild(el('div', 'muted center small', '<br>' + escapeHtml(t('hist.empty'))));
    return;
  }
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let group = '';
  for (const c of items) {
    const g = c.updatedAt >= dayStart ? t('hist.today') : c.updatedAt >= dayStart - 86400000 ? t('hist.yesterday') : c.updatedAt >= dayStart - 7 * 86400000 ? t('hist.week') : t('hist.older');
    if (g !== group) {
      group = g;
      list.appendChild(el('div', 'h-group', g));
    }
    const row = el('div', 'h-item' + (c.id === conv.id ? ' active' : ''));
    const d = new Date(c.updatedAt);
    const prof = settings.profiles.find((x) => x.id === c.profileId);
    row.innerHTML = `<span class="t">${escapeHtml(c.title || t('hist.untitled'))}</span>${prof ? `<span class="m">${escapeHtml(short(profileTitle(prof), 18))}</span>` : ''}<span class="d">${d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}</span>`;
    const del = el('button', 'del', '✕');
    del.title = t('hist.delete');
    del.onclick = async (e) => {
      e.stopPropagation();
      await deleteConversation(c.id);
      if (c.id === conv.id) newChat();
      renderHistory($('historySearch').value);
    };
    row.appendChild(del);
    row.onclick = async () => {
      if (running) stop();
      const loaded = await loadConversation(c.id);
      if (loaded) {
        conv = loaded;
        if (conv.profileId && conv.profileId !== settings.activeProfileId && settings.profiles.some((x) => x.id === conv.profileId)) await selectProfile(conv.profileId);
        renderConversation();
        syncPanelGroup(conv.title || '');
      }
      $('historyPanel').classList.add('hidden');
    };
    list.appendChild(row);
  }
}

function convModelName(c) {
  const p = settings.profiles.find((x) => x.id === c.profileId);
  return p ? profileTitle(p) + (isLocal(p) ? ' ' + t('model.local') : '') : '';
}

function exportCurrent() {
  if (!conv.messages.length) return notice(t('exp.empty'));
  const md = conversationToMarkdown(conv, { modelName: convModelName(conv), t, locale: locale() });
  downloadText(`${fileSafe(conv.title)} - ${new Date().toISOString().slice(0, 10)}.md`, md);
}

async function exportAll() {
  const parts = [];
  for (const e of await listConversations()) {
    const c = await loadConversation(e.id);
    if (c && c.messages?.length) parts.push(conversationToMarkdown(c, { modelName: convModelName(c), t, locale: locale() }));
  }
  if (!parts.length) return alert(t('hist.empty'));
  downloadText(`omni-chats-${new Date().toISOString().slice(0, 10)}.md`, parts.join('\n\n<br>\n\n'));
}

function newChat() {
  if (running) stop();
  conv = newConversation();
  pendingShot = null;
  renderAttachments();
  renderConversation();
  syncPanelGroup('');
  $('input').focus();
}

// ------------------------------------------------------------------ settings

function openSettings() {
  $('settingsPanel').classList.remove('hidden');
  $('setMode').value = settings.permissionMode;
  $('setMaxSteps').value = settings.maxSteps;
  $('setInstructions').value = settings.customInstructions || '';
  $('mcpEnabled').checked = !!settings.mcp.enabled;
  $('mcpUrl').value = settings.mcp.url || '';
  $('mcpToken').value = settings.mcp.token || '';
  $('mcpLabel').value = settings.mcp.label || '';
  $('setShowCursor').checked = settings.showCursor !== false;
  $('setLanguage').value = settings.language || 'auto';
  $('setHumanPace').checked = settings.humanPace !== false;
  $('setWorkInBackground').checked = settings.workInBackground !== false;
  $('setGroupTabs').checked = settings.groupTabs !== false;
  renderDefaultProfileSelect();
  renderProfiles();
  refreshBridge();
  detectAgents(false);
  if (lastBridge?.state !== 'on') scanDirectLocalServers();
}

function renderDefaultProfileSelect() {
  const sel = $('setDefaultProfile');
  sel.innerHTML =
    `<option value="">${escapeHtml(t('set.defaultModelPanel'))}</option>` +
    settings.profiles.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(profileTitle(p))}${isLocal(p) ? ' ' + escapeHtml(t('model.local')) : ` (${escapeHtml(p.name)})`}</option>`).join('');
  sel.value = settings.browserDefaultProfileId || '';
}

function renderBrowserList() {
  const box = $('browserList');
  if (!box) return;
  box.innerHTML = '';
  if (lastBridge?.state !== 'on') {
    box.appendChild(el('div', 'muted small', escapeHtml(t('set.bridgeDown'))));
    return;
  }
  for (const b of lastBridge.browsers || []) {
    const self = b.id === lastBridge.selfId;
    const row = el('div', 'b-item' + (self ? ' self' : ''));
    row.innerHTML = `<div class="meta"><b>${escapeHtml(b.label)}${self ? escapeHtml(t('set.thisBrowser')) : ''}</b><small>${escapeHtml(b.model || t('set.noModel'))} · ${escapeHtml(b.id)}</small></div>`;
    box.appendChild(row);
  }
}

function renderAgentRow(box, a) {
  const row = el('div', 'a-item');
  const tag = a.mode === 'local' ? `<span class="mode-tag local">${escapeHtml(t('set.tagLocal'))}</span>` : a.mode === 'api-local' ? `<span class="mode-tag api">${escapeHtml(t('set.tagLocalModel'))}</span>` : '<span class="mode-tag">MCP</span>';
  row.innerHTML = `<div class="meta"><b>${escapeHtml(a.name)}</b><small>${escapeHtml([a.version, a.noteKey ? t(a.noteKey, { id: a.id }) : a.note].filter(Boolean).join(' · '))}</small></div>${tag}`;
  const btn = el('button', 'btn sm');
  if (a.mode === 'mcp') {
    const connected = !!a.configured;
    btn.className = connected ? 'btn sm' : 'btn primary sm';
    btn.textContent = connected ? t('set.mcpConnected') : t('set.mcpConfig');
    btn.title = connected ? t('set.mcpDisconnectTitle') : t('set.mcpConfigTitle');
    btn.onclick = () => {
      btn.disabled = true;
      btn.textContent = '…';
      try {
        localPort().postMessage({ type: 'configure-mcp', appId: a.id, remove: connected });
      } catch {
        btn.disabled = false;
      }
    };
  } else {
    const has =
      a.mode === 'local'
        ? settings.profiles.some((p) => p.kind === 'local' && p.agent === a.id)
        : settings.profiles.some((p) => p.preset === a.preset && p.baseUrl === a.baseUrl);
    btn.textContent = has ? t('set.added') : t('set.add');
    btn.disabled = has;
    btn.onclick = async () => {
      await addDetected(a);
      renderProfiles();
      renderDefaultProfileSelect();
      renderAgentList();
    };
  }
  row.appendChild(btn);
  box.appendChild(row);
}

function renderAgentList() {
  const box = $('agentList');
  if (!box) return;
  box.innerHTML = '';
  if (lastBridge?.state !== 'on') {
    for (const a of directLocalAgents) renderAgentRow(box, a);
    const setupBox = el('div', 'setup-box');
    setupBox.appendChild(el('div', 'muted small', escapeHtml(t('set.scanNeedsBridge'))));
    const cmd = installCommand(chrome.runtime.id);
    setupBox.appendChild(el('code', 'setup-cmd', escapeHtml(cmd)));
    const btns = el('div', 'row gap wrap');
    const dl = el('button', 'btn primary sm', escapeHtml(t('set.installBridge')));
    dl.onclick = () => {
      const file = downloadInstaller(chrome.runtime.id);
      dl.textContent = t('setup.downloaded', { file });
      setTimeout(() => (dl.textContent = t('set.installBridge')), 2500);
    };
    const cp = el('button', 'btn sm', escapeHtml(t('set.copyInstall')));
    cp.onclick = async () => {
      await navigator.clipboard.writeText(cmd).catch(() => {});
      cp.textContent = t('set.copied');
      setTimeout(() => (cp.textContent = t('set.copyInstall')), 1500);
    };
    const open = el('button', 'btn sm', escapeHtml(t('set.openSetup')));
    open.onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('setup.html') }).catch(() => {});
    btns.append(dl, cp, open);
    setupBox.appendChild(btns);
    box.appendChild(setupBox);
    return;
  }
  const list = lastBridge.agents;
  if (!list) {
    box.appendChild(el('div', 'muted small', escapeHtml(t('set.scanning'))));
    return;
  }
  if (!list.length) box.appendChild(el('div', 'muted small', escapeHtml(t('set.noneFound'))));
  for (const a of list) renderAgentRow(box, a);
}

// Where the MCP server lives on this computer (reported by the broker; used by "copy MCP config").
const mcpServerPath = () => lastBridge?.serverPath || '/path/to/omni-agent/mcp/server.js';

function renderProfiles() {
  const list = $('profileList');
  list.innerHTML = '';
  if (!settings.profiles.length) list.appendChild(el('p', 'muted', escapeHtml(t('set.noProviders'))));
  for (const p of settings.profiles) {
    const row = el('div', 'p-item' + (p.id === settings.activeProfileId ? ' active' : ''));
    row.innerHTML = isLocal(p)
      ? `<div class="meta"><b>${escapeHtml(p.name)}</b><small>${escapeHtml(p.model || 'default')} · ${escapeHtml(t('set.localRow'))}</small></div><span class="mode-tag local">${escapeHtml(t('set.tagLocal'))}</span>`
      : `<div class="meta"><b>${escapeHtml(p.name)}</b><small>${escapeHtml(p.model || t('set.noModel'))} · ${escapeHtml(host(p.baseUrl || ''))}</small></div><span class="badge">${escapeHtml(kindOf(p))}</span>`;
    row.onclick = () => openProfileEditor(p);
    list.appendChild(row);
  }
}

async function saveGeneral() {
  settings.permissionMode = $('setMode').value;
  settings.maxSteps = Math.max(1, Math.min(200, Number($('setMaxSteps').value) || 40));
  settings.customInstructions = $('setInstructions').value;
  settings.mcp = {
    enabled: $('mcpEnabled').checked,
    url: $('mcpUrl').value.trim() || 'ws://127.0.0.1:17333/extension',
    token: $('mcpToken').value.trim(),
    label: $('mcpLabel').value.trim(),
  };
  settings.browserDefaultProfileId = $('setDefaultProfile').value || null;
  settings.showCursor = $('setShowCursor').checked;
  settings.humanPace = $('setHumanPace').checked;
  settings.workInBackground = $('setWorkInBackground').checked;
  settings.groupTabs = $('setGroupTabs').checked;
  $('modeSelect').value = settings.permissionMode;
  await saveSettings(settings);
  setTimeout(refreshBridge, 400);
}

function openProfileEditor(p, isNew = false) {
  editingProfile = { ...p, __new: isNew || !settings.profiles.some((x) => x.id === p.id) };
  $('profilePanel').classList.remove('hidden');
  $('profileTitle').textContent = editingProfile.__new ? t('pf.newProvider') : p.name;
  $('pfName').value = p.name;
  $('pfPreset').value = p.preset;
  $('pfBaseUrl').value = p.baseUrl || '';
  $('pfKey').value = p.apiKey || '';
  $('pfKey').placeholder = PRESETS[p.preset]?.keyHint || '';
  $('pfKey').type = 'password';
  $('pfKeyToggle').textContent = t('pf.show');
  $('pfModel').value = p.model || '';
  $('pfMaxTokens').value = p.maxTokens || '';
  $('pfEffort').value = p.effort || '';
  $('pfVision').checked = p.vision !== false;
  $('pfThinking').checked = p.thinking !== 'off';
  $('pfModelList').innerHTML = '';
  $('pfTestResult').classList.add('hidden');
  $('pfDelete').classList.toggle('hidden', editingProfile.__new);
  const local = isLocal(p);
  document.querySelectorAll('#profilePanel .api-only').forEach((x) => x.classList.toggle('hidden', local));
  $('pfTest').classList.toggle('hidden', local);
  $('pfFetchModels').classList.toggle('hidden', local);
  $('pfLocalInfo').classList.toggle('hidden', !local);
  if (local) {
    $('pfLocalInfo').innerHTML = t('pf.localInfo', { name: escapeHtml(p.name), models: escapeHtml((p.models || []).filter((m) => m !== 'default').join(', ')) });
    $('pfModelList').innerHTML = (p.models || ['default']).map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
    return;
  }
  if (!p.model && (p.apiKey || PRESETS[p.preset]?.noKey)) fetchModels(true);
}

function readProfileForm() {
  if (isLocal(editingProfile)) return { ...editingProfile, name: $('pfName').value.trim() || editingProfile.name, model: $('pfModel').value.trim() || 'default' };
  const preset = $('pfPreset').value;
  return {
    ...editingProfile,
    name: $('pfName').value.trim() || presetLabel(preset) || t('pf.providerFallback'),
    preset,
    kind: PRESETS[preset]?.kind || 'openai',
    baseUrl: $('pfBaseUrl').value.trim(),
    apiKey: $('pfKey').value.trim(),
    model: $('pfModel').value.trim(),
    maxTokens: $('pfMaxTokens').value ? Number($('pfMaxTokens').value) : '',
    effort: $('pfEffort').value,
    vision: $('pfVision').checked,
    thinking: $('pfThinking').checked ? 'auto' : 'off',
  };
}

async function fetchModels(silent) {
  const p = readProfileForm();
  const btn = $('pfFetchModels');
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const models = await listModels(p);
    $('pfModelList').innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
    if (!$('pfModel').value && models.length) $('pfModel').value = models[0];
    if (!silent) showTest(t('pf.found', { n: models.length }), 'ok');
  } catch (e) {
    if (!silent) showTest(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = t('pf.list');
  }
}

function showTest(msg, kind) {
  const t = $('pfTestResult');
  t.textContent = msg;
  t.className = 'test-result ' + kind;
}

async function testProfile() {
  const p = readProfileForm();
  if (!p.model) return showTest(t('pf.pickModel'), 'err');
  const btn = $('pfTest');
  btn.disabled = true;
  showTest(t('pf.testing'), '');
  const t0 = performance.now();
  let out = '';
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 60000);
    const res = await streamChat({
      profile: { ...p, maxTokens: p.kind === 'anthropic' ? 2000 : p.maxTokens },
      system: 'You are a connection test. Reply with exactly: OK',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Say OK.' }] }],
      tools: [],
      signal: ctl.signal,
      emit: (e) => e.type === 'text' && (out += e.delta),
    });
    clearTimeout(timer);
    const txt = res.content.filter((c) => c.type === 'text').map((c) => c.text).join('') || out;
    showTest(t('pf.works', { ms: Math.round(performance.now() - t0), text: short(txt, 80) }), 'ok');
  } catch (e) {
    showTest(e.name === 'AbortError' ? t('pf.timeout') : e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function saveProfile() {
  const p = readProfileForm();
  if (!p.baseUrl && !isLocal(p)) return showTest(t('pf.needUrl'), 'err');
  delete p.__new;
  const i = settings.profiles.findIndex((x) => x.id === p.id);
  if (i >= 0) settings.profiles[i] = p;
  else settings.profiles.push(p);
  if (!settings.activeProfileId || i < 0) settings.activeProfileId = p.id;
  await saveSettings(settings);
  $('profilePanel').classList.add('hidden');
  renderProfiles();
  renderModelButton();
  if (!conv.messages.length) renderConversation();
}

async function deleteProfile() {
  if (!confirm(t('pf.deleteConfirm', { name: editingProfile.name }))) return;
  settings.profiles = settings.profiles.filter((x) => x.id !== editingProfile.id);
  if (settings.activeProfileId === editingProfile.id) settings.activeProfileId = settings.profiles[0]?.id || null;
  await saveSettings(settings);
  $('profilePanel').classList.add('hidden');
  renderProfiles();
  renderModelButton();
}

// Preset labels that contain words are translated; brand names stay as they are.
const PRESET_KEYS = { openrouter: 'preset.openrouter', ollama: 'preset.ollama', lmstudio: 'preset.lmstudio', custom: 'preset.custom', 'custom-anthropic': 'preset.customAnthropic' };
const presetLabel = (k) => (PRESET_KEYS[k] ? t(PRESET_KEYS[k]) : PRESETS[k]?.label || k);

function renderPresetOptions() {
  const opts = Object.keys(PRESETS)
    .map((k) => `<option value="${k}">${escapeHtml(presetLabel(k))}</option>`)
    .join('');
  const a = $('addPreset').value;
  const b = $('pfPreset').value;
  $('addPreset').innerHTML = opts;
  $('pfPreset').innerHTML = opts;
  if (a) $('addPreset').value = a;
  if (b) $('pfPreset').value = b;
}

// Re-render every visible string after a language change.
function relocalize() {
  setLang(settings.language);
  applyI18n();
  renderPresetOptions();
  renderModelButton();
  setRunning(!!running);
  if (!conv.messages.length) renderConversation();
  if (!$('settingsPanel').classList.contains('hidden')) {
    renderDefaultProfileSelect();
    renderProfiles();
  }
  applyBridge(lastBridge);
}

// ------------------------------------------------------------------ bindings

function bindUI() {
  renderPresetOptions();

  $('input').addEventListener('input', autoGrow);
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (running) stop();
      else document.querySelectorAll('.drawer:not(.hidden), .sheet:not(.hidden), .menu:not(.hidden)').forEach((x) => x.classList.add('hidden'));
    }
  });
  $('sendBtn').onclick = send;
  $('shotBtn').onclick = takeShot;
  $('modeSelect').onchange = async () => {
    settings.permissionMode = $('modeSelect').value;
    await saveSettings(settings);
  };
  $('modelBtn').onclick = (e) => {
    e.stopPropagation();
    openModelMenu();
  };
  document.addEventListener('click', (e) => {
    if (!$('modelMenu').contains(e.target)) $('modelMenu').classList.add('hidden');
    const cp = e.target.closest('.copy-code');
    if (cp) {
      navigator.clipboard.writeText(cp.parentElement.querySelector('code').textContent);
      cp.textContent = '✓';
      setTimeout(() => (cp.textContent = '⧉'), 1200);
    }
  });
  $('newChatBtn').onclick = newChat;
  $('historyBtn').onclick = openHistory;
  $('exportBtn').onclick = exportCurrent;
  $('exportAllBtn').onclick = exportAll;
  $('historySearch').oninput = (e) => renderHistory(e.target.value);
  $('settingsBtn').onclick = openSettings;
  document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => $(b.dataset.close).classList.add('hidden')));

  $('detectBtn').onclick = () => {
    if (lastBridge?.state === 'on') {
      lastBridge.agents = null;
      renderAgentList();
      detectAgents(true);
    } else {
      refreshBridge();
      scanDirectLocalServers();
    }
  };
  $('setLanguage').addEventListener('change', async () => {
    settings.language = $('setLanguage').value;
    await saveSettings(settings);
    relocalize();
  });
  for (const id of ['setMode', 'setMaxSteps', 'setInstructions', 'mcpEnabled', 'mcpUrl', 'mcpToken', 'mcpLabel', 'setDefaultProfile', 'setShowCursor', 'setHumanPace']) {
    $(id).addEventListener('change', saveGeneral);
  }
  $('addProfileBtn').onclick = () => openProfileEditor(newProfile($('addPreset').value), true);
  $('pfPreset').onchange = () => {
    const pr = PRESETS[$('pfPreset').value];
    $('pfBaseUrl').value = pr.baseUrl;
    $('pfKey').placeholder = pr.keyHint || '';
    if (!$('pfName').value || Object.keys(PRESETS).some((k) => presetLabel(k) === $('pfName').value || PRESETS[k].label === $('pfName').value)) $('pfName').value = presetLabel($('pfPreset').value);
    $('pfModel').value = pr.model || '';
    $('pfModelList').innerHTML = '';
  };
  $('pfKeyToggle').onclick = () => {
    const k = $('pfKey');
    k.type = k.type === 'password' ? 'text' : 'password';
    $('pfKeyToggle').textContent = k.type === 'password' ? t('pf.show') : t('pf.hide');
  };
  $('pfFetchModels').onclick = () => fetchModels(false);
  $('pfTest').onclick = testProfile;
  $('pfSave').onclick = saveProfile;
  $('pfDelete').onclick = deleteProfile;
  $('clearHistoryBtn').onclick = async () => {
    if (!confirm(t('set.clearConfirm'))) return;
    const items = await listConversations();
    await chrome.storage.local.remove(['convIndex', ...items.map((c) => 'conv:' + c.id)]);
    newChat();
  };
}

init();
