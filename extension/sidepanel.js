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
  tab_manage: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M8 12h8M12 9v6"/>',
  tab_groups: '<rect x="3" y="6" width="8" height="12" rx="2"/><rect x="13" y="6" width="8" height="12" rx="2"/>',
  windows: '<rect x="3" y="4" width="14" height="12" rx="2"/><path d="M7 20h12a2 2 0 0 0 2-2V8"/>',
  bookmarks: '<path d="M6 4h12v17l-6-4-6 4z"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  downloads: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  sessions: '<path d="M9 14L4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
  cookies: '<circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="9" r="1"/><circle cx="14" cy="15" r="1"/>',
  drag: '<path d="M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20"/>',
  dialog: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 10h8M8 14h5"/>',
  dismiss_popups: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/>',
  read_network: '<path d="M4 17l4-4 4 4 8-8"/><path d="M16 9h4v4"/>',
  upload_file: '<path d="M12 16V5M7 10l5-5 5 5M5 20h14"/>',
  notify: '<path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M10 21h4"/>',
  javascript: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4"/>',
  read_console: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>',
  wait: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  agent_status: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 2"/>',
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
    case 'tabs_create': return [t('tool.tabs_create'), [i.task, i.url ? host(i.url) : ''].filter(Boolean).join(' · ')];
    case 'tabs_switch': return [t('tool.tabs_switch'), `#${i.tabId}`];
    case 'tabs_close': return [t('tool.tabs_close'), `#${i.tabId}`];
    case 'tab_manage': return [t('tool.tab_manage'), i.action || ''];
    case 'tab_groups': return [t('tool.tab_groups'), [i.action, i.title].filter(Boolean).join(' · ')];
    case 'windows': return [t('tool.windows'), i.action || ''];
    case 'bookmarks': return [t('tool.bookmarks'), [i.action, i.query || i.title].filter(Boolean).join(' · ')];
    case 'history': return [t('tool.history'), [i.action, i.query].filter(Boolean).join(' · ')];
    case 'downloads': return [t('tool.downloads'), i.action || ''];
    case 'sessions': return [t('tool.sessions'), i.action || ''];
    case 'cookies': return [t('tool.cookies'), [i.action, i.name || i.domain].filter(Boolean).join(' · ')];
    case 'drag': return [t('tool.drag'), `${i.from_ref || ''} → ${i.to_ref || ''}`.trim()];
    case 'dialog': return [t('tool.dialog'), i.action || ''];
    case 'dismiss_popups': return [t('tool.dismiss_popups'), i.prefer || ''];
    case 'read_network': return [t('tool.read_network'), i.pattern || ''];
    case 'upload_file': return [t('tool.upload_file'), i.ref || ''];
    case 'notify': return [t('tool.notify'), short(i.title || i.message || '', 30)];
    case 'javascript': return [t('tool.javascript'), short(i.code, 40)];
    case 'read_console': return [t('tool.read_console'), ''];
    case 'wait': return [t('tool.wait'), `${i.seconds}s`];
    case 'agent_status': return [t('tool.agent_status'), ''];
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
  refreshActiveRuns();
  refreshExtState();
  refreshBridge();
  checkPendingPrompt();
  updateComposerButtons();
  $('input').focus();
  setTimeout(() => detectAgents(false), 800);
}

function activeProfile() {
  return settings.profiles.find((p) => p.id === settings.activeProfileId) || settings.profiles[0] || null;
}

// ------------------------------------------------------------------ tab chip

async function refreshTab() {
  try {
    const [active] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
    const boundId = running?.tabId || conv?.tabId || (extState.active ? extState.tabId : null);
    const isWorking = (!!running?.tabId || (extState.active && Number.isInteger(extState.tabId))) && Number.isInteger(boundId);
    let tab = boundId ? await chrome.tabs.get(boundId).catch(() => null) : null;
    $('tabChip').classList.toggle('working', isWorking && !!tab);
    $('tabChip').classList.toggle('paused', !running && extState.active && extState.paused && !!tab);
    $('tabChip').classList.toggle('handoff', !running && extState.active && extState.handoff && !!tab);
    $('tabChip').title = tab && isWorking ? t('tab.jump') : '';
    const canBind = !!tab && !!active && active.id !== tab.id;
    $('bindTabBtn')?.classList.toggle('hidden', !canBind);
    if (!tab) tab = active;
    if (!tab) return;
    $('tabTitle').textContent = (tab.title || tab.url || '').replace(/^(?:🟠|🟡|⏸)\s+/, '');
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
  if (Number.isInteger(conv?.tabId)) {
    const existing = await chrome.tabs.get(conv.tabId).catch(() => null);
    if (existing) return existing;
    conv.tabId = null;
  }
  const [tab] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
  return tab || null;
}
function renderActiveRuns(list) {
  const bar = $('activeRunsBar');
  if (!bar) return;
  const items = Array.isArray(list) ? list : [];
  // Show the live multi-tab bar when 2+ tasks are running simultaneously or an external/other-tab run is active.
  const show = items.length > 1 || (items.length === 1 && (!running || items[0].run !== running.runId));
  bar.classList.toggle('hidden', !show);
  bar.innerHTML = '';
  if (!show) return;
  for (const r of items) {
    const stCls = r.state === 'approval' ? ' approval' : r.state === 'paused' ? ' paused' : r.state === 'handoff' || r.obstacles?.length ? ' handoff' : '';
    const b = el('button', 'run-pill' + stCls);
    const label = [r.taskName || r.agentName || (r.mcp ? 'MCP' : 'Omni'), short(r.title || `#${r.tabId}`, 22)].filter(Boolean).join(' · ');
    const badge = r.state === 'paused' ? '⏸' : r.obstacles?.length || r.state === 'handoff' ? '⚠' : '↗';
    b.innerHTML = `<span class="rdot"></span><span class="rtxt">${escapeHtml(label)}</span><span>${badge}</span>`;
    b.title = t('tab.jump');
    b.onclick = async () => {
      if (!Number.isInteger(r.tabId)) return;
      const tab = await chrome.tabs.update(r.tabId, { active: true }).catch(() => null);
      if (tab?.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    };
    bar.appendChild(b);
  }
}

async function refreshActiveRuns() {
  try {
    renderActiveRuns(await chrome.runtime.sendMessage({ type: 'runs-list' }));
  } catch {}
}

const extState = {
  client: '',
  clientId: '',
  clientProfile: '',
  run: '',
  tabId: null,
  groupId: null,
  taskName: '',
  state: 'idle',
  active: false,
  paused: false,
  handoff: false,
  obstacles: [],
  steps: [],
  feedback: [],
};

const CLIENT_BADGE_LABELS = {
  antigravity: 'Antigravity',
  'claude-desktop': 'Claude Desktop',
  'claude-code': 'Claude Code',
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  vscode: 'VS Code',
  gemini: 'Gemini',
};

function clientBadgeInfo() {
  const raw = String(extState.client || extState.clientId || 'MCP').trim();
  const prof = String(extState.clientProfile || '').toLowerCase();
  if (prof && CLIENT_BADGE_LABELS[prof]) return { slug: prof, label: CLIENT_BADGE_LABELS[prof] };
  const low = raw.toLowerCase();
  if (/antigravity/.test(low)) return { slug: 'antigravity', label: 'Antigravity' };
  if (/claude.*desktop|claude-ai/.test(low)) return { slug: 'claude-desktop', label: 'Claude Desktop' };
  if (/claude.*code/.test(low)) return { slug: 'claude-code', label: 'Claude Code' };
  if (/claude/.test(low)) return { slug: 'claude', label: 'Claude' };
  if (/codex/.test(low)) return { slug: 'codex', label: 'Codex' };
  if (/cursor/.test(low)) return { slug: 'cursor', label: 'Cursor' };
  if (/windsurf/.test(low)) return { slug: 'windsurf', label: 'Windsurf' };
  if (/vscode|copilot|visual studio/.test(low)) return { slug: 'vscode', label: 'VS Code' };
  if (/gemini/.test(low)) return { slug: 'gemini', label: 'Gemini' };
  return { slug: prof || 'mcp', label: raw || 'MCP' };
}

function obstacleTitle(kind) {
  const k = String(kind || '').toLowerCase();
  if (k === 'captcha') return t('obstacle.captcha');
  if (k === '2fa' || k === 'otp') return t('obstacle.2fa');
  if (k === 'login') return t('obstacle.login');
  if (k === 'dialog') return t('obstacle.dialog');
  if (k === 'modal') return t('obstacle.modal');
  return kind || 'handoff';
}

function applyExtSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  if (snap.run !== undefined) extState.run = snap.run || '';
  if (snap.client !== undefined) extState.client = snap.client || '';
  if (snap.clientId !== undefined) extState.clientId = snap.clientId || '';
  if (snap.clientProfile !== undefined) extState.clientProfile = snap.clientProfile || '';
  if (snap.tabId !== undefined) extState.tabId = snap.tabId;
  if (snap.groupId !== undefined) extState.groupId = snap.groupId;
  if (snap.taskName !== undefined) extState.taskName = snap.taskName || '';
  if (snap.state !== undefined) extState.state = snap.state || 'idle';
  if (snap.active !== undefined) extState.active = !!snap.active;
  if (snap.paused !== undefined) extState.paused = !!snap.paused;
  if (snap.handoff !== undefined) extState.handoff = !!snap.handoff;
  if (Array.isArray(snap.obstacles)) extState.obstacles = snap.obstacles;
  if (Array.isArray(snap.steps)) extState.steps = snap.steps;
  if (Array.isArray(snap.feedback)) extState.feedback = snap.feedback;
  if (Array.isArray(snap.activeRuns)) renderActiveRuns(snap.activeRuns);
  renderExtDock();
  refreshTab();
}

async function refreshExtState() {
  try {
    const snap = await chrome.runtime.sendMessage({ type: 'get-ext-state' });
    if (snap) applyExtSnapshot(snap);
  } catch {}
}

async function submitExtFeedback() {
  const input = $('extFeedbackInput');
  if (!input) return;
  const textVal = input.value.trim();
  if (!textVal) return;
  input.value = '';
  const id = 'fb_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const optimistic = { id, text: textVal, source: 'sidepanel', status: 'queued', ts: Date.now() };
  extState.feedback.push(optimistic);
  if (extState.feedback.length > 20) extState.feedback.shift();
  renderExtDock();
  const res = await chrome.runtime
    .sendMessage({
      type: 'feedback-from-panel',
      id,
      text: textVal,
      run: extState.run,
      client: extState.clientId || undefined,
      tabId: extState.tabId,
      taskName: extState.taskName,
      source: 'sidepanel',
    })
    .catch(() => null);
  if (res?.status) {
    const hit = extState.feedback.find((x) => x.id === id);
    if (hit) hit.status = res.status;
    renderExtDock();
  }
}

function renderExtDock() {
  const dock = $('extAgentDock');
  if (!dock) return;
  const prevInput = $('extFeedbackInput');
  const draft = prevInput ? prevInput.value : '';
  const hadFocus = prevInput && document.activeElement === prevInput;
  const selStart = hadFocus ? prevInput.selectionStart : null;
  const selEnd = hadFocus ? prevInput.selectionEnd : null;

  const hasContent = extState.steps.length > 0 || extState.active || extState.handoff || extState.obstacles.length > 0 || extState.feedback.length > 0;
  if (!hasContent) {
    dock.classList.add('hidden');
    dock.innerHTML = '';
    return;
  }
  dock.classList.remove('hidden');
  const isHandoff = extState.handoff || extState.state === 'handoff' || extState.obstacles.length > 0;
  dock.classList.toggle('idle', !extState.active && !isHandoff);
  dock.classList.toggle('paused', extState.active && extState.paused && !isHandoff);
  dock.classList.toggle('handoff', isHandoff);
  dock.innerHTML = '';

  const badge = clientBadgeInfo();
  const clientLabel = badge.label;
  let titleText = t('ext.idle', { client: clientLabel });
  if (isHandoff) titleText = t('ext.handoff', { client: clientLabel });
  else if (extState.state === 'stopped') titleText = t('ext.stopped', { client: clientLabel });
  else if (extState.active && extState.paused) titleText = t('ext.paused', { client: clientLabel });
  else if (extState.active) titleText = t('ext.live', { client: clientLabel });

  const head = el('div', 'ext-dock-head');
  const stepCount = extState.steps.length ? ` (${extState.steps.length})` : '';
  const taskChip = extState.taskName ? `<span class="ext-task-chip">${escapeHtml(short(extState.taskName, 20))}</span>` : '';
  head.innerHTML = `<span class="ext-dock-dot"></span><span class="ext-client-badge" data-profile="${escapeHtml(badge.slug)}">${escapeHtml(clientLabel)}</span><span class="ext-dock-title">${escapeHtml(titleText)}${stepCount}</span>${taskChip}`;

  const acts = el('div', 'ext-dock-actions');
  if (Number.isInteger(extState.tabId)) {
    const jBtn = el('button', 'ext-dock-btn', escapeHtml(t('ext.jump')));
    jBtn.onclick = async () => {
      const tab = await chrome.tabs.update(extState.tabId, { active: true }).catch(() => null);
      if (tab?.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    };
    acts.appendChild(jBtn);
  }
  if (extState.active && extState.run) {
    const pBtn = el('button', 'ext-dock-btn', escapeHtml(extState.paused ? t('hud.resume') : t('hud.pause')));
    pBtn.id = 'extPauseBtn';
    pBtn.onclick = async () => {
      const type = extState.paused ? 'resume-run' : 'pause-run';
      const ok = await chrome.runtime.sendMessage({ type, run: extState.run, tabId: extState.tabId }).catch(() => false);
      if (ok !== false) extState.paused = !extState.paused;
      extState.state = extState.paused ? 'paused' : 'running';
      renderExtDock();
    };
    const sBtn = el('button', 'ext-dock-btn danger', escapeHtml(t('hud.stop')));
    sBtn.id = 'extStopBtn';
    sBtn.onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'stop-ext-run', run: extState.run, tabId: extState.tabId }).catch(() => {});
      extState.active = false;
      extState.paused = false;
      extState.handoff = false;
      extState.obstacles = [];
      extState.state = 'stopped';
      renderExtDock();
    };
    acts.append(pBtn, sBtn);
  } else if (Number.isInteger(extState.tabId)) {
    const tBtn = el('button', 'ext-dock-btn', escapeHtml(t('ext.takeover')));
    tBtn.onclick = async () => {
      conv.tabId = extState.tabId;
      await saveConversation(conv);
      refreshTab();
      $('input').focus();
    };
    acts.appendChild(tBtn);
  }
  const xBtn = el('button', 'ext-dock-btn', '×');
  xBtn.onclick = () => {
    extState.steps = [];
    extState.feedback = [];
    extState.obstacles = [];
    extState.handoff = false;
    extState.active = false;
    renderExtDock();
  };
  acts.appendChild(xBtn);
  head.appendChild(acts);
  dock.appendChild(head);

  if (isHandoff) {
    const banner = el('div', 'ext-handoff-banner');
    banner.id = 'extHandoffBanner';
    const kinds = (extState.obstacles || []).map((o) => obstacleTitle(o.kind)).filter(Boolean);
    const kindText = kinds.length ? kinds.join(' · ') : obstacleTitle('login');
    const detail = extState.obstacles?.[0]?.detail || t('handoff.detail');
    const info = el('div', 'ext-handoff-info');
    info.innerHTML = `<b>${escapeHtml(t('handoff.banner', { kind: kindText }))}</b><span>${escapeHtml(short(detail, 110))}</span>`;
    const doneBtn = el('button', 'ext-handoff-btn', escapeHtml(t('handoff.done')));
    doneBtn.id = 'extHandoffDoneBtn';
    doneBtn.type = 'button';
    doneBtn.onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'handoff-done-from-panel', run: extState.run, tabId: extState.tabId }).catch(() => {});
      extState.handoff = false;
      extState.paused = false;
      extState.obstacles = [];
      extState.state = 'running';
      renderExtDock();
    };
    banner.append(info, doneBtn);
    dock.appendChild(banner);
  }

  if (extState.active || isHandoff || extState.run) {
    const fbWrap = el('div', 'ext-feedback-wrap');
    const form = el('form', 'ext-feedback-row');
    form.id = 'extFeedbackForm';
    const inp = document.createElement('input');
    inp.id = 'extFeedbackInput';
    inp.className = 'ext-feedback-input';
    inp.type = 'text';
    inp.placeholder = t('fb.placeholder');
    inp.autocomplete = 'off';
    const sendBtn = el('button', 'ext-feedback-send', escapeHtml(t('fb.send')));
    sendBtn.id = 'extFeedbackSend';
    sendBtn.type = 'submit';
    form.onsubmit = (e) => {
      e.preventDefault();
      submitExtFeedback();
    };
    form.append(inp, sendBtn);
    fbWrap.appendChild(form);

    const recentFb = extState.feedback.slice(-3);
    if (recentFb.length) {
      const pills = el('div', 'ext-feedback-pills');
      for (const fb of recentFb) {
        const st = fb.status === 'delivered' ? 'delivered' : fb.status === 'buffered' ? 'buffered' : 'queued';
        const pill = el('div', 'ext-fb-item');
        pill.innerHTML = `<span class="fb-txt">${escapeHtml(short(fb.text, 40))}</span><span class="fb-pill ${st}">${escapeHtml(t('fb.' + st))}</span>`;
        pills.appendChild(pill);
      }
      fbWrap.appendChild(pills);
    }
    dock.appendChild(fbWrap);
  }

  if (extState.steps.length) {
    const list = el('div', 'ext-dock-steps');
    for (const s of extState.steps.slice(-8).reverse()) {
      const [verb, sub] = toolLabel(s.call);
      const row = el('div', 'ext-step');
      row.innerHTML = `<span>${s.ok === undefined ? '⏳' : s.ok ? '✓' : '✗'}</span><b>${escapeHtml(verb)}</b><span>${escapeHtml(sub || '')}</span>${s.ms != null ? `<span class="ms">${s.ms}ms</span>` : ''}`;
      list.appendChild(row);
    }
    dock.appendChild(list);
  }

  const nextInput = $('extFeedbackInput');
  if (nextInput && draft) nextInput.value = draft;
  if (nextInput && hadFocus) {
    nextInput.focus();
    if (selStart != null && selEnd != null) {
      try {
        nextInput.setSelectionRange(selStart, selEnd);
      } catch {}
    }
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'run-tab' && running && msg.run === running.runId) {
    running.tabId = msg.tabId;
    if (Number.isInteger(msg.tabId)) conv.tabId = msg.tabId;
    if (msg.groupId != null) conv.groupId = msg.groupId;
    refreshTab();
  }
  if (msg?.type === 'runs-update') renderActiveRuns(msg.runs);
  if (msg?.type === 'ext-state') applyExtSnapshot(msg.state);
  if (msg?.type === 'feedback-status') {
    const ids = msg.ids ? new Set(msg.ids) : msg.id ? new Set([msg.id]) : null;
    if (ids) {
      for (const fb of extState.feedback) {
        if (ids.has(fb.id)) {
          fb.status = msg.status || 'delivered';
          if (msg.deliveredAt) fb.deliveredAt = msg.deliveredAt;
        }
      }
      renderExtDock();
    }
  }
  if (msg?.type === 'run-guidance' && running && (!msg.run || msg.run === running.runId)) {
    if (!running.local) {
      running.guidanceQueue.push({ id: msg.id, text: msg.text, source: msg.source || 'notch', ts: msg.ts || Date.now() });
      notice(t('fb.sentNotice', { source: msg.source || 'notch', text: msg.text }), 'guidance');
    }
  }
  if (msg?.type === 'mcp-event') {
    if (msg.client) extState.client = msg.client;
    if (msg.clientId) extState.clientId = msg.clientId;
    if (msg.clientProfile) extState.clientProfile = msg.clientProfile;
    if (msg.run) extState.run = msg.run;
    if (Number.isInteger(msg.tabId)) extState.tabId = msg.tabId;
    if (Array.isArray(msg.obstacles)) {
      extState.obstacles = msg.obstacles;
      extState.handoff = msg.obstacles.length > 0;
      if (extState.handoff) extState.state = 'handoff';
    }
    if (msg.phase === 'start') {
      extState.active = true;
      if (!extState.paused && !extState.handoff) extState.state = 'running';
      extState.steps.push({ id: msg.call.id, call: msg.call, ok: undefined, ms: null });
      if (extState.steps.length > 30) extState.steps.shift();
    } else if (msg.phase === 'done') {
      const hit = extState.steps.find((x) => x.id === msg.call.id);
      if (hit) {
        hit.ok = !!msg.ok;
        hit.ms = msg.ms;
      } else {
        extState.steps.push({ id: msg.call.id, call: msg.call, ok: !!msg.ok, ms: msg.ms });
      }
      extState.active = extState.state !== 'done' && extState.state !== 'stopped' ? true : extState.steps.some((x) => x.ok === undefined);
    }
    renderExtDock();
  }
  if (msg?.type === 'stop-run' && running && (!msg.run || msg.run === running.runId)) {
    stop();
  }
});

// ------------------------------------------------------------------ bridge status

function pickReadyAgent() {
  const all = [...(lastBridge?.agents || []), ...directLocalAgents];
  const localOk = all.find((a) => a.mode === 'local' && a.loggedIn !== false);
  if (localOk) return localOk;
  const apiLocal = all.find((a) => a.mode === 'api-local' && a.models?.length);
  if (apiLocal) return apiLocal;
  return all.find((a) => a.mode === 'api-local') || null;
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

function updateToolGroupSummary(group) {
  if (!group) return;
  const cards = [...group.querySelectorAll('.tool')];
  const n = cards.length;
  const hasRunning = cards.some((c) => c.classList.contains('running') || c.classList.contains('pending'));
  const hasErr = cards.some((c) => c.classList.contains('err'));
  group.classList.toggle('running', hasRunning);
  group.classList.toggle('ok', !hasRunning && !hasErr && n > 0);
  group.classList.toggle('err', !hasRunning && hasErr);
  const last = cards[cards.length - 1];
  const lastVerb = last?.querySelector('.tool-label b')?.textContent || '';
  const lbl = group.querySelector('.tg-label');
  if (lbl) {
    lbl.textContent = hasRunning
      ? `${t('tg.running', { n })}${lastVerb ? ' · ' + lastVerb : ''}`
      : t('tg.done', { n });
  }
}

function makeToolGroup(open = false) {
  const details = el('details', 'tool-group');
  if (open) details.open = true;
  details.innerHTML = `<summary><span class="tg-dot"></span><span class="tg-label"></span><span class="tg-chev">▸</span></summary>`;
  const tools = el('div', 'tools');
  details.appendChild(tools);
  return { details, tools };
}

function renderAssistant(m, resultsById, container) {
  const turn = container || el('div', 'turn');
  turn.innerHTML = '';
  const cards = new Map();
  let group = null;
  let tools = null;
  for (const c of m.content) {
    if (c.type === 'thinking' && c.text) {
      if (group) updateToolGroupSummary(group);
      group = tools = null;
      const d = el('details', 'thinking');
      d.innerHTML = `<summary>${escapeHtml(t('chat.thought'))}</summary><div class="md">${escapeHtml(c.text)}</div>`;
      turn.appendChild(d);
    } else if (c.type === 'text' && c.text) {
      if (group) updateToolGroupSummary(group);
      group = tools = null;
      turn.appendChild(el('div', 'md', renderMarkdown(c.text)));
    } else if (c.type === 'tool_call') {
      if (!tools) {
        const g = makeToolGroup(false);
        group = g.details;
        tools = g.tools;
        turn.appendChild(group);
      }
      const r = resultsById.get(c.id);
      const card = toolCard(c, r, r ? (r.isError ? 'err' : 'ok') : 'pending');
      cards.set(c.id, card);
      tools.appendChild(card);
    }
  }
  if (group) updateToolGroupSummary(group);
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
  $('input').placeholder = on ? t('fb.panelPlaceholder') : t('input.placeholder');
  updateComposerButtons();
}

function updateComposerButtons() {
  const guide = $('guideBtn');
  if (!guide) return;
  const hasText = $('input').value.trim().length > 0;
  guide.classList.toggle('hidden', !running || !hasText);
}

async function sendGuidance() {
  if (!running) return;
  const textVal = $('input').value.trim();
  if (!textVal) return;
  $('input').value = '';
  autoGrow();
  updateComposerButtons();
  $('input').focus();
  const id = 'fb_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  if (!running.local) {
    running.guidanceQueue.push({ id, text: textVal, source: 'sidepanel', ts: Date.now() });
    notice(t('fb.sentNotice', { source: 'sidepanel', text: textVal }), 'guidance');
    return;
  }
  const res = await chrome.runtime
    .sendMessage({
      type: 'feedback-from-panel',
      id,
      text: textVal,
      run: 'local:' + running.runId,
      client: 'local:' + running.runId,
      tabId: running.tabId,
      taskName: conv.title || '',
      source: 'sidepanel',
    })
    .catch(() => null);
  const statusLabel = res?.status === 'buffered' ? t('fb.buffered') : t('fb.queued');
  notice(t('fb.sentNotice', { source: statusLabel, text: textVal }), 'guidance');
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
  running = { controller, runId, tabId: startTab?.id, local: false, guidanceQueue: [] };
  setRunning(true);
  const ctx = { windowId, run: runId };
  try {
    const b = await chrome.runtime.sendMessage({
      type: 'run-begin',
      run: runId,
      tabId: startTab?.id,
      windowId,
      title: runTitle,
      task: conv.title || runTitle || '',
      url: !startTab && conv.lastUrl ? conv.lastUrl : '',
    });
    if (b?.tabId) {
      running.tabId = b.tabId;
      conv.tabId = b.tabId;
    }
    if (b?.groupId != null) conv.groupId = b.groupId;
    if (b?.lastUrl) conv.lastUrl = b.lastUrl;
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
          if (card) {
            card.className = 'tool running';
            updateToolGroupSummary(card.closest('.tool-group'));
          }
          break;
        }
        case 'tool_result': {
          const card = turn?.__cards?.get(ev.call.id);
          if (card) {
            fillToolBody(card, ev.result);
            updateToolGroupSummary(card.closest('.tool-group'));
          }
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
    consumeGuidance() {
      if (!running?.guidanceQueue?.length) return [];
      return running.guidanceQueue.splice(0);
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
        const anchor = toolCardEl?.closest('.tool-group') || toolCardEl;
        if (anchor) anchor.after(card);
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
  running = { controller, runId, tabId: startTab?.id, local: true, guidanceQueue: [] };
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
        task: conv.title || taskTitle || '',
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
  if (done.error) {
    const n = notice(stopped ? t('chat.stopped') : done.error, stopped ? '' : 'err', !stopped);
    if (!stopped && /not signed in|login/i.test(done.error) && profile?.agent) {
      const signInBtn = el('button', 'btn primary sm', escapeHtml(t('set.signIn')));
      signInBtn.style.marginLeft = '6px';
      signInBtn.onclick = () => {
        try {
          localPort().postMessage({ type: 'agent-login', agent: profile.agent });
          signInBtn.textContent = t('set.signingIn');
          setTimeout(() => detectAgents(true), 6000);
        } catch {}
      };
      n.appendChild(signInBtn);
    }
  }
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
  $('setCollapseDone').checked = !!settings.collapseDoneGroups;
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
  } else if (a.mode === 'local' && a.loggedIn === false) {
    btn.className = 'btn primary sm';
    btn.textContent = t('set.signIn');
    btn.onclick = () => {
      try {
        localPort().postMessage({ type: 'agent-login', agent: a.id });
        btn.textContent = t('set.signingIn');
        setTimeout(() => detectAgents(true), 6000);
      } catch {}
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
  settings.collapseDoneGroups = $('setCollapseDone').checked;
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
  renderExtDock();
  refreshActiveRuns();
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

  $('input').addEventListener('input', () => {
    autoGrow();
    updateComposerButtons();
  });
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (running) {
        if ($('input').value.trim()) sendGuidance();
      } else {
        send();
      }
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (running) stop();
      else document.querySelectorAll('.drawer:not(.hidden), .sheet:not(.hidden), .menu:not(.hidden)').forEach((x) => x.classList.add('hidden'));
    }
  });
  $('sendBtn').onclick = send;
  if ($('guideBtn')) $('guideBtn').onclick = sendGuidance;
  $('shotBtn').onclick = takeShot;
  // Voice input (Chrome Web Speech API)
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  let speechRec = null;
  if (!SpeechRec && $('micBtn')) $('micBtn').classList.add('hidden');
  if (SpeechRec && $('micBtn')) {
    $('micBtn').onclick = () => {
      if (speechRec) {
        speechRec.stop();
        return;
      }
      const rec = new SpeechRec();
      rec.lang = locale();
      rec.interimResults = true;
      rec.continuous = false;
      const baseText = $('input').value;
      speechRec = rec;
      $('micBtn').classList.add('recording');
      rec.onresult = (ev) => {
        const transcript = [...ev.results].map((r) => r[0]?.transcript || '').join('');
        $('input').value = baseText ? baseText.trimEnd() + ' ' + transcript : transcript;
        autoGrow();
      };
      rec.onend = rec.onerror = () => {
        speechRec = null;
        $('micBtn').classList.remove('recording');
      };
      try {
        rec.start();
      } catch {
        speechRec = null;
        $('micBtn').classList.remove('recording');
      }
    };
  }
  $('tabChip').onclick = async (e) => {
    if (e.target.closest('#bindTabBtn')) return;
    const id = running?.tabId || conv?.tabId;
    if (!Number.isInteger(id)) return;
    const tab = await chrome.tabs.update(id, { active: true }).catch(() => null);
    if (tab?.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  };
  $('bindTabBtn').onclick = async (e) => {
    e.stopPropagation();
    const [active] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
    if (!active) return;
    conv.tabId = active.id;
    if (active.url) conv.lastUrl = active.url;
    if (running) {
      running.tabId = active.id;
      await chrome.runtime.sendMessage({ type: 'tool', name: 'tabs_switch', input: { tabId: active.id }, ctx: { run: running.runId, windowId } }).catch(() => {});
    }
    await saveConversation(conv);
    refreshTab();
  };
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
  for (const id of ['setMode', 'setMaxSteps', 'setInstructions', 'mcpEnabled', 'mcpUrl', 'mcpToken', 'mcpLabel', 'setDefaultProfile', 'setShowCursor', 'setHumanPace', 'setWorkInBackground', 'setGroupTabs', 'setCollapseDone']) {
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
