import { t, setLang, applyI18n } from './lib/i18n.js';
import { loadSettings, saveSettings } from './lib/storage.js';
import { installCommand, downloadInstaller } from './lib/installer.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
};
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

let settings;
let windowId = null;
let port = null;
let lastBridge = null;
const portHandlers = new Set();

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

function host(u) {
  try {
    return new URL(/^[a-z]+:/i.test(u) ? u : 'https://' + u).host;
  } catch {
    return u;
  }
}

const short = (s, n = 44) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

function toolLabel(call) {
  const i = call?.input || {};
  const target = i.ref ? i.ref : i.coordinate ? `(${i.coordinate.join(', ')})` : '';
  switch (call?.name) {
    case 'read_page': return [t('tool.read_page'), i.filter === 'interactive' ? t('tool.read_page.interactive') : ''];
    case 'find': return [t('tool.find'), `“${short(i.query, 36)}”`];
    case 'get_page_text': return [t('tool.get_page_text'), ''];
    case 'screenshot': return [t('tool.screenshot'), ''];
    case 'click': return [i.click_count === 2 ? t('tool.dblclick') : t('tool.click'), target];
    case 'type': return [t('tool.type'), `“${short(i.text, 36)}”`];
    case 'key': return [t('tool.key'), i.keys];
    case 'form_input': return [t('tool.form_input'), `${i.ref} = “${short(i.value, 28)}”`];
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
    case 'update_user': return [t('tool.update_user'), short(i.message || '', 60)];
    case 'javascript': return [t('tool.javascript'), short(i.code, 36)];
    case 'read_console': return [t('tool.read_console'), ''];
    case 'wait': return [t('tool.wait'), `${i.seconds}s`];
    case 'desktop_screenshot': return [t('tool.desktop_screenshot'), ''];
    case 'desktop_mouse': return [t('tool.desktop_mouse'), [i.action, i.x != null ? `(${i.x},${i.y})` : ''].filter(Boolean).join(' ')];
    case 'desktop_type': return [t('tool.desktop_type'), `“${short(i.text, 30)}”`];
    case 'desktop_key': return [t('tool.desktop_key'), i.keys || ''];
    case 'desktop_windows': return [t('tool.desktop_windows'), [i.action, i.title || i.target].filter(Boolean).join(' · ')];
    default: return [call?.name || '', ''];
  }
}

// ------------------------------------------------------------------ init

async function init() {
  settings = await loadSettings();
  setLang(settings.language);
  applyI18n();
  const win = await chrome.windows.getCurrent();
  windowId = win.id;
  $('version').textContent = 'v' + chrome.runtime.getManifest().version + ' · ' + chrome.runtime.id;
  bindUI();
  refreshTab();
  refreshActiveRuns();
  refreshBridge();
  refreshExtState();
  setTimeout(() => detectAgents(false), 600);
}

// ------------------------------------------------------------------ tab chip + active runs

async function refreshTab() {
  try {
    const [active] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
    const tab = (Number.isInteger(extState.tabId) && extState.active ? await chrome.tabs.get(extState.tabId).catch(() => null) : null) || active;
    if (!tab) return;
    $('tabChip').classList.toggle('working', !!extState.active && tab.id === extState.tabId);
    $('tabChip').title = extState.active ? t('tab.jump') : '';
    $('tabTitle').textContent = (tab.title || tab.url || '').replace(/^(?:🟠|🟡|⏸)\s+/, '');
    $('tabFavicon').src = tab.favIconUrl || 'icons/icon16.png';
    $('tabFavicon').onerror = () => ($('tabFavicon').src = 'icons/icon16.png');
  } catch {}
}
chrome.tabs.onActivated.addListener((i) => i.windowId === windowId && refreshTab());
chrome.tabs.onUpdated.addListener((id, info, tab) => (id === extState.tabId || (tab.active && tab.windowId === windowId)) && (info.title || info.status === 'complete') && refreshTab());

const RUN_COLORS = { orange: '#d97757', purple: '#9061c9', cyan: '#0e9fb5', pink: '#d4508f', red: '#d64b3f', grey: '#6b7280', blue: '#3b82f6' };

// Titles of tabs the dock knows only by id; null once the tab is gone.
const tabMeta = new Map();
async function lookUpTab(tabId) {
  tabMeta.set(tabId, null);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  tabMeta.set(tabId, { id: tab.id, title: tab.title, url: tab.url, favIconUrl: tab.favIconUrl, active: tab.active });
  renderExtDock();
}
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabMeta.has(tabId)) tabMeta.set(tabId, null);
  liveTab.delete(tabId);
});
// A tab's title and icon as they change: a run update can catch a new tab before its page has a title.
const liveTab = new Map();
const cleanTitle = (s) => String(s || '').replace(/^(?:🟠|🟡|⏸)\s+/, '');
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!('title' in info || 'favIconUrl' in info || 'url' in info)) return;
  const known = tabId === extState.tabId || tabMeta.get(tabId) || (Array.isArray(extState.tabs) && extState.tabs.some((x) => (x?.id ?? x) === tabId));
  if (!known) return;
  const fresh = { title: cleanTitle(tab.title || tab.url), url: tab.url || tab.pendingUrl || '', favIconUrl: tab.favIconUrl || '' };
  liveTab.set(tabId, fresh);
  const meta = tabMeta.get(tabId);
  if (meta) tabMeta.set(tabId, { ...meta, ...fresh });
  renderExtDock();
});

async function jumpToTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
  if (tab?.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
}

function favImg(url, cls) {
  const img = el('img', cls);
  img.alt = '';
  img.src = url && /^(https?|data):/i.test(url) ? url : 'icons/icon16.png';
  img.onerror = () => {
    img.onerror = null;
    img.src = 'icons/icon16.png';
  };
  return img;
}

function renderActiveRuns(list) {
  const bar = $('activeRunsBar');
  if (!bar) return;
  const items = Array.isArray(list) ? list : [];
  lastRuns = items;
  syncExtTabsFromRuns(items);
  bar.classList.toggle('hidden', !items.length);
  bar.innerHTML = '';
  for (const r of items) {
    const st = r.state === 'approval' || r.state === 'handoff' ? ' approval' : r.state === 'paused' ? ' paused' : r.state === 'idle' ? ' idle' : '';
    const b = el('button', 'run-pill' + st);
    const n = Array.isArray(r.tabs) ? r.tabs.length : 0;
    const label = [r.agentName || (r.mcp ? 'MCP' : 'Omni'), r.taskName, r.title ? short(r.title, 20) : '', n > 1 ? t('run.tabs', { n }) : ''].filter(Boolean).join(' · ');
    b.innerHTML = `<span class="rdot"></span><span class="rtxt">${escapeHtml(label)}</span><span>↗</span>`;
    if (RUN_COLORS[r.color] && !st) b.style.setProperty('--run', RUN_COLORS[r.color]);
    b.title = r.state === 'idle' ? t('run.idleTip') : t('tab.jump');
    b.onclick = () => jumpToTab(r.tabId);
    bar.appendChild(b);
  }
}

// The run list carries the agent's tabs with titles: keep the dock's tab card in step with it.
let lastRuns = [];
function syncExtTabsFromRuns(list) {
  if (!extState.run) return;
  const r = list.find((x) => x.run === extState.run);
  if (!r) return;
  const tabs = Array.isArray(r.tabs) ? r.tabs : [];
  if (JSON.stringify(tabs) === JSON.stringify(extState.tabs) && r.tabId === extState.tabId) return;
  extState.tabs = tabs;
  if (Number.isInteger(r.tabId)) extState.tabId = r.tabId;
  renderExtDock();
  refreshTab();
}

async function refreshActiveRuns() {
  try {
    renderActiveRuns(await chrome.runtime.sendMessage({ type: 'runs-list' }));
  } catch {}
}

// ------------------------------------------------------------------ live external agent dock (Browser + Desktop)

const extState = {
  client: '',
  clientProfile: 'generic',
  run: '',
  tabId: null,
  steps: [],
  active: false,
  paused: false,
  state: 'idle',
  obstacles: [],
  feedback: [],
  plan: null,
  tabs: [],
};

function applyExtStateSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  extState.client = snap.client || extState.client;
  extState.clientProfile = snap.clientProfile || extState.clientProfile;
  extState.run = snap.run || extState.run;
  if (Number.isInteger(snap.tabId)) extState.tabId = snap.tabId;
  extState.active = !!snap.active;
  extState.paused = !!snap.paused;
  extState.state = snap.state || (extState.active ? 'running' : 'idle');
  extState.obstacles = Array.isArray(snap.obstacles) ? snap.obstacles : [];
  if (Array.isArray(snap.steps)) extState.steps = snap.steps;
  if (Array.isArray(snap.feedback)) extState.feedback = snap.feedback;
  extState.plan = Array.isArray(snap.plan) ? snap.plan : null;
  // The background's copy of the tab list can be older than the run list (run events carry tab ids only).
  const fromRuns = lastRuns.find((x) => x.run === extState.run);
  if (fromRuns && Array.isArray(fromRuns.tabs)) extState.tabs = fromRuns.tabs;
  else if (Array.isArray(snap.tabs) && snap.tabs.every((x) => x && typeof x === 'object')) extState.tabs = snap.tabs;
  renderExtDock();
  refreshTab();
}

async function refreshExtState() {
  try {
    const snap = await chrome.runtime.sendMessage({ type: 'ext-state-get' });
    applyExtStateSnapshot(snap);
  } catch {}
}

function renderExtDock() {
  const dock = $('extAgentDock');
  const hero = $('readyCard');
  if (!dock) return;
  const hasContent = extState.steps.length > 0 || extState.obstacles.length > 0 || extState.feedback.length > 0 || extState.active || !!extState.plan;
  dock.classList.toggle('hidden', !hasContent);
  if (hero) hero.classList.toggle('hidden', hasContent);
  if (!hasContent) return;

  const prevIn = dock.querySelector('#extFeedbackInput');
  const hadFocus = prevIn && document.activeElement === prevIn;
  const savedDraft = prevIn ? prevIn.value : '';

  const isHandoff = extState.state === 'handoff' || extState.obstacles.length > 0;
  dock.classList.toggle('idle', !extState.active && !isHandoff);
  dock.classList.toggle('handoff', isHandoff);
  dock.classList.toggle('paused', !!extState.paused);
  dock.innerHTML = '';

  const head = el('div', 'ext-dock-head');
  const clientLabel = extState.client || 'MCP';
  const titleText = isHandoff
    ? t('ext.handoff', { client: clientLabel })
    : extState.paused
      ? t('ext.paused', { client: clientLabel })
      : extState.active
        ? t('ext.live', { client: clientLabel })
        : t('ext.idle', { client: clientLabel });
  head.innerHTML = `<span class="ext-dock-dot"></span><span class="ext-dock-badge">${escapeHtml(clientLabel)}</span><span class="ext-dock-title">${escapeHtml(titleText)} (${extState.steps.length})</span>`;

  const acts = el('div', 'ext-dock-actions');
  if (isHandoff) {
    const hBtn = el('button', 'ext-dock-btn ok', escapeHtml(t('hud.doneResume')));
    hBtn.id = 'extHandoffDoneBtn';
    hBtn.onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'handoff-done-from-panel', run: extState.run }).catch(() => {});
      extState.obstacles = [];
      extState.state = 'running';
      renderExtDock();
    };
    acts.appendChild(hBtn);
  }
  if ((extState.active || extState.paused || isHandoff) && extState.run) {
    const pBtn = el('button', 'ext-dock-btn', escapeHtml(extState.paused ? t('hud.resume') : t('hud.pause')));
    pBtn.id = 'extPauseBtn';
    pBtn.onclick = async () => {
      const res = await chrome.runtime.sendMessage({ type: 'toggle-pause-from-page', run: extState.run }).catch(() => null);
      if (res) extState.paused = !!res.paused;
      renderExtDock();
    };
    const sBtn = el('button', 'ext-dock-btn danger', escapeHtml(t('hud.stop')));
    sBtn.id = 'extStopBtn';
    sBtn.onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'stop-from-page', run: extState.run }).catch(() => {});
      extState.active = false;
      extState.paused = false;
      extState.state = 'stopped';
      renderExtDock();
    };
    acts.append(pBtn, sBtn);
  }
  const xBtn = el('button', 'ext-dock-btn', '×');
  xBtn.onclick = async () => {
    extState.steps = [];
    extState.feedback = [];
    extState.obstacles = [];
    extState.plan = null;
    extState.active = false;
    await chrome.runtime.sendMessage({ type: 'ext-state-clear' }).catch(() => {});
    renderExtDock();
  };
  acts.appendChild(xBtn);
  head.appendChild(acts);
  dock.appendChild(head);

  if (extState.obstacles.length) {
    const obRow = el('div', 'ext-dock-obs');
    obRow.textContent = extState.obstacles.map((o) => `${o.kind}: ${o.message || o.detail || ''}`).join(' · ');
    dock.appendChild(obRow);
  }

  // Where the agent is working: that tab (click to go there) and the other tabs it has open. A tab known
  // only by its id (for example after the run ended) shows the tab's own title, and nothing once it is closed.
  const withMeta = (x) => {
    if (x.title || x.url) return x;
    const meta = tabMeta.get(x.id);
    if (meta === undefined) lookUpTab(x.id);
    return meta ? { ...meta, ...x, title: meta.title, url: meta.url } : null;
  };
  const live = (x) => (x && liveTab.has(x.id) ? { ...x, ...liveTab.get(x.id) } : x);
  const tabs = (Array.isArray(extState.tabs) ? extState.tabs : [])
    .map((x) => (Number.isInteger(x) ? { id: x } : x))
    .filter((x) => x && Number.isInteger(x.id))
    .map(withMeta)
    .filter(Boolean)
    .map(live);
  const work = tabs.find((x) => x.working) || tabs.find((x) => x.id === extState.tabId) || (Number.isInteger(extState.tabId) ? live(withMeta({ id: extState.tabId })) : null);
  if (work) {
    const card = el('div', 'ext-work');
    card.id = 'extWorkTab';
    card.dataset.tabId = String(work.id);
    card.title = t('tab.jump');
    card.appendChild(favImg(work.favIconUrl, 'ext-work-fav'));
    const meta = el('div', 'ext-work-meta');
    const label = isHandoff ? t('ext.tabHandoff') : extState.active ? t('ext.tabWorking') : t('ext.tabLast');
    const where = [host(work.url || ''), work.active ? t('ext.tabVisible') : ''].filter(Boolean).join(' · ');
    meta.innerHTML = `<span class="ext-work-label">${escapeHtml(label)}</span><span class="ext-work-title">${escapeHtml(short(work.title || work.url || `#${work.id}`, 80))}</span>${where ? `<span class="ext-work-host">${escapeHtml(where)}</span>` : ''}`;
    card.appendChild(meta);
    const go = el('button', 'ext-dock-btn primary', escapeHtml(t('ext.goToTab')));
    go.id = 'extWorkGo';
    go.onclick = (e) => {
      e.stopPropagation();
      jumpToTab(work.id);
    };
    card.appendChild(go);
    card.onclick = () => jumpToTab(work.id);
    dock.appendChild(card);
    const others = tabs.filter((x) => x.id !== work.id);
    if (others.length) {
      const row = el('div', 'ext-work-tabs');
      row.appendChild(el('span', 'ext-work-tabs-label', escapeHtml(t('ext.otherTabs', { n: others.length }))));
      for (const o of others.slice(0, 8)) {
        const chip = el('button', 'ext-tab-chip' + (o.active ? ' visible' : ''));
        chip.dataset.tabId = String(o.id);
        chip.title = [o.title, o.url].filter(Boolean).join('\n');
        chip.appendChild(favImg(o.favIconUrl, ''));
        chip.appendChild(el('span', '', escapeHtml(short(o.title || host(o.url || '') || `#${o.id}`, 24))));
        chip.onclick = () => jumpToTab(o.id);
        row.appendChild(chip);
      }
      dock.appendChild(row);
    }
  }

  // Non-blocking feedback composer for the controlling MCP agent
  const fbRow = el('div', 'ext-fb-row');
  const fbIn = el('input', 'ext-fb-input');
  fbIn.id = 'extFeedbackInput';
  fbIn.type = 'text';
  fbIn.placeholder = t('fb.placeholder');
  fbIn.value = savedDraft;
  const fbSend = el('button', 'ext-dock-btn primary', escapeHtml(t('fb.send')));
  fbSend.id = 'extFeedbackSend';
  const sendFb = async () => {
    const txt = fbIn.value.trim();
    if (!txt) return;
    fbIn.value = '';
    await chrome.runtime.sendMessage({ type: 'send-feedback', text: txt, source: 'sidepanel', run: extState.run, tabId: extState.tabId }).catch(() => {});
  };
  fbSend.onclick = sendFb;
  fbIn.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendFb();
    }
  };
  fbRow.append(fbIn, fbSend);
  dock.appendChild(fbRow);

  if (extState.feedback.length) {
    const fbList = el('div', 'ext-fb-list');
    for (const f of extState.feedback.slice(-4).reverse()) {
      const pill = el('div', 'ext-fb-item ' + (f.status || 'queued'));
      const stLabel = f.status === 'delivered' ? t('fb.delivered') : f.status === 'buffered' ? t('fb.buffered') : t('fb.queued');
      pill.innerHTML = `<span class="ext-fb-txt">${escapeHtml(short(f.text, 60))}</span><span class="ext-fb-st">${escapeHtml(stLabel)}</span>`;
      fbList.appendChild(pill);
    }
    dock.appendChild(fbList);
  }

  if (extState.plan?.length) {
    // The agent's own checklist (update_user plan): what is done, what it is doing, what is left.
    const planBox = el('div', 'ext-plan');
    const doneN = extState.plan.filter((p) => p.status === 'done').length;
    planBox.innerHTML = `<div class="ext-plan-head">${escapeHtml(t('ext.plan'))} <span>${doneN}/${extState.plan.length}</span></div>`;
    for (const p of extState.plan) {
      const row = el('div', 'ext-plan-item ' + p.status);
      row.innerHTML = `<span class="ext-plan-mark">${p.status === 'done' ? '✓' : p.status === 'doing' ? '▶' : '○'}</span><span>${escapeHtml(p.step)}</span>`;
      planBox.appendChild(row);
    }
    dock.appendChild(planBox);
  }

  const list = el('div', 'ext-dock-steps');
  for (const s of extState.steps.slice(-12).reverse()) {
    if (s.call?.name === 'update_user') {
      // Live narration from the agent: shown as a chat bubble, not as a tool step.
      const say = el('div', 'ext-say');
      say.innerHTML = `<span class="ext-say-from">${escapeHtml(clientLabel)}</span><span class="ext-say-txt">${escapeHtml(String(s.call.input?.message || ''))}</span>`;
      list.appendChild(say);
      continue;
    }
    const [verb, sub] = toolLabel(s.call);
    const row = el('div', 'ext-step' + (s.watch ? ' watch ' + s.watch : ''));
    const watchLabel = { stale: 'ext.watchStale', changed: 'ext.watchChanged', nochange: 'ext.watchNoChange', held: 'ext.watchHeld' }[s.watch];
    const watchTag = watchLabel ? `<span class="ext-watch">${escapeHtml(t(watchLabel))}</span>` : '';
    row.innerHTML = `<span>${s.ok === undefined ? '⏳' : s.ok ? '✓' : s.watch === 'stale' || s.watch === 'held' ? '↻' : '✗'}</span><b>${escapeHtml(verb)}</b><span>${escapeHtml(sub || '')}</span>${watchTag}${s.ms != null ? `<span class="ms">${s.ms}ms</span>` : ''}`;
    list.appendChild(row);
  }
  dock.appendChild(list);

  if (hadFocus) {
    const freshIn = dock.querySelector('#extFeedbackInput');
    if (freshIn) {
      freshIn.focus();
      freshIn.setSelectionRange(freshIn.value.length, freshIn.value.length);
    }
  }
}

// ------------------------------------------------------------------ bridge status + MCP apps

function bridgeError(st) {
  const e = st?.error;
  if (!e) return t('bridge.noConn');
  if (e === 'untrusted') return t('bridge.untrusted', { id: st.extensionId || chrome.runtime.id });
  if (e === 'unreachable') return t('bridge.cannotConnect');
  return e;
}

function applyBridge(st) {
  const hadAgents = !!lastBridge?.agents;
  lastBridge = st;
  if (st?.state === 'on' && !st.agents && !hadAgents) detectAgents(false);
  renderBrowserList();
  renderAgentList();
  const stName = st?.state || 'off';
  const labels = {
    off: t('bridge.off'),
    connecting: t('bridge.connecting'),
    on: t('hub.connected'),
    error: t('bridge.error', { error: bridgeError(st) }),
  };
  $('bridgeDot').className = 'bridge-dot ' + stName;
  $('bridgePill').className = 'bridge-pill ' + stName;
  $('bridgePillText').textContent = stName === 'on' ? t('hub.connected') : stName === 'connecting' ? t('bridge.connecting') : t('bridge.off');
  $('bridgePill').title = labels[stName];
  $('mcpStatusDot').className = 'bridge-dot ' + stName;
  $('mcpStatusText').textContent = labels[stName];
  const act = $('mcpActivity');
  act.innerHTML = '';
  for (const a of (st?.activity || []).slice().reverse().slice(0, 15)) {
    const d = el('div');
    d.innerHTML = `<span>${a.ok === undefined ? '⏳' : a.ok ? '✓' : '✗'}</span><b>${escapeHtml(a.name)}</b><code>${escapeHtml(a.input)}</code>`;
    act.appendChild(d);
  }
}

async function refreshBridge() {
  try {
    applyBridge(await chrome.runtime.sendMessage({ type: 'bridge-status' }));
  } catch {}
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
    row.innerHTML = `<div class="meta"><b>${escapeHtml(b.label)}${self ? escapeHtml(t('set.thisBrowser')) : ''}</b><small>${escapeHtml(b.id)} · v${escapeHtml(b.version || '')}</small></div>`;
    box.appendChild(row);
  }
}

function renderAgentList() {
  const box = $('agentList');
  if (!box) return;
  box.innerHTML = '';
  if (lastBridge?.state !== 'on') {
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
      setTimeout(() => (cp.textContent = t('set.copyInstall')), 1800);
    };
    btns.append(dl, cp);
    setupBox.appendChild(btns);
    box.appendChild(setupBox);
    return;
  }
  const list = (lastBridge.agents || []).filter((a) => a.mode === 'mcp');
  if (!lastBridge.agents) {
    box.appendChild(el('div', 'muted small', escapeHtml(t('set.scanning'))));
    return;
  }
  if (!list.length) {
    box.appendChild(el('div', 'muted small', escapeHtml(t('set.noneFound'))));
    return;
  }
  for (const a of list) {
    const row = el('div', 'a-item');
    row.innerHTML = `<div class="meta"><b>${escapeHtml(a.name)}</b><small>${escapeHtml(a.noteKey ? t(a.noteKey, { id: a.id }) : a.note || '')}</small></div><span class="mode-tag">MCP</span>`;
    const connected = !!a.configured;
    const btn = el('button', connected ? 'btn sm' : 'btn primary sm', escapeHtml(connected ? t('set.mcpConnected') : t('set.mcpConfig')));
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
    row.appendChild(btn);
    box.appendChild(row);
  }
}

// ------------------------------------------------------------------ settings

function openSettings() {
  $('settingsPanel').classList.remove('hidden');
  $('mcpEnabled').checked = !!settings.mcp.enabled;
  $('mcpUrl').value = settings.mcp.url || '';
  $('mcpToken').value = settings.mcp.token || '';
  $('mcpLabel').value = settings.mcp.label || '';
  $('setShowCursor').checked = settings.showCursor !== false;
  $('setLanguage').value = settings.language || 'auto';
  $('setHumanPace').checked = settings.humanPace !== false;
  $('setAutoShot').checked = settings.autoScreenshot !== false;
  $('setWorkInBackground').checked = settings.workInBackground !== false;
  $('setGroupTabs').checked = settings.groupTabs !== false;
  $('setCollapseDone').checked = !!settings.collapseDoneGroups;
  refreshBridge();
}

async function saveGeneral() {
  settings.mcp = {
    enabled: $('mcpEnabled').checked,
    url: $('mcpUrl').value.trim() || 'ws://127.0.0.1:17333/extension',
    token: $('mcpToken').value.trim(),
    label: $('mcpLabel').value.trim(),
  };
  settings.showCursor = $('setShowCursor').checked;
  settings.humanPace = $('setHumanPace').checked;
  settings.autoScreenshot = $('setAutoShot').checked;
  settings.workInBackground = $('setWorkInBackground').checked;
  settings.groupTabs = $('setGroupTabs').checked;
  settings.collapseDoneGroups = $('setCollapseDone').checked;
  await saveSettings(settings);
  setTimeout(refreshBridge, 400);
}

function relocalize() {
  setLang(settings.language);
  applyI18n();
  applyBridge(lastBridge);
  renderExtDock();
}

// ------------------------------------------------------------------ messages & bindings

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'bridge-update') applyBridge(msg.status);
  if (msg?.type === 'runs-update') renderActiveRuns(msg.runs);
  if (msg?.type === 'ext-state-update') applyExtStateSnapshot(msg.state);
  if (msg?.type === 'mcp-configured') detectAgents(true);
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area === 'local' && changes.settings && settings) {
    const before = settings.language;
    settings = await loadSettings();
    if (settings.language !== before) relocalize();
  }
});

function bindUI() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.sheet:not(.hidden)').forEach((x) => x.classList.add('hidden'));
    }
  });
  $('settingsBtn').onclick = openSettings;
  $('detectTopBtn').onclick = $('detectBtn').onclick = () => {
    if (lastBridge?.state === 'on') {
      lastBridge.agents = null;
      renderAgentList();
      detectAgents(true);
    } else {
      refreshBridge();
    }
  };
  $('tabChip').onclick = () => jumpToTab(extState.tabId);
  document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => $(b.dataset.close).classList.add('hidden')));
  $('setLanguage').addEventListener('change', async () => {
    settings.language = $('setLanguage').value;
    await saveSettings(settings);
    relocalize();
  });
  for (const id of ['mcpEnabled', 'mcpUrl', 'mcpToken', 'mcpLabel', 'setShowCursor', 'setHumanPace', 'setAutoShot', 'setWorkInBackground', 'setGroupTabs', 'setCollapseDone']) {
    $(id).addEventListener('change', saveGeneral);
  }
}

init();
