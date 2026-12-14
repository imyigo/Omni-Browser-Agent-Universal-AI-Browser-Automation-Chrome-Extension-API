// Browser tool executor. Runs ONLY in the background service worker so that a
// single owner holds chrome.debugger sessions (side panel + MCP share it).

import { t } from './i18n.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (t) => ({ content: [{ type: 'text', text: String(t) }] });
const fail = (t) => ({ content: [{ type: 'text', text: String(t) }], isError: true });

// ---------------------------------------------------------------- tab helpers

const RESTRICTED = /^(chrome|edge|about|devtools|chrome-extension|view-source):|^https:\/\/chromewebstore\.google\.com|^https:\/\/chrome\.google\.com\/webstore/;

// ---------------------------------------------------------------- agent workspace
// Every run (a side panel chat, a local AI run, an MCP client) is bound to its own "working tab" and a
// task-specific Chrome tab group. If a tab/group already exists for the user's task (or URL), Omni reuses
// it instead of opening duplicate tabs on top of it.

const TASK_COLORS = ['orange', 'blue', 'purple', 'cyan', 'pink', 'red'];
const runs = new Map(); // runKey -> { tabId, groupId, ownGroup, state, lastUsed, startedAt, step, mcp, taskKey, taskName, color, lastUrl, obstacles }
const tasks = new Map(); // taskKey -> { taskName, groupId, tabId, color, lastUrl, lastUsed }
const ourGroups = new Set(); // tab groups created by Omni (renamed per state; user groups are never renamed)
const groupTasks = new Map(); // groupId -> { taskKey, taskName, color }
// An MCP agent (Antigravity, Cursor…) keeps one "home" tab and colour across restarts and quiet periods,
// so it never scatters new tabs and groups: agent profile -> { tabId, groupId, color, noGroup, lastUsed }.
const agentHomes = new Map();
const groupingTabs = new Set(); // tabs Omni is grouping right now: their groupId change is ours, not the user's
const movedTabs = new Map(); // tabId -> time it moved to another window (it leaves its group for a moment)
const groupPaint = new Map(); // groupId -> titles Omni painted recently (to tell a user's rename from ours)
const userTitled = new Set(); // our groups the user renamed: Omni leaves their title and colour alone
const RUN_IDLE_MS = 120000; // an MCP agent with no call for 2 min is between tasks: calm look, same tab
const RUN_END_MS = 1800000; // …and its run ends after 30 min (or 10 min once its MCP process is gone)
const pausedRuns = new Map(); // runKey -> { paused: boolean, waiters: Function[] }
const notifTabs = new Map(); // notificationId -> tabId
const statusListeners = new Set(); // in-process listeners for background.js
let runsLoaded = null;

function tr(key, fallback, vars) {
  const v = t(key, vars);
  return v === key ? fallback : v;
}

export function onRunStatusChange(fn) {
  if (typeof fn !== 'function') return () => {};
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

export function tabForNotification(notifId) {
  const id = notifTabs.get(notifId);
  notifTabs.delete(notifId);
  return id;
}

export async function pauseRun(key) {
  await loadRuns();
  const r = runs.get(key);
  if (!r) return false;
  let p = pausedRuns.get(key);
  if (!p) pausedRuns.set(key, (p = { paused: true, waiters: [] }));
  else p.paused = true;
  r.state = 'paused';
  await paintGroup(r);
  saveRuns();
  announce(key, r);
  for (const id of runTabs(r)) syncOverlay(key, r, 'state', id).catch(() => {});
  return true;
}

export async function resumeRun(key) {
  await loadRuns();
  const p = pausedRuns.get(key);
  if (p) {
    p.paused = false;
    const list = p.waiters.splice(0);
    for (const fn of list) fn();
    pausedRuns.delete(key);
  }
  const r = runs.get(key);
  if (!r) return false;
  r.state = 'running';
  r.obstacles = [];
  r.lastUsed = Date.now();
  await paintGroup(r);
  saveRuns();
  announce(key, r);
  for (const id of runTabs(r)) syncOverlay(key, r, 'state', id).catch(() => {});
  return true;
}

export async function togglePauseRun(key) {
  const p = pausedRuns.get(key);
  if (p?.paused) return { paused: false, ok: await resumeRun(key) };
  return { paused: true, ok: await pauseRun(key) };
}

async function waitIfPaused(key) {
  if (!key) return;
  const p = pausedRuns.get(key);
  if (!p || !p.paused) return;
  await new Promise((resolve) => p.waiters.push(resolve));
}

function formatTaskName(raw) {
  let s = String(raw || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');
  return s.length > 24 ? s.slice(0, 23).trimEnd() + '…' : s;
}

function taskKeyOf(raw) {
  return formatTaskName(raw).toLowerCase();
}

function pickTaskColor(taskKey) {
  if (!taskKey) return 'orange';
  const prev = tasks.get(taskKey);
  if (prev?.color) return prev.color;
  let h = 0;
  for (let i = 0; i < taskKey.length; i++) h = (h * 31 + taskKey.charCodeAt(i)) >>> 0;
  return TASK_COLORS[h % TASK_COLORS.length];
}

// Chrome tab group colours an agent can own. Yellow, blue and green mean "needs you", "paused" and "done".
const AGENT_COLORS = ['orange', 'purple', 'cyan', 'pink', 'red', 'grey'];
const ACCENT_HEX = { orange: '#d97757', purple: '#9061c9', cyan: '#0e9fb5', pink: '#d4508f', red: '#d64b3f', grey: '#6b7280', blue: '#3b82f6' };

function profileKey(profile, agentName) {
  const raw = profile && profile !== 'generic' ? profile : agentName || '';
  return String(raw).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'mcp';
}

// A run that is working right now (not between tasks, not left behind by an MCP process that exited).
function isLive(r) {
  return !!r && r.state !== 'done' && r.state !== 'idle' && !r.orphan;
}

function runTabs(r) {
  const out = Array.isArray(r?.tabs) ? r.tabs.filter(Number.isInteger) : [];
  if (Number.isInteger(r?.tabId) && !out.includes(r.tabId)) out.unshift(r.tabId);
  return out;
}

function addRunTab(r, tabId) {
  if (!r || !Number.isInteger(tabId)) return false;
  if (!Array.isArray(r.tabs)) r.tabs = [];
  if (r.tabs.includes(tabId)) return false;
  r.tabs.push(tabId);
  while (r.tabs.length > 12) r.tabs.shift();
  return true;
}

// The run that owns a tab (its working tab first, then any other tab it uses).
function runForTab(tabId) {
  let hit = null;
  for (const [key, r] of runs) {
    if (r.tabId === tabId) return [key, r];
    if (!hit && Array.isArray(r.tabs) && r.tabs.includes(tabId)) hit = [key, r];
  }
  return hit;
}

// Same agent, same colour (the first agent is orange like the overlay); a second agent working at the same time gets its own.
function agentColor(profile, key) {
  const taken = new Set([...runs.entries()].filter(([k, o]) => k !== key && isLive(o)).map(([, o]) => o.color));
  const home = agentHomes.get(profile);
  if (home?.color && !taken.has(home.color)) return home.color;
  return AGENT_COLORS.find((c) => !taken.has(c)) || 'orange';
}

function rememberHome(r) {
  if (!r?.mcp || !r.profile) return;
  agentHomes.set(r.profile, {
    tabId: Number.isInteger(r.tabId) ? r.tabId : null,
    groupId: r.groupId ?? null,
    color: r.color || 'orange',
    noGroup: !!r.noGroup,
    lastUsed: Date.now(),
  });
  if (agentHomes.size > 20) {
    const oldest = [...agentHomes.entries()].sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0))[0];
    if (oldest) agentHomes.delete(oldest[0]);
  }
}

// chrome.tabs.group, marked as ours so the groupId change it causes is not taken for the user's.
async function groupTab(opts) {
  const ids = [].concat(opts.tabIds || []);
  for (const id of ids) groupingTabs.add(id);
  try {
    return await chrome.tabs.group(opts);
  } finally {
    setTimeout(() => ids.forEach((id) => groupingTabs.delete(id)), 900);
  }
}

const cleanTitle = (s) => String(s || '').replace(/^(?:🟠|🟡|⏸)\s+/, '');

function normalizeUrl(raw) {
  if (!raw) return '';
  const u = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : 'https://' + raw;
  try {
    const p = new URL(u);
    const pathname = p.pathname.length > 1 ? p.pathname.replace(/\/+$/, '') : p.pathname;
    return `${p.protocol.toLowerCase()}//${p.host.toLowerCase()}${pathname}${p.search}`;
  } catch {
    return u.toLowerCase().replace(/\/+$/, '');
  }
}

function isBlankTab(tab) {
  const u = (tab?.url || tab?.pendingUrl || '').toLowerCase();
  return !u || u === 'about:blank' || u === 'chrome://newtab/' || u === 'edge://newtab/';
}

function loadRuns() {
  if (!runsLoaded) {
    runsLoaded = Promise.all([
      chrome.storage.local.get('omniTasks').catch(() => ({})),
      chrome.storage.session.get('omniRuns').catch(() => ({})),
    ])
      .then(([{ omniTasks }, { omniRuns }]) => {
        // Load persistent task memory first (survives Chrome restarts), then overlay live session state.
        for (const [k, v] of Object.entries(omniTasks || {})) if (!tasks.has(k)) tasks.set(k, v);
        for (const [k, v] of Object.entries(omniRuns?.tasks || {})) tasks.set(k, { ...(tasks.get(k) || {}), ...v });
        for (const [k, v] of Object.entries(omniRuns?.runs || {})) if (!runs.has(k)) runs.set(k, v);
        for (const g of omniRuns?.groups || []) ourGroups.add(g);
        for (const [g, v] of Object.entries(omniRuns?.groupTasks || {})) if (!groupTasks.has(Number(g))) groupTasks.set(Number(g), v);
        for (const [p, v] of Object.entries(omniRuns?.homes || {})) if (!agentHomes.has(p)) agentHomes.set(p, v);
        for (const [g, v] of Object.entries(omniRuns?.paint || {})) if (!groupPaint.has(Number(g))) groupPaint.set(Number(g), v);
        for (const g of omniRuns?.userTitled || []) userTitled.add(g);
        // The pause gate lives in memory: rebuild it for runs that were paused before the worker restarted.
        for (const [k, v] of runs) if (v.state === 'paused' && !pausedRuns.has(k)) pausedRuns.set(k, { paused: true, waiters: [] });
      })
      .catch(() => {});
  }
  return runsLoaded;
}

function saveRuns() {
  // Keep 50 most recent tasks persistently in local storage so repeated tasks survive Chrome restarts.
  const recentTasks = Object.fromEntries(
    [...tasks.entries()].sort((a, b) => (b[1]?.lastUsed || 0) - (a[1]?.lastUsed || 0)).slice(0, 50),
  );
  chrome.storage.local.set({ omniTasks: recentTasks }).catch(() => {});
  chrome.storage.session
    .set({
      omniRuns: {
        runs: Object.fromEntries(runs),
        tasks: recentTasks,
        groups: [...ourGroups],
        groupTasks: Object.fromEntries(groupTasks),
        homes: Object.fromEntries(agentHomes),
        paint: Object.fromEntries(groupPaint),
        userTitled: [...userTitled],
      },
    })
    .catch(() => {});
}

let wsPref = { at: 0, bg: true, group: true, collapseDone: false };
async function workspacePrefs() {
  if (Date.now() - wsPref.at > 4000) {
    const { settings } = await chrome.storage.local.get('settings').catch(() => ({}));
    wsPref = {
      at: Date.now(),
      bg: settings?.workInBackground !== false,
      group: settings?.groupTabs !== false,
      collapseDone: !!settings?.collapseDoneGroups,
    };
  }
  return wsPref;
}

function cleanGroupTitle(title, max = 26) {
  const s = String(title || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

const GROUP_LOOK = {
  idle: (title) => ({ title: title || tr('group.idle', 'Omni'), color: 'orange' }),
  running: (title) => ({ title: title || t('group.running'), color: 'orange' }),
  approval: (title) => ({ title: title ? `${title} ?` : t('group.approval'), color: 'yellow' }),
  handoff: (title) => ({ title: title ? `${title} !` : tr('group.handoff', 'Omni · needs you'), color: 'yellow' }),
  paused: (title) => ({ title: title ? `${title} · ⏸` : t('group.paused'), color: 'blue' }),
  done: (title) => ({ title: title ? `${title} ✓` : t('group.done'), color: 'green' }),
};

function groupLookFor(r) {
  const st = r.state || 'running';
  if (r.taskName) {
    if (st === 'approval') return { title: `${r.taskName} · ?`, color: 'yellow' };
    if (st === 'handoff') return { title: `${r.taskName} · !`, color: 'yellow' };
    if (st === 'paused') return { title: `${r.taskName} · ⏸`, color: 'blue' };
    if (st === 'done') return { title: `${r.taskName} ✓`, color: 'green' };
    if (st === 'idle') return { title: r.taskName, color: r.color || 'orange' };
    return { title: `${r.taskName} · …`, color: r.color || 'orange' };
  }
  if (r.mcp) {
    // An MCP agent's group is named after the agent and keeps its colour; only the state word changes.
    const agent = cleanGroupTitle(r.agentName || 'Omni', 18);
    if (st === 'approval') return { title: tr('group.agentApproval', `${agent} · needs you`, { agent }), color: 'yellow' };
    if (st === 'handoff') return { title: tr('group.agentHandoff', `${agent} · needs you`, { agent }), color: 'yellow' };
    if (st === 'paused') return { title: tr('group.agentPaused', `${agent} · paused`, { agent }), color: 'blue' };
    if (st === 'running') return { title: tr('group.agentRunning', `${agent} · working`, { agent }), color: r.color || 'orange' };
    return { title: agent, color: r.color || 'orange' }; // between tasks / finished: just the agent's name
  }
  return (GROUP_LOOK[st] || GROUP_LOOK.running)(r.title || '');
}

async function paintGroup(r) {
  if (r.groupId == null || !r.ownGroup || !chrome.tabGroups || userTitled.has(r.groupId)) return;
  const look = groupLookFor(r);
  const sig = `${r.groupId}|${look.title}|${look.color}`;
  if (r.painted === sig) return; // nothing to change: no flicker, no extra group events
  try {
    const recent = groupPaint.get(r.groupId) || [];
    groupPaint.set(r.groupId, [...recent.filter((x) => x !== look.title), look.title].slice(-6));
    await chrome.tabGroups.update(r.groupId, look);
    r.painted = sig;
  } catch {
    r.groupId = null;
    r.painted = '';
  }
}

function rememberTask(r, knownUrl = '') {
  if (knownUrl && !/^about:blank|^chrome:\/\/newtab/i.test(knownUrl)) r.lastUrl = knownUrl;
  rememberHome(r);
  if (r.groupId != null && r.ownGroup) {
    ourGroups.add(r.groupId);
    groupTasks.set(r.groupId, {
      taskKey: r.taskKey || '',
      taskName: r.taskName || '',
      color: r.color || 'orange',
      ownerRun: r.runKey || '',
    });
  }
  if (r.taskKey) {
    const prev = tasks.get(r.taskKey);
    tasks.set(r.taskKey, {
      taskName: r.taskName,
      groupId: r.groupId ?? null,
      tabId: r.tabId ?? null,
      color: r.color || 'orange',
      lastUrl: r.lastUrl || prev?.lastUrl || '',
      lastUsed: Date.now(),
    });
  }
}

async function findExistingTaskTab(taskKey, taskName) {
  if (!taskKey) return null;
  const saved = tasks.get(taskKey);
  if (saved) {
    if (Number.isInteger(saved.tabId)) {
      const tab = await chrome.tabs.get(saved.tabId).catch(() => null);
      if (tab) return { tab, groupId: tab.groupId !== -1 ? tab.groupId : saved.groupId, color: saved.color };
    }
    if (saved.groupId != null) {
      const gTabs = await chrome.tabs.query({ groupId: saved.groupId }).catch(() => []);
      if (gTabs.length) return { tab: gTabs[gTabs.length - 1], groupId: saved.groupId, color: saved.color };
    }
  }
  if (chrome.tabGroups && taskName) {
    const groups = await chrome.tabGroups.query({}).catch(() => []);
    const low = taskName.toLowerCase();
    const hit = groups.find((g) => {
      const gt = (g.title || '').toLowerCase();
      return gt === low || gt.startsWith(low + ' ·') || gt === low + ' ✓';
    });
    if (hit) {
      const gTabs = await chrome.tabs.query({ groupId: hit.id }).catch(() => []);
      if (gTabs.length) {
        ourGroups.add(hit.id);
        return { tab: gTabs[gTabs.length - 1], groupId: hit.id, color: saved?.color || hit.color || pickTaskColor(taskKey) };
      }
    }
  }
  return null;
}

async function findExistingUrlTab(rawUrl, preferredGroupId = null) {
  if (!rawUrl) return null;
  const targetNorm = normalizeUrl(rawUrl);
  let targetUrlObj = null;
  try {
    targetUrlObj = new URL(/^[a-z][a-z0-9+.-]*:/i.test(rawUrl) ? rawUrl : 'https://' + rawUrl);
  } catch {
    return null;
  }
  const all = await chrome.tabs.query({ windowType: 'normal' }).catch(() => []);
  // 1. Exact normalized URL match (prefer tab in the same task group).
  const exact = all.filter((t) => normalizeUrl(t.url || t.pendingUrl) === targetNorm);
  if (exact.length) {
    return (preferredGroupId != null && exact.find((t) => t.groupId === preferredGroupId)) || exact[0];
  }
  // 2. Opening a site root when a tab for that origin is already open.
  if ((targetUrlObj.pathname === '/' || targetUrlObj.pathname === '') && !targetUrlObj.search) {
    const sameOrigin = all.find((t) => {
      try {
        return new URL(t.url || t.pendingUrl).origin.toLowerCase() === targetUrlObj.origin.toLowerCase();
      } catch {
        return false;
      }
    });
    if (sameOrigin) return sameOrigin;
  }
  return null;
}

// Put `tabId` into the run's group (creating it on first use). Never pulls a tab out of the user's own
// group, and never puts back a tab the user took out of the group.
async function joinGroup(r, tabId = r.tabId) {
  if (!chrome.tabGroups || r.noGroup || !(await workspacePrefs()).group) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (r.groupId != null && tab.groupId === r.groupId) {
      rememberTask(r);
      return;
    }
    const inGroup = tab.groupId !== -1 && tab.groupId != null;
    const isOurGroup = inGroup && ourGroups.has(tab.groupId);
    if (inGroup && !isOurGroup) {
      // The user's own group: work inside it as it is (it is never renamed or emptied).
      if (r.groupId == null && tabId === r.tabId) {
        r.groupId = tab.groupId;
        r.ownGroup = false;
        r.painted = '';
        rememberTask(r);
      }
      return;
    }
    if (r.groupId != null) {
      try {
        const g = await chrome.tabGroups.get(r.groupId);
        if (g.windowId !== tab.windowId) {
          // The working tab went to another window: give it a matching group there.
          if (tabId === r.tabId) {
            r.groupId = await groupTab({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
            r.ownGroup = true;
            r.painted = '';
            ourGroups.add(r.groupId);
            rememberTask(r, tab.url);
            await paintGroup(r);
          }
          return;
        }
        await groupTab({ groupId: r.groupId, tabIds: [tabId] });
        rememberTask(r, tab.url);
        return;
      } catch {
        r.groupId = null;
      }
    }
    const meta = isOurGroup ? groupTasks.get(tab.groupId) : null;
    // Another agent that is working right now keeps its group; a quiet or finished one's group can be reused.
    const otherLive = !!(meta?.ownerRun && meta.ownerRun !== r.runKey && isLive(runs.get(meta.ownerRun)));
    const sameTaskGroup = isOurGroup && !(r.mcp && otherLive) && (!r.taskKey || !meta?.taskKey || meta.taskKey === r.taskKey);
    if (sameTaskGroup) {
      r.groupId = tab.groupId;
      r.ownGroup = true;
    } else {
      r.groupId = await groupTab({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
      r.ownGroup = true;
      ourGroups.add(r.groupId);
    }
    r.painted = '';
    rememberTask(r);
    await paintGroup(r);
  } catch {}
}

export async function activeRuns() {
  await loadRuns();
  const out = [];
  const strip = (s) => String(s || '').replace(/^(?:🟠|🟡|⏸)\s+/, '');
  for (const [key, r] of runs) {
    const tab = await chrome.tabs.get(r.tabId).catch(() => null);
    const tabsInfo = [];
    for (const id of runTabs(r)) {
      const tb = id === r.tabId ? tab : await chrome.tabs.get(id).catch(() => null);
      if (tb) tabsInfo.push({ id: tb.id, title: strip(tb.title || tb.url), url: tb.url || tb.pendingUrl || '', favIconUrl: tb.favIconUrl || '', active: !!tb.active, working: tb.id === r.tabId });
    }
    out.push({
      run: key,
      tabId: r.tabId,
      windowId: tab?.windowId ?? null,
      title: strip(tab?.title || tab?.url || ''),
      url: tab?.url || tab?.pendingUrl || '',
      favIconUrl: tab?.favIconUrl || '',
      tabs: tabsInfo,
      color: r.color || 'orange',
      profile: r.profile || '',
      groupId: r.groupId ?? null,
      taskName: r.taskName || '',
      agentName: r.agentName || 'Omni',
      step: r.step || 0,
      lastUrl: r.lastUrl || tab?.url || '',
      state: r.state || 'running',
      obstacles: Array.isArray(r.obstacles) ? r.obstacles : [],
      mcp: !!r.mcp,
      plan: Array.isArray(r.plan) ? r.plan : null,
    });
  }
  return out;
}

function broadcastRuns() {
  activeRuns()
    .then((list) => {
      chrome.runtime.sendMessage({ type: 'runs-update', runs: list }).catch(() => {});
      const live = list.filter((x) => x.state !== 'idle');
      if (live.length > 0) {
        const needsApproval = live.some((x) => x.state === 'approval');
        const needsHandoff = live.some((x) => x.state === 'handoff');
        const allPaused = live.every((x) => x.state === 'paused');
        const badgeText = needsApproval ? '?' : needsHandoff ? '!' : allPaused ? '⏸' : live.length > 1 ? String(live.length) : '●';
        const badgeColor = needsApproval || needsHandoff ? '#eab308' : allPaused ? '#3b82f6' : '#d97757';
        chrome.action.setBadgeText({ text: badgeText }).catch(() => {});
        chrome.action.setBadgeBackgroundColor({ color: badgeColor }).catch(() => {});
      } else {
        chrome.action.setBadgeText({ text: '' }).catch(() => {});
        if (!list.length) chrome.runtime.sendMessage({ type: 'runs-idle' }).catch(() => {});
      }
    })
    .catch(() => {});
}

async function notifyIfAway(kind, r) {
  if (!chrome.notifications || !Number.isInteger(r?.tabId)) return;
  try {
    const tab = await chrome.tabs.get(r.tabId).catch(() => null);
    if (!tab) return;
    const win = await chrome.windows.get(tab.windowId).catch(() => null);
    // Don't disturb the user if they are already looking directly at this tab in a focused window.
    if (tab.active && win?.focused) return;
    const id = `omni-${kind}-${Date.now()}`;
    notifTabs.set(id, tab.id);
    const title = r.taskName ? `Omni · ${r.taskName}` : 'Omni Browser Agent';
    const message = kind === 'approval' ? t('notif.approval') : t('notif.done');
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
    });
  } catch {}
}

function announce(key, r, extra = {}) {
  const payload = {
    run: key,
    tabId: r.tabId,
    tabs: runTabs(r),
    groupId: r.groupId ?? null,
    taskName: r.taskName || '',
    agentName: r.agentName || '',
    profile: r.profile || '',
    state: r.state || 'running',
    obstacles: Array.isArray(r.obstacles) ? r.obstacles : [],
    mcp: !!r.mcp,
    ...extra,
  };
  chrome.runtime.sendMessage({ type: 'run-tab', ...payload }).catch(() => {});
  for (const fn of statusListeners) {
    try {
      fn(payload);
    } catch {}
  }
  broadcastRuns();
}

async function activeTabOf(windowId) {
  if (!Number.isInteger(windowId)) {
    try {
      windowId = (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id;
    } catch {
      windowId = undefined;
    }
  }
  const q = Number.isInteger(windowId) ? { active: true, windowId } : { active: true, lastFocusedWindow: true };
  const [tab] = await chrome.tabs.query(q);
  return tab || null;
}

// Immediately show the active tab in an "Omni" tab group when the user opens the panel (or switches chats).
export async function ensurePanelGroup({ tabId, windowId, title = '' } = {}) {
  await loadRuns();
  if (!chrome.tabGroups || !(await workspacePrefs()).group) return null;
  const tab = Number.isInteger(tabId)
    ? await chrome.tabs.get(tabId).catch(() => null)
    : await activeTabOf(windowId);
  if (!tab || RESTRICTED.test(tab.url || tab.pendingUrl || '')) return null;
  const r = { tabId: tab.id, groupId: null, ownGroup: false, state: 'idle', title: cleanGroupTitle(title) };
  await joinGroup(r, tab.id);
  await paintGroup(r);
  saveRuns();
  return { tabId: r.tabId, groupId: r.groupId };
}

// Start a run bound to a task-specific tab & group. Reuses an existing tab for that task instead of opening a duplicate.
export async function beginRun(key, { tabId, windowId, mcp = false, task = '', title = '', url = '', agentName = '', profile = '' } = {}) {
  await loadRuns();
  const explicitTabId = Number.isInteger(tabId);
  const prev = runs.get(key);
  const taskName = formatTaskName(task) || prev?.taskName || '';
  const taskKey = taskKeyOf(taskName);
  const prof = mcp ? profileKey(profile || prev?.profile, agentName || prev?.agentName) : '';
  let color = prev?.color || (taskKey ? pickTaskColor(taskKey) : mcp ? agentColor(prof, key) : pickTaskColor(''));
  let groupId = prev?.groupId ?? null;
  let ownGroup = prev?.ownGroup ?? false;
  let noGroup = !!prev?.noGroup;
  let replaces = null; // a quiet run whose tab this run takes over

  // 1. If a tab already exists for this task, reuse it — never open a new tab on top of it!
  //    If the user closed that task's tab earlier, automatically reopen its lastUrl!
  const existingTask = taskKey ? await findExistingTaskTab(taskKey, taskName) : null;
  const savedTask = taskKey ? tasks.get(taskKey) : null;
  let lastUrl = prev?.lastUrl || savedTask?.lastUrl || '';
  if (existingTask) {
    tabId = existingTask.tab.id;
    groupId = existingTask.groupId ?? groupId;
    ownGroup = groupId != null ? ourGroups.has(groupId) || ownGroup : ownGroup;
    color = existingTask.color || color;
    if (existingTask.tab.url && !isBlankTab(existingTask.tab)) lastUrl = existingTask.tab.url;
  } else if (url || savedTask?.lastUrl) {
    const targetUrl = url || savedTask.lastUrl;
    const existingUrl = await findExistingUrlTab(targetUrl, groupId);
    if (existingUrl) {
      tabId = existingUrl.id;
      lastUrl = existingUrl.url || targetUrl;
    } else if (!Number.isInteger(tabId) || savedTask?.lastUrl) {
      const bg = (await workspacePrefs()).bg;
      const fullUrl = /^[a-z][a-z0-9+.-]*:/i.test(targetUrl) ? targetUrl : 'https://' + targetUrl;
      const created = await chrome.tabs.create({ url: fullUrl, active: !bg, ...(Number.isInteger(windowId) ? { windowId } : {}) });
      await waitForLoad(created.id);
      tabId = created.id;
      lastUrl = fullUrl;
      groupId = null;
      ownGroup = false;
    }
  }

  // 1b. An MCP agent comes back to its own tab and group (after a quiet period or a restart of its MCP
  //     process) instead of taking whatever tab happens to be active — so it never scatters new groups.
  if (mcp && !explicitTabId && !existingTask && !Number.isInteger(tabId)) {
    const home = agentHomes.get(prof);
    const ht = Number.isInteger(home?.tabId) ? await chrome.tabs.get(home.tabId).catch(() => null) : null;
    const holder = ht ? runForTab(ht.id) : null;
    if (ht && (!holder || holder[0] === key || !isLive(holder[1]))) {
      tabId = ht.id;
      if (holder && holder[0] !== key) replaces = holder[0];
      groupId = ht.groupId !== -1 ? ht.groupId : null;
      ownGroup = groupId != null && ourGroups.has(groupId);
      noGroup = !!home.noGroup && groupId == null;
      if (home.color && ![...runs.entries()].some(([k, o]) => k !== key && k !== replaces && isLive(o) && o.color === home.color)) color = home.color;
      if (ht.url && !isBlankTab(ht)) lastUrl = ht.url;
    }
  }

  // 2. Fallback to active tab if no tabId resolved yet.
  if (!Number.isInteger(tabId)) {
    const act = await activeTabOf(windowId);
    tabId = act?.id;
  }
  if (!Number.isInteger(tabId)) return null;

  // 3. Isolate distinct chats / tasks:
  //    - If starting a NEW task while another task is running in the candidate tab's group, open a fresh tab.
  //    - If another agent is working in the candidate tab right now, open a fresh tab in its OWN tab group.
  //      A quiet run's tab is taken over instead (same tab, same group: nothing new appears).
  if (!existingTask && !replaces) {
    const cand = await chrome.tabs.get(tabId).catch(() => null);
    if (cand) {
      const inOurs = cand.groupId !== -1 && ourGroups.has(cand.groupId);
      const meta = inOurs ? groupTasks.get(cand.groupId) : null;
      const holder = runForTab(cand.id);
      const ownerKey = holder && holder[0] !== key ? holder[0] : meta?.ownerRun && meta.ownerRun !== key ? meta.ownerRun : '';
      const owner = ownerKey ? runs.get(ownerKey) : null;
      const otherTaskRunning = inOurs && taskKey && [...runs.values()].some((o) => o.groupId === cand.groupId && o.taskKey && o.taskKey !== taskKey);
      let isolate = !!(otherTaskRunning && meta?.taskKey && meta.taskKey !== taskKey);
      if (mcp && !explicitTabId && owner) {
        if (isLive(owner)) isolate = true;
        else if (owner.tabId === cand.id) replaces = ownerKey;
      }
      if (isolate) {
        const bg = (await workspacePrefs()).bg;
        const created = await chrome.tabs.create({ active: !bg, windowId: cand.windowId });
        tabId = created.id;
        groupId = null;
        ownGroup = false;
        noGroup = false;
      } else if (cand.groupId !== -1 && cand.groupId !== groupId && !Number.isInteger(prev?.tabId)) {
        groupId = null; // joinGroup works out which group the tab is in
        ownGroup = false;
      }
    }
  }

  const boundTab = await chrome.tabs.get(tabId).catch(() => null);
  if (boundTab?.url && !isBlankTab(boundTab)) lastUrl = boundTab.url;
  // The same agent coming back (a restarted MCP process) keeps all of its tabs, not only the working one.
  const heir = replaces ? runs.get(replaces) : null;
  const inherited = heir && heir.mcp && heir.profile === prof ? runTabs(heir) : [];
  const r = {
    runKey: key,
    tabId,
    tabs: [...new Set([tabId, ...(Array.isArray(prev?.tabs) ? prev.tabs : []), ...inherited])].slice(0, 12),
    groupId,
    ownGroup,
    noGroup,
    state: 'running',
    title: cleanGroupTitle(title) || prev?.title || '',
    lastUsed: Date.now(),
    startedAt: prev?.startedAt || Date.now(),
    step: prev?.step || 0,
    mcp,
    profile: prof,
    agentName: agentName || prev?.agentName || '',
    taskKey,
    taskName,
    color,
    lastUrl,
    plan: prev?.plan || null,
    obstacles: Array.isArray(prev?.obstacles) ? prev.obstacles : [],
  };
  if (replaces) await releaseRun(replaces, key, r.tabs);
  runs.set(key, r);
  await joinGroup(r);
  await paintGroup(r);
  rememberTask(r, lastUrl);
  saveRuns();
  announce(key, r);
  syncOverlay(key, r, 'start').catch(() => {});
  return { tabId: r.tabId, groupId: r.groupId, taskName: r.taskName, lastUrl: r.lastUrl, reopened: !existingTask && !!savedTask?.lastUrl, tookOver: !!replaces };
}

// A quiet run hands its tab over to a new run of the same agent (e.g. after the MCP process restarted):
// no "done" flash, no new group — the same tab simply keeps working.
async function releaseRun(oldKey, byKey, keep) {
  const kept = new Set([].concat(keep ?? []));
  const o = runs.get(oldKey);
  if (!o) return;
  runs.delete(oldKey);
  const p = pausedRuns.get(oldKey);
  if (p) {
    p.paused = false;
    for (const fn of p.waiters.splice(0)) fn();
    pausedRuns.delete(oldKey);
  }
  for (const id of runTabs(o)) if (!kept.has(id)) syncOverlay(oldKey, { ...o, state: 'done' }, 'stop', id, true).catch(() => {});
  announce(oldKey, { ...o, state: 'done' }, { replacedBy: byKey });
}

export async function endRun(key, { silent = false } = {}) {
  await loadRuns();
  // Release any paused waiters so stopped runs never hang.
  const p = pausedRuns.get(key);
  if (p) {
    p.paused = false;
    for (const fn of p.waiters.splice(0)) fn();
    pausedRuns.delete(key);
  }
  const r = runs.get(key);
  if (!r) return;
  runs.delete(key);
  const elapsed = Date.now() - (r.startedAt || Date.now());
  const wasQuiet = r.state === 'idle';
  r.state = 'done';
  // Another run may still be working in the same group.
  const busy = [...runs.values()].some((o) => o.groupId != null && o.groupId === r.groupId);
  if (!busy) {
    await paintGroup(r);
    if (r.groupId != null && r.ownGroup && (await workspacePrefs()).collapseDone && chrome.tabGroups) {
      const gTabs = await chrome.tabs.query({ groupId: r.groupId }).catch(() => []);
      if (!gTabs.some((tb) => tb.active)) chrome.tabGroups.update(r.groupId, { collapsed: true }).catch(() => {});
    }
  }
  rememberHome(r);
  saveRuns();
  announce(key, r);
  runTabs(r).forEach((id, i) => syncOverlay(key, r, 'stop', id, silent || wasQuiet || i > 0).catch(() => {}));
  // MCP runs have no explicit end (they time out), so only a panel task that finished is announced.
  if (elapsed >= 8000 && !r.mcp) notifyIfAway('done', r).catch(() => {});
}

export async function setRunState(key, state) {
  await loadRuns();
  const r = runs.get(key);
  if (!r || r.state === state) return;
  const was = r.state;
  r.state = state;
  await paintGroup(r);
  saveRuns();
  announce(key, r);
  for (const id of runTabs(r)) {
    // Between tasks the page goes back to normal (no border, no notch, no tab mark); the pointer fades out.
    if (state === 'idle') syncOverlay(key, r, 'stop', id, true).catch(() => {});
    else syncOverlay(key, r, was === 'idle' ? 'start' : 'state', id).catch(() => {});
  }
  if (state === 'approval') notifyIfAway('approval', r).catch(() => {});
}

export async function runInfo(key) {
  await loadRuns();
  const r = runs.get(key);
  return r ? { tabId: r.tabId, groupId: r.groupId, state: r.state, obstacles: Array.isArray(r.obstacles) ? r.obstacles : [] } : null;
}

async function updateRunObstacles(ctx, obstacles) {
  if (!ctx?.run) return;
  await loadRuns();
  const r = runs.get(ctx.run);
  if (!r) return;
  const next = Array.isArray(obstacles) ? obstacles : [];
  const prevJson = JSON.stringify(r.obstacles || []);
  const nextJson = JSON.stringify(next);
  let stateChanged = false;
  if (next.length > 0 && r.state === 'running') {
    r.state = 'handoff';
    stateChanged = true;
  } else if (next.length === 0 && r.state === 'handoff') {
    r.state = 'running';
    stateChanged = true;
  }
  if (prevJson === nextJson && !stateChanged) return;
  r.obstacles = next;
  if (stateChanged) await paintGroup(r);
  saveRuns();
  announce(ctx.run, r);
  for (const id of runTabs(r)) syncOverlay(ctx.run, r, 'state', id).catch(() => {});
}

// MCP clients have no explicit start/end: bind on first use; after a quiet period the run goes "idle"
// (same tab, same group, calm look) and wakes up on the next call. A waiting state (handoff, paused,
// approval) is never overwritten by a call — only the user or the agent's own wait ends it.
export async function touchMcpRun(key, { tabId, windowId, task = '', agentName = '', profile = '' } = {}) {
  await loadRuns();
  const r = runs.get(key);
  if (r) {
    r.lastUsed = Date.now();
    r.orphan = false;
    if (agentName && !r.agentName) r.agentName = agentName;
    if (task && taskKeyOf(task) && taskKeyOf(task) !== r.taskKey) {
      await beginRun(key, { tabId: Number.isInteger(tabId) ? tabId : undefined, windowId, mcp: true, task, agentName: agentName || r.agentName, profile: profile || r.profile });
      return;
    }
    if (r.state === 'idle' || r.state === 'done') await setRunState(key, 'running');
    else saveRuns();
    return;
  }
  await beginRun(key, { tabId: Number.isInteger(tabId) ? tabId : undefined, windowId, mcp: true, task, agentName, profile });
}

// The MCP process behind a run exited (the broker told us): the run goes quiet right away, so the agent's
// next process takes the same tab and group back instead of opening a new one.
export async function markRunOrphaned(key) {
  await loadRuns();
  const r = runs.get(key);
  if (!r) return false;
  r.orphan = true;
  const p = pausedRuns.get(key);
  if (p) {
    p.paused = false;
    for (const fn of p.waiters.splice(0)) fn();
    pausedRuns.delete(key);
  }
  if (r.state !== 'idle') await setRunState(key, 'idle');
  else saveRuns();
  return true;
}

export async function sweepRuns(now = Date.now()) {
  await loadRuns();
  for (const [key, r] of [...runs]) {
    const quiet = now - (r.lastUsed || 0);
    if (!r.mcp) {
      if (quiet > RUN_END_MS) await endRun(key);
      continue;
    }
    if (quiet > RUN_END_MS || (r.orphan && quiet > 600000)) await endRun(key, { silent: true });
    else if (r.state === 'running' && quiet > RUN_IDLE_MS) await setRunState(key, 'idle');
  }
}

// Test hook: pretend a run has been quiet for `ms`, then sweep.
export async function debugAgeRun(key, ms) {
  await loadRuns();
  const r = runs.get(key);
  if (!r) return 'none';
  r.lastUsed = (r.lastUsed || Date.now()) - Math.max(0, Number(ms) || 0);
  await sweepRuns();
  return runs.get(key)?.state || 'ended';
}

setInterval(() => sweepRuns().catch(() => {}), 30000);

chrome.tabs.onReplaced.addListener((added, removed) => {
  for (const r of runs.values()) if (r.tabId === removed) r.tabId = added;
  tabRefs.delete(removed);
  saveRuns();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabRefs.delete(tabId);
  lastShot.delete(tabId);
  lastPointer.delete(tabId);
  watchMarks.delete(tabId);
  movedTabs.delete(tabId);
  await loadRuns();
  for (const [key, r] of runs) {
    if (Array.isArray(r.tabs) && r.tabs.includes(tabId)) r.tabs = r.tabs.filter((x) => x !== tabId);
    if (r.tabId !== tabId) continue;
    // Keep working in another of the run's tabs, or another tab of its group.
    let next = runTabs(r).find((x) => x !== tabId);
    if (!Number.isInteger(next) && r.groupId != null) {
      const rest = await chrome.tabs.query({ groupId: r.groupId }).catch(() => []);
      if (rest.length) next = rest[rest.length - 1].id;
    }
    if (Number.isInteger(next)) {
      r.tabId = next;
      addRunTab(r, next);
      rememberHome(r);
      announce(key, r);
      if (isLive(r)) syncOverlay(key, r, 'start').catch(() => {});
    }
  }
  for (const h of agentHomes.values()) if (h.tabId === tabId) h.tabId = null;
  saveRuns();
});

// Moving a tab to another window drops it from its group for a moment: that is not the user ungrouping it.
chrome.tabs.onAttached.addListener((tabId) => movedTabs.set(tabId, Date.now()));
chrome.tabs.onDetached.addListener((tabId) => movedTabs.set(tabId, Date.now()));

// The user moved the working tab out of its group, or into another one: follow them, never pull it back.
async function onTabGroupChanged(tabId, groupId) {
  if (groupingTabs.has(tabId)) return;
  await loadRuns();
  const own = [...runs.entries()].filter(([, r]) => r.tabId === tabId);
  if (!own.length) return;
  if (groupId === -1) {
    await sleep(500);
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (!now || now.groupId !== -1 || groupingTabs.has(tabId)) return;
    const moved = Date.now() - (movedTabs.get(tabId) || 0) < 3000;
    for (const [key, r] of own) {
      if (r.groupId == null) continue;
      if (moved) {
        joinGroup(r, tabId).then(() => saveRuns()).catch(() => {});
        continue;
      }
      r.noGroup = true;
      r.groupId = null;
      r.ownGroup = false;
      r.painted = '';
      rememberHome(r);
      announce(key, r);
    }
    saveRuns();
    return;
  }
  for (const [key, r] of own) {
    if (r.groupId === groupId) continue;
    r.groupId = groupId;
    r.ownGroup = ourGroups.has(groupId);
    r.noGroup = false;
    r.painted = '';
    rememberTask(r);
    if (r.ownGroup) await paintGroup(r);
    announce(key, r);
  }
  saveRuns();
}

if (chrome.tabGroups?.onUpdated) {
  // A title Omni did not paint means the user renamed the group: leave it alone from now on.
  chrome.tabGroups.onUpdated.addListener((g) => {
    if (!ourGroups.has(g.id) || userTitled.has(g.id)) return;
    const recent = groupPaint.get(g.id);
    if (!recent?.length || !g.title || recent.includes(g.title)) return;
    userTitled.add(g.id);
    saveRuns();
  });
}
if (chrome.tabGroups?.onRemoved) {
  chrome.tabGroups.onRemoved.addListener((g) => {
    userTitled.delete(g.id);
    groupPaint.delete(g.id);
    for (const r of runs.values()) {
      if (r.groupId === g.id) {
        r.groupId = null;
        r.ownGroup = false;
        r.painted = '';
      }
    }
    for (const h of agentHomes.values()) if (h.groupId === g.id) h.groupId = null;
    saveRuns();
  });
}

// Automatically re-show the persistent Claude-style HUD & glow and track lastUrl after navigation on a working tab.
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status === 'loading' && info.url) {
    tabRefs.delete(tabId);
  }
  if (info.groupId !== undefined) onTabGroupChanged(tabId, info.groupId).catch(() => {});
  if (info.url || info.status === 'complete' || info.title || info.favIconUrl) {
    await loadRuns();
    let dirty = false;
    let mine = false;
    const u = info.url || tab?.url || '';
    for (const [key, r] of runs) {
      if (!runTabs(r).includes(tabId)) continue;
      mine = true;
      if (r.tabId === tabId && info.url && u && !isBlankTab({ url: u }) && r.lastUrl !== u) {
        rememberTask(r, u);
        dirty = true;
      }
      if (info.status === 'complete' && isLive(r)) syncOverlay(key, r, 'start', tabId).catch(() => {});
    }
    if (dirty) saveRuns();
    if (mine) broadcastRunsSoon();
  }
});

let runsTimer = 0;
function broadcastRunsSoon() {
  if (runsTimer) return;
  runsTimer = setTimeout(() => {
    runsTimer = 0;
    broadcastRuns();
  }, 250);
}

async function resolveTab(input, ctx) {
  if (Number.isInteger(input.tabId)) {
    try {
      return await chrome.tabs.get(input.tabId);
    } catch {
      throw new Error(`Tab ${input.tabId} not found. Use tabs_list.`);
    }
  }
  if (ctx?.run && (await workspacePrefs()).bg) {
    await loadRuns();
    const r = runs.get(ctx.run);
    if (r) {
      r.lastUsed = Date.now();
      try {
        return await chrome.tabs.get(r.tabId);
      } catch {
        // User closed the working tab mid-run: seamlessly recover from same task group or reopen lastUrl!
        if (r.groupId != null) {
          const rest = await chrome.tabs.query({ groupId: r.groupId }).catch(() => []);
          if (rest.length) {
            r.tabId = rest[rest.length - 1].id;
            addRunTab(r, r.tabId);
            rememberTask(r, rest[rest.length - 1].url);
            saveRuns();
            announce(ctx.run, r);
            syncOverlay(ctx.run, r, 'start').catch(() => {});
            return rest[rest.length - 1];
          }
        }
        const reopenUrl = r.lastUrl || (r.taskKey && tasks.get(r.taskKey)?.lastUrl) || '';
        if (reopenUrl && /^https?:/i.test(reopenUrl)) {
          const bg = (await workspacePrefs()).bg;
          const reopened = await chrome.tabs.create({ url: reopenUrl, active: !bg, ...(Number.isInteger(ctx?.windowId) ? { windowId: ctx.windowId } : {}) });
          await waitForLoad(reopened.id);
          r.tabId = reopened.id;
          addRunTab(r, reopened.id);
          r.groupId = null;
          r.ownGroup = false;
          await joinGroup(r, reopened.id);
          await paintGroup(r);
          rememberTask(r, reopenUrl);
          saveRuns();
          announce(ctx.run, r);
          syncOverlay(ctx.run, r, 'start').catch(() => {});
          return await chrome.tabs.get(reopened.id);
        }
        throw new Error(`Your working tab (${r.tabId}) was closed. Open a new one with tabs_create, or pick one with tabs_list + tabs_switch.`);
      }
    }
  }
  const tab = await activeTabOf(ctx?.windowId);
  if (!tab) throw new Error('No active tab found.');
  return tab;
}

function assertScriptable(tab) {
  if (!tab.url || RESTRICTED.test(tab.url)) {
    throw new Error(`This page cannot be controlled by extensions (${tab.url || 'blank'}). Navigate to a normal web page first.`);
  }
}

// Unified ref registry across frames per tab:
// tabId -> { next: number, byRef: Map<string, { frameId, localRef, frameUrl, tag, role, name }>, byLocal: Map<string, string> }
const tabRefs = new Map();

function getTabRefState(tabId) {
  let st = tabRefs.get(tabId);
  if (!st) {
    st = { next: 1, byRef: new Map(), byLocal: new Map() };
    tabRefs.set(tabId, st);
  }
  return st;
}

function allocUnifiedRef(tabId, frameId, localRef, meta = {}) {
  const st = getTabRefState(tabId);
  const lk = `${frameId}:${localRef}`;
  let uRef = st.byLocal.get(lk);
  if (!uRef) {
    uRef = 'e' + st.next++;
    st.byLocal.set(lk, uRef);
  }
  st.byRef.set(uRef, {
    frameId,
    localRef,
    frameUrl: meta.frameUrl || '',
    tag: meta.tag || '',
    role: meta.role || '',
    name: meta.name || '',
  });
  return uRef;
}

function resolveRefEntry(tabId, ref) {
  const entry = tabRefs.get(tabId)?.byRef.get(ref);
  if (entry) return entry;
  return { frameId: 0, localRef: ref, frameUrl: '', missing: true };
}

function dialogMessage(d) {
  return `JavaScript ${d.type} dialog is open: "${d.message}". Call dialog({action:"accept"}) or dialog({action:"dismiss"}) first.`;
}

function assertNoDialog(tabId) {
  const d = sessions.get(tabId)?.dialog;
  if (d) throw new Error(dialogMessage(d));
}

function raceWithDialog(tabId, promise, { timeoutMs = 0, throwOnDialog = true } = {}) {
  const s = sessions.get(tabId);
  if (s?.dialog) {
    return throwOnDialog ? Promise.reject(new Error(dialogMessage(s.dialog))) : Promise.resolve({ dialogOpened: s.dialog });
  }
  let waiter = null;
  let timer = null;
  const cleanup = () => {
    if (waiter && s?.dialogWaiters) s.dialogWaiters.delete(waiter);
    if (timer) clearTimeout(timer);
  };
  const races = [promise];
  if (s?.dialogWaiters) {
    races.push(
      new Promise((resolve, reject) => {
        waiter = (dlg) => {
          if (throwOnDialog) reject(new Error(dialogMessage(dlg)));
          else resolve({ dialogOpened: dlg });
        };
        s.dialogWaiters.add(waiter);
      }),
    );
  }
  if (timeoutMs > 0) {
    races.push(
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Operation timed out (a JavaScript dialog or frozen frame may be blocking the page).')), timeoutMs);
      }),
    );
  }
  return Promise.race(races).finally(cleanup);
}

async function inPage(tabId, func, args = [], world = 'ISOLATED', frameId = 0) {
  assertNoDialog(tabId);
  const target = frameId === 'all' ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
  const res = await raceWithDialog(tabId, chrome.scripting.executeScript({ target, func, args, world }), { timeoutMs: 15000 });
  if (frameId === 'all') {
    return (res || [])
      .filter((r) => r && !r.error && r.result != null)
      .map((r) => ({ frameId: r.frameId, frameUrl: r.result?.url || '', result: r.result }));
  }
  const first = res && res[0];
  if (first && first.error) throw new Error(first.error.message || String(first.error));
  return first?.result;
}

function waitForLoad(tabId, timeout = 15000) {
  const s = sessions.get(tabId);
  if (s?.dialog) return Promise.resolve({ dialogOpened: s.dialog });
  return new Promise((resolve) => {
    let done = false;
    let waiter = null;
    const finish = (extra) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      if (waiter && s?.dialogWaiters) s.dialogWaiters.delete(waiter);
      clearTimeout(timer);
      resolve(extra);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    if (s?.dialogWaiters) {
      waiter = (dlg) => finish({ dialogOpened: dlg });
      s.dialogWaiters.add(waiter);
    }
    const timer = setTimeout(() => finish(), timeout);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (t.status === 'complete') setTimeout(() => finish(), 50);
      })
      .catch(() => finish());
  });
}

// ---------------------------------------------------------------- debugger

const sessions = new Map(); // tabId -> { console: [], network: [], reqById: Map, dialog: null, dialogWaiters: Set, navigatedWithinDocUrl: null, lastUsed }
const lastShot = new Map(); // tabId -> { imgW, imgH, cssW, cssH }

chrome.debugger.onDetach.addListener((src) => {
  const s = sessions.get(src.tabId);
  if (s?.dialogWaiters) s.dialogWaiters.clear();
  sessions.delete(src.tabId);
});
chrome.debugger.onEvent.addListener((src, method, params) => {
  const s = sessions.get(src.tabId);
  if (!s) return;
  let entry = null;
  if (method === 'Runtime.consoleAPICalled') {
    entry = {
      level: params.type,
      text: (params.args || []).map((a) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description || a.type)).join(' '),
    };
  } else if (method === 'Runtime.exceptionThrown') {
    const d = params.exceptionDetails || {};
    entry = { level: 'error', text: (d.exception && d.exception.description) || d.text || 'Uncaught exception' };
  } else if (method === 'Log.entryAdded') {
    entry = { level: params.entry.level, text: `${params.entry.text}${params.entry.url ? ' (' + params.entry.url + ')' : ''}` };
  } else if (method === 'Network.requestWillBeSent') {
    const req = {
      id: params.requestId,
      method: params.request?.method || 'GET',
      url: params.request?.url || '',
      type: params.type || '',
      status: null,
      error: null,
      time: Date.now(),
    };
    s.network.push(req);
    s.reqById.set(params.requestId, req);
    if (s.network.length > 250) {
      const old = s.network.shift();
      if (old) s.reqById.delete(old.id);
    }
  } else if (method === 'Network.responseReceived') {
    const req = s.reqById.get(params.requestId);
    if (req) {
      req.status = params.response?.status ?? null;
      req.statusText = params.response?.statusText || '';
      req.mimeType = params.response?.mimeType || '';
    }
  } else if (method === 'Network.loadingFailed') {
    const req = s.reqById.get(params.requestId);
    if (req) req.error = params.errorText || 'failed';
  } else if (method === 'Page.javascriptDialogOpening') {
    s.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt || '', url: params.url || '' };
    if (s.dialogWaiters?.size) {
      for (const fn of [...s.dialogWaiters]) {
        try {
          fn(s.dialog);
        } catch {}
      }
      s.dialogWaiters.clear();
    }
  } else if (method === 'Page.javascriptDialogClosed') {
    s.dialog = null;
  } else if (method === 'Page.navigatedWithinDocument') {
    s.navigatedWithinDocUrl = params.url || null;
  }
  if (entry) {
    entry.time = Date.now();
    s.console.push(entry);
    if (s.console.length > 300) s.console.splice(0, s.console.length - 300);
  }
});

async function attach(tabId) {
  const s = sessions.get(tabId);
  if (s) {
    s.lastUsed = Date.now();
    return;
  }
  await chrome.debugger.attach({ tabId }, '1.3');
  sessions.set(tabId, { console: [], network: [], reqById: new Map(), dialog: null, dialogWaiters: new Set(), navigatedWithinDocUrl: null, lastUsed: Date.now() });
  await cdp(tabId, 'Runtime.enable').catch(() => {});
  await cdp(tabId, 'Log.enable').catch(() => {});
  await cdp(tabId, 'Page.enable').catch(() => {});
  await cdp(tabId, 'Network.enable').catch(() => {});
  // The working tab is often in the background: make the page behave as if focused (menus that close on blur,
  // focus-dependent widgets) and keep Chrome from freezing it while the agent works.
  await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await cdp(tabId, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
}

// Send a CDP command; automatically re-attaches once if Chrome silently detached the debugger.
async function cdp(tabId, method, params = {}) {
  if (method !== 'Page.handleJavaScriptDialog' && sessions.get(tabId)?.dialog) {
    throw new Error(dialogMessage(sessions.get(tabId).dialog));
  }
  const send = () => chrome.debugger.sendCommand({ tabId }, method, params);
  const run = async () => {
    try {
      return await send();
    } catch (e) {
      const msg = String(e?.message || e);
      if (/not attached|detached|Session with given id/i.test(msg)) {
        sessions.delete(tabId);
        await attach(tabId);
        return await send();
      }
      throw e;
    }
  };
  if (method === 'Page.handleJavaScriptDialog' || method.endsWith('.enable')) return run();
  return raceWithDialog(tabId, run());
}

// Detach idle sessions so the "debugging" bar disappears when the agent is idle. While a run is still bound
// to the tab, keep it attached: the bar appearing/disappearing shifts the whole page by ~50px each time.
setInterval(() => {
  const now = Date.now();
  for (const [tabId, s] of sessions) {
    const bound = [...runs.values()].some((r) => r.tabId === tabId && r.state !== 'done');
    if (now - s.lastUsed > (bound ? 900000 : 120000)) {
      chrome.debugger.detach({ tabId }).catch(() => {});
      sessions.delete(tabId);
    }
  }
}, 20000);

const MOD = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, win: 4, shift: 8 };
function parseModifiers(str) {
  if (!str) return 0;
  return String(str)
    .toLowerCase()
    .split('+')
    .reduce((m, k) => m | (MOD[k.trim()] || 0), 0);
}

async function mouse(tabId, type, x, y, extra = {}) {
  await cdp(tabId, 'Input.dispatchMouseEvent', { type, x, y, ...extra });
}

// ---------------------------------------------------------------- human pace
// Optional natural pacing: the pointer travels along a curved path, clicks have a short
// press/hold, and text is typed character by character, so the user can follow along.

const rand = (a, b) => a + Math.random() * (b - a);
const lastPointer = new Map(); // tabId -> {x, y}

let pacePref = { at: 0, on: true };
async function humanPace() {
  if (Date.now() - pacePref.at > 4000) {
    const { settings } = await chrome.storage.local.get('settings').catch(() => ({}));
    pacePref = { at: Date.now(), on: settings?.humanPace !== false };
  }
  return pacePref.on;
}

// Moves the real (debugger) mouse and the visible pointer together. The page animates the pointer along a
// curve and says where it started and how long the trip takes; the mouse events follow the same curve on the
// same schedule, so the page gets its hover and click events exactly where the user sees the pointer.
// vis: { rect, action, shape, held (button down, for drag), visualOnly (no mouse events) }, or false (no pointer).
async function moveTo(tabId, x, y, modifiers = 0, vis = null) {
  const human = await humanPace();
  const held = !!vis?.held;
  const bend = rand(-0.2, 0.2);
  const g = vis === false
    ? null
    : await overlayCmd(tabId, { op: 'glide', x, y, rect: vis?.rect, action: vis?.action, shape: vis?.shape || '', human, bend, ...(held ? { minDur: 260 } : {}) });
  const from = g ? { x: g.fx, y: g.fy } : lastPointer.get(tabId) || { x: x + rand(-160, 160), y: y + rand(-120, 120) };
  let dur = g ? g.dur : human ? Math.round(Math.max(200, Math.min(720, 130 + Math.hypot(x - from.x, y - from.y) * 0.75))) : 0;
  if (held) dur = Math.max(dur, 260);
  if (vis?.visualOnly) {
    if (g) {
      lastPointer.set(tabId, { x, y });
      if (dur > 0) await sleep(Math.min(dur, 720));
    }
    return g;
  }
  const btn = held ? { button: 'left', buttons: 1 } : {};
  if (!human && !held) {
    await mouse(tabId, 'mouseMoved', x, y, { modifiers });
    lastPointer.set(tabId, { x, y });
    if (dur > 0) await sleep(Math.min(160, dur));
    return g;
  }
  // Quadratic Bezier with a perpendicular bend, eased in/out (the overlay uses the same formula).
  const dx = x - from.x;
  const dy = y - from.y;
  const mx = (from.x + x) / 2 - bend * dy;
  const my = (from.y + y) / 2 + bend * dx;
  const steps = Math.max(held ? 10 : 6, Math.min(30, Math.round(dur / 22)));
  const t0 = Date.now();
  for (let i = 1; i <= steps; i++) {
    const wait = t0 + (dur * i) / steps - Date.now();
    if (wait > 0) await sleep(wait);
    const p = i / steps;
    const e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
    const px = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * mx + e * e * x;
    const py = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * my + e * e * y;
    await mouse(tabId, 'mouseMoved', Math.round(px), Math.round(py), { modifiers, ...btn });
  }
  lastPointer.set(tabId, { x, y });
  return g;
}

async function trustedClick(tabId, x, y, { button = 'left', clickCount = 1, modifiers = 0, moved = false, vis = null } = {}) {
  await attach(tabId);
  if (!moved) await moveTo(tabId, x, y, modifiers, vis);
  const human = await humanPace();
  if (human) await sleep(rand(60, 140));
  for (let i = 1; i <= clickCount; i++) {
    pressVisual(tabId, x, y);
    await mouse(tabId, 'mousePressed', x, y, { button, clickCount: i, modifiers });
    if (human) await sleep(rand(45, 110));
    await mouse(tabId, 'mouseReleased', x, y, { button, clickCount: i, modifiers });
    if (human && i < clickCount) await sleep(rand(70, 120));
  }
}

// Type text; at human pace one character at a time with natural rhythm (long texts are chunked).
async function typeText(tabId, text) {
  if (!(await humanPace()) || text.length > 600) {
    await cdp(tabId, 'Input.insertText', { text });
    return;
  }
  const chars = [...text];
  const chunk = chars.length > 200 ? 3 : 1;
  for (let i = 0; i < chars.length; i += chunk) {
    const piece = chars.slice(i, i + chunk).join('');
    if (piece === '\n') await pressCombo(tabId, 'shift+enter');
    else await cdp(tabId, 'Input.insertText', { text: piece });
    let d = rand(28, 85);
    if (/[\s.,!?;:]/.test(piece)) d += rand(20, 90);
    await sleep(d);
  }
}

const KEYS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};
for (let i = 1; i <= 12; i++) KEYS['f' + i] = { key: 'F' + i, code: 'F' + i, vk: 111 + i };
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };

function keyDef(name) {
  const k = KEYS[name.toLowerCase()];
  if (k) return k;
  if (name.length === 1) {
    const up = name.toUpperCase();
    const isLetter = /[a-z]/i.test(name);
    const isDigit = /[0-9]/.test(name);
    return {
      key: name,
      code: isLetter ? 'Key' + up : isDigit ? 'Digit' + name : '',
      vk: isLetter || isDigit ? up.charCodeAt(0) : 0,
      text: name,
    };
  }
  throw new Error(`Unknown key "${name}".`);
}

async function pressCombo(tabId, combo) {
  const parts = combo.split('+').filter(Boolean);
  const keyName = parts.pop();
  const modifiers = parseModifiers(parts.join('+'));
  const def = keyDef(keyName);
  const withCmd = modifiers & (2 | 4);
  const base = {
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.vk,
    nativeVirtualKeyCode: def.vk,
    modifiers,
  };
  const down = { ...base, type: def.text && !withCmd ? 'keyDown' : 'rawKeyDown' };
  if (def.text && !withCmd) {
    down.text = def.text;
    down.unmodifiedText = def.text;
  }
  if (withCmd && EDIT_COMMANDS[def.key.toLowerCase()]) down.commands = [EDIT_COMMANDS[def.key.toLowerCase()]];
  await cdp(tabId, 'Input.dispatchKeyEvent', down);
  await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

// ---------------------------------------------------------------- in-page functions
// These are serialised into the page (isolated world) and must be self-contained.

function pageReadTree(opts) {
  const S = (window.__omni = window.__omni || { next: 1, byId: new Map(), byEl: new WeakMap() });
  const refMeta = [];
  const refFor = (el, role = '', name = '') => {
    let id = S.byEl.get(el);
    if (!id) {
      id = 'e' + S.next++;
      S.byEl.set(el, id);
    }
    S.byId.set(id, new WeakRef(el));
    refMeta.push({ localRef: id, tag: el.tagName.toLowerCase(), role, name });
    return `__OMNI_REF_${id}__`;
  };
  const maxChars = opts.maxChars || 30000;
  const mode = opts.mode || 'all';
  const query = (opts.query || '').toLowerCase().trim();
  const qWords = query.split(/\s+/).filter(Boolean);
  const out = [];
  let size = 0;
  let truncated = false;
  const visitedNodes = new WeakSet();
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
    'switch', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton', 'treeitem', 'listbox',
  ]);
  const STRUCT_ROLES = new Set([
    'heading', 'img', 'navigation', 'main', 'banner', 'contentinfo', 'form', 'dialog', 'alertdialog', 'table',
    'row', 'cell', 'columnheader', 'list', 'listitem', 'region', 'alert', 'status', 'iframe', 'search', 'article',
  ]);
  const clean = (s, n = 100) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };
  const rootOf = (el) => {
    try {
      return el.getRootNode ? el.getRootNode() : document;
    } catch {
      return document;
    }
  };
  const deepQueryAll = (root, selector) => {
    const res = [];
    const seenRoots = new Set();
    const visit = (r) => {
      if (!r || seenRoots.has(r)) return;
      seenRoots.add(r);
      if (r.querySelectorAll) {
        try {
          for (const el of r.querySelectorAll(selector)) res.push(el);
        } catch {}
        for (const el of r.querySelectorAll('*')) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      }
    };
    visit(root);
    return res;
  };
  const deepElementFromPoint = (x, y) => {
    let el = document.elementFromPoint(x, y);
    let guard = 0;
    while (el && el.shadowRoot && guard++ < 20) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const deepContains = (ancestor, node) => {
    if (!ancestor || !node) return false;
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 100) {
      if (cur === ancestor) return true;
      if (cur.assignedSlot) cur = cur.assignedSlot;
      else cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
    }
    return false;
  };
  const isFileInput = (el) => el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'file';
  function implicitRole(el) {
    const t = el.tagName;
    switch (t) {
      case 'A': return el.hasAttribute('href') ? 'link' : '';
      case 'BUTTON': case 'SUMMARY': return 'button';
      case 'SELECT': return el.multiple ? 'listbox' : 'combobox';
      case 'TEXTAREA': return 'textbox';
      case 'IMG': return 'img';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      case 'HEADER': return 'banner';
      case 'FOOTER': return 'contentinfo';
      case 'FORM': return 'form';
      case 'TABLE': return 'table';
      case 'TR': return 'row';
      case 'TD': return 'cell';
      case 'TH': return 'columnheader';
      case 'UL': case 'OL': return 'list';
      case 'LI': return 'listitem';
      case 'DIALOG': return 'dialog';
      case 'ARTICLE': return 'article';
      case 'IFRAME': return 'iframe';
      case 'OPTION': return 'option';
      case 'INPUT': {
        const ty = (el.type || 'text').toLowerCase();
        if (ty === 'hidden') return '';
        if (ty === 'checkbox') return 'checkbox';
        if (ty === 'radio') return 'radio';
        if (ty === 'range') return 'slider';
        if (ty === 'number') return 'spinbutton';
        if (ty === 'search') return 'searchbox';
        if (['submit', 'button', 'reset', 'image'].includes(ty)) return 'button';
        return 'textbox';
      }
    }
    if (el.isContentEditable && el.getAttribute('contenteditable') !== null) return 'textbox';
    return '';
  }
  function accName(el, role) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const root = rootOf(el);
    const byId = (id) => (root && root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => byId(id)?.innerText || '').join(' ');
      if (t.trim()) return clean(t);
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      if (el.id) {
        const sel = `label[for="${CSS.escape(el.id)}"]`;
        const l = (root && root.querySelector ? root.querySelector(sel) : null) || document.querySelector(sel);
        if (l && l.innerText.trim()) return clean(l.innerText);
      }
      const pl = el.closest('label');
      if (pl && pl.innerText.trim()) return clean(pl.innerText);
      if (el.placeholder) return clean(el.placeholder);
      if (['submit', 'button', 'reset'].includes(el.type) && el.value) return clean(el.value);
      if (el.title) return clean(el.title);
      return el.name ? clean(el.name) : '';
    }
    if (el.tagName === 'IMG') return clean(el.alt || el.title || '');
    if (el.title) return clean(el.title);
    if (role && (INTERACTIVE_ROLES.has(role) || role === 'heading' || role === 'option')) {
      return clean(el.innerText || el.textContent || '');
    }
    return '';
  }
  function visible(el) {
    if (isFileInput(el)) return true;
    const cs = getComputedStyle(el);
    if (cs.display === 'contents') return true;
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0 && cs.overflow !== 'visible') return false;
    return true;
  }
  function scrollHint(el) {
    if (el === document.body || el === document.documentElement) return '';
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (r.width < 100 || r.height < 80) return '';
    const yOk = ['auto', 'scroll', 'overlay'].includes(cs.overflowY) && el.scrollHeight > el.clientHeight + 20;
    const xOk = ['auto', 'scroll', 'overlay'].includes(cs.overflowX) && el.scrollWidth > el.clientWidth + 20;
    if (!yOk && !xOk) return '';
    const parts = ['scrollable'];
    if (yOk) parts.push(`y=${Math.round(el.scrollTop)}/${el.scrollHeight}`);
    if (xOk) parts.push(`x=${Math.round(el.scrollLeft)}/${el.scrollWidth}`);
    return parts.join(' ');
  }
  function isInteractive(el, role) {
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick') || el.hasAttribute('jsaction')) return true;
    if (el.tabIndex >= 0 && el !== document.body && el.tagName !== 'HTML' && !['IFRAME'].includes(el.tagName)) return true;
    return false;
  }
  function push(line) {
    if (truncated) return;
    if (size + line.length + 1 > maxChars) {
      truncated = true;
      return;
    }
    out.push(line);
    size += line.length + 1;
  }
  function matches(line) {
    if (!query) return true;
    const l = line.toLowerCase();
    if (l.includes(query)) return true;
    return qWords.length > 1 && qWords.every((w) => l.includes(w));
  }
  let found = 0;
  function emit(depth, line) {
    if (mode === 'find') {
      if (found < 25 && matches(line)) {
        found++;
        push(line.trim());
      }
      return;
    }
    push('  '.repeat(Math.min(depth, 20)) + line);
  }
  function describe(el, role, name, extraScroll = '') {
    let line = `- ${role || el.tagName.toLowerCase()}`;
    if (name) line += ` "${name.replace(/"/g, "'")}"`;
    const extras = [];
    if (role === 'heading') extras.push('level=' + (el.tagName[1] || el.getAttribute('aria-level') || ''));
    if (role === 'link') {
      const h = el.getAttribute('href') || '';
      if (h && !h.startsWith('javascript:')) extras.push('href=' + clean(h, 80));
    }
    if (['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'].includes(role)) {
      if (el.type === 'password') extras.push('type=password');
      else if (el.tagName === 'SELECT') {
        const o = el.selectedOptions && el.selectedOptions[0];
        if (o) extras.push(`value="${clean(o.text, 60)}"`);
      } else if (typeof el.value === 'string' && el.value) extras.push(`value="${clean(el.value, 80)}"`);
      else if (el.isContentEditable && el.innerText.trim()) extras.push(`value="${clean(el.innerText, 80)}"`);
      if (el.type && el.tagName === 'INPUT' && !['text', 'password'].includes(el.type)) extras.push('type=' + el.type);
    }
    if (isFileInput(el)) {
      if (el.accept) extras.push('accept=' + clean(el.accept, 40));
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (cs.display === 'none' || cs.visibility === 'hidden' || r.width === 0 || r.height === 0) extras.push('hidden');
    }
    if (role === 'checkbox' || role === 'radio' || role === 'switch') {
      extras.push(el.checked || el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') extras.push('disabled');
    if (el.getAttribute('aria-expanded')) extras.push('expanded=' + el.getAttribute('aria-expanded'));
    if (role === 'iframe') {
      const rawSrc = el.getAttribute('src') || '';
      let resolved = el.src || rawSrc;
      try {
        if (el.contentWindow) resolved = el.contentWindow.location.href || resolved;
      } catch {}
      if (resolved) extras.push('src=' + clean(resolved, 120));
    }
    if (extraScroll) extras.push(extraScroll);
    if (extras.length) line += ' ' + extras.join(' ');
    return line;
  }
  function visitNode(child, depth, quiet) {
    if (truncated || !child) return;
    if (child.nodeType === 3) {
      if (mode === 'all') {
        const t = clean(child.textContent, 200);
        if (t && !quiet) emit(depth, `- text "${t.replace(/"/g, "'")}"`);
      }
      return;
    }
    if (child.nodeType !== 1) return;
    const el = child;
    if (visitedNodes.has(el)) return;
    visitedNodes.add(el);
    if (SKIP.has(el.tagName)) return;
    if (el.tagName === 'OMNI-AGENT-OVERLAY') return;
    if (el.tagName === 'svg' || el.tagName === 'SVG') {
      const n = el.getAttribute('aria-label');
      if (n && mode !== 'interactive') emit(depth, `- img "${clean(n)}"`);
      return;
    }
    if (el.tagName === 'SLOT') {
      const assigned = typeof el.assignedNodes === 'function' ? el.assignedNodes({ flatten: true }) : [];
      if (assigned.length) {
        for (const n of assigned) visitNode(n, depth, quiet);
      } else {
        walk(el, depth, quiet);
      }
      return;
    }
    if (!visible(el)) {
      // Even inside a hidden wrapper, expose any hidden <input type="file"> so upload_file can target it.
      for (const fi of deepQueryAll(el, 'input[type="file"]')) {
        if (visitedNodes.has(fi)) continue;
        visitedNodes.add(fi);
        const fRole = implicitRole(fi) || 'textbox';
        const fName = accName(fi, fRole);
        emit(depth, `${describe(fi, fRole, fName)} [ref=${refFor(fi, fRole, fName)}]`);
      }
      return;
    }
    const role = (el.getAttribute('role') || '').split(' ')[0] || implicitRole(el);
    const interactive = isInteractive(el, role);
    const name = accName(el, role);
    const sc = mode !== 'find' ? scrollHint(el) : '';
    let shown = false;
    if (interactive) {
      emit(depth, `${describe(el, role || 'generic', name, sc)} [ref=${refFor(el, role || 'generic', name)}]`);
      shown = true;
    } else if ((mode !== 'interactive' && STRUCT_ROLES.has(role) && (name || !['img', 'cell', 'row', 'listitem'].includes(role))) || sc) {
      const rLabel = role || (sc ? 'region' : 'generic');
      emit(depth, `${describe(el, rLabel, name, sc)} [ref=${refFor(el, rLabel, name)}]`);
      shown = true;
    }
    const namedLeaf = shown && name && (interactive || role === 'heading');
    if (namedLeaf && el.children.length === 0 && !el.shadowRoot) return;
    const q = quiet || namedLeaf;
    const nextDepth = depth + (shown ? 1 : 0);
    if (el.shadowRoot) {
      // Walk shadowRoot (which projects light-DOM children via <slot>.assignedNodes) and skip raw light children.
      walk(el.shadowRoot, nextDepth, q);
      return;
    }
    walk(el, nextDepth, q);
  }
  function walk(node, depth, quiet) {
    if (truncated || !node) return;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (truncated) return;
      visitNode(child, depth, quiet);
    }
  }
  // Priority scan: detect visible blocking modals, popups, and cookie banners FIRST (piercing Shadow DOM + non-semantic overlays).
  const modalEls = [];
  if (mode !== 'find') {
    const seen = new Set();
    const candidates = deepQueryAll(
      document,
      'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [id*="modal" i], [class*="modal" i], [id*="popup" i], [class*="popup" i], [id*="overlay" i], [class*="overlay" i], [id*="onetrust" i], [class*="cmp" i]',
    );
    // Also check non-semantic fixed/sticky high-zIndex backdrops or center-covering overlays.
    for (const el of deepQueryAll(document, '*')) {
      if (el.tagName === 'OMNI-AGENT-OVERLAY') continue;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
      const z = Number(cs.zIndex);
      if (!Number.isFinite(z) || z < 100) continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      const vpArea = Math.max(1, innerWidth * innerHeight);
      if (area >= vpArea * 0.35 || (r.left <= innerWidth / 2 && r.right >= innerWidth / 2 && r.top <= innerHeight / 2 && r.bottom >= innerHeight / 2)) {
        candidates.push(el);
      }
    }
    const centerEl = deepElementFromPoint(Math.round(innerWidth / 2), Math.round(innerHeight / 2));
    if (centerEl) {
      let cur = centerEl;
      let g = 0;
      while (cur && g++ < 30) {
        if (cur.nodeType === 1 && cur.tagName !== 'HTML' && cur.tagName !== 'BODY' && cur.tagName !== 'OMNI-AGENT-OVERLAY') {
          const cs = getComputedStyle(cur);
          if (cs.position === 'fixed' && (Number(cs.zIndex) >= 50 || cs.zIndex === 'auto')) candidates.push(cur);
        }
        cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
      }
    }
    for (const el of candidates) {
      if (!el || el.tagName === 'OMNI-AGENT-OVERLAY' || seen.has(el) || !visible(el)) continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const isModalAttr = el.tagName === 'DIALOG' || el.getAttribute('aria-modal') === 'true' || /^(dialog|alertdialog)$/i.test(el.getAttribute('role') || '');
      const isFloating = (cs.position === 'fixed' || cs.position === 'sticky') && (Number(cs.zIndex) >= 50 || cs.zIndex === 'auto');
      if (!isModalAttr && !isFloating) continue;
      if (r.width < 120 || r.height < 50) continue;
      if ([...seen].some((p) => deepContains(p, el))) continue;
      seen.add(el);
      modalEls.push(el);
      if (modalEls.length >= 3) break;
    }
    if (modalEls.length) {
      push('⚠️ ACTIVE POPUP / MODAL DETECTED (handle or call dismiss_popups first):');
      for (const m of modalEls) {
        const role = m.getAttribute('role') || (m.tagName === 'DIALOG' ? 'dialog' : 'modal');
        const name = accName(m, role);
        push(`  - ${describe(m, role, name)} [ref=${refFor(m, role, name)}]`);
        if (m.shadowRoot) walk(m.shadowRoot, 2, false);
        else walk(m, 2, false);
      }
      push('--- PAGE CONTENT ---');
    }
  }
  walk(document.body || document.documentElement, 0, false);
  return {
    url: location.href,
    title: document.title.replace(/^(?:🟠|🟡|⏸)\s+/, ''), // without Omni's own working-tab mark
    tree: out.join('\n'),
    truncated,
    found,
    refs: refMeta,
    viewport: {
      width: innerWidth,
      height: innerHeight,
      scrollY: Math.round(scrollY),
      scrollHeight: document.documentElement.scrollHeight,
    },
  };
}

function pageDetectObstacles() {
  const obstacles = [];
  const seenKinds = new Set();
  const add = (kind, detail) => {
    if (seenKinds.has(kind)) return;
    seenKinds.add(kind);
    obstacles.push({ kind, detail });
  };
  const deepQueryAll = (root, selector) => {
    const res = [];
    const seen = new Set();
    const visit = (r) => {
      if (!r || seen.has(r)) return;
      seen.add(r);
      if (r.querySelectorAll) {
        try {
          for (const el of r.querySelectorAll(selector)) res.push(el);
        } catch {}
        for (const el of r.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root);
    return res;
  };
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const deepClosest = (el, selector) => {
    let cur = el;
    let g = 0;
    while (cur && g++ < 40) {
      if (cur.nodeType === 1 && cur.matches && cur.matches(selector)) return cur;
      cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
    }
    return null;
  };

  // 1. CAPTCHA detection (ignore tiny non-blocking reCAPTCHA v3 badge iframes unless a challenge/blocking overlay is visible)
  const CAPTCHA_RE = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha|cf-challenge-running/i;
  const isRecaptchaV3Badge = (el) => {
    if (el.tagName === 'IFRAME') {
      const r = el.getBoundingClientRect();
      const src = String(el.src || '');
      if (r.width <= 265 && r.height <= 75 && /\/recaptcha\/.*\/anchor/i.test(src)) return true;
    }
    if (deepClosest(el, '.grecaptcha-badge')) return true;
    return false;
  };
  for (const el of deepQueryAll(document, 'iframe, [data-sitekey], #cf-challenge-running, [id*="captcha" i], [class*="captcha" i], [title*="captcha" i], [src*="captcha" i]')) {
    if (!isVis(el) && el.id !== 'cf-challenge-running') continue;
    if (isRecaptchaV3Badge(el)) continue;
    const sig = [el.src, el.id, el.className, el.title, el.getAttribute('data-sitekey') ? 'sitekey' : ''].filter(Boolean).join(' ');
    if (CAPTCHA_RE.test(sig) || el.getAttribute('data-sitekey')) {
      add('captcha', 'CAPTCHA / bot verification widget detected');
      break;
    }
  }
  if (!seenKinds.has('captcha')) {
    const bodyText = (document.body?.innerText || '').slice(0, 4000);
    if (/\b(verify you are human|i'?m not a robot|security check|bot check|ben robot değilim)\b/i.test(bodyText)) {
      const hasChallengeFrame = deepQueryAll(document, 'iframe, input[type="checkbox"], button').some(isVis);
      if (hasChallengeFrame) add('captcha', 'Human verification / bot check detected');
    }
  }

  // 2. 2FA / OTP detection
  const otpInputs = deepQueryAll(document, 'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="2fa" i], input[id*="2fa" i], input[aria-label*="code" i], input[placeholder*="code" i], input[placeholder*="kod" i]').filter(isVis);
  if (otpInputs.some((i) => i.autocomplete === 'one-time-code')) {
    add('2fa', 'One-time verification code (2FA/OTP) required');
  } else if (otpInputs.length > 0) {
    const txt = (document.body?.innerText || '').slice(0, 4000);
    if (/(two-factor|2fa|verification code|one-time code|authenticator|doğrulama kodu)/i.test(txt)) {
      add('2fa', 'Two-factor authentication code required');
    }
  }

  // 3. Primary / blocking Login wall detection (avoid header/nav/footer sign-in widgets)
  const pwInputs = deepQueryAll(document, 'input[type="password"]').filter(isVis);
  if (pwInputs.length > 0) {
    const authUrl = /(^|[\/?&#])(login|signin|sign-in|auth|sso|oauth|giris)([\/?&#]|$)/i.test(location.href);
    const bodyLen = (document.body?.innerText || '').trim().length;
    for (const pw of pwInputs) {
      const inHeaderNav = !!deepClosest(pw, 'header, nav, footer, aside');
      const inModal = !!deepClosest(pw, 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
      const fixedBox = (() => {
        let cur = pw;
        let g = 0;
        while (cur && g++ < 25) {
          if (cur.nodeType === 1) {
            const cs = getComputedStyle(cur);
            if (cs.position === 'fixed') {
              const r = cur.getBoundingClientRect();
              if (r.width * r.height >= innerWidth * innerHeight * 0.25) return true;
            }
          }
          cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
        }
        return false;
      })();
      const formOrMain = deepClosest(pw, 'form, [role="dialog"], [aria-modal="true"]') || pw;
      const fr = formOrMain.getBoundingClientRect();
      const dominates = !inHeaderNav && (bodyLen < 2500 || fr.width * fr.height >= innerWidth * innerHeight * 0.2);
      if (inModal || fixedBox || (authUrl && !inHeaderNav) || dominates) {
        add('login', 'Login / password authentication wall detected');
        break;
      }
    }
  }
  return { url: location.href, obstacles };
}

function pageResolveRef(ref, doScroll) {
  const S = window.__omni;
  const el = S && S.byId.get(ref) && S.byId.get(ref).deref();
  if (!el || !el.isConnected) return { error: `Ref ${ref} not found or stale. Call read_page or find again.` };
  const deepElementFromPoint = (x, y) => {
    let top = document.elementFromPoint(x, y);
    let guard = 0;
    while (top && top.shadowRoot && guard++ < 20) {
      const inner = top.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === top) break;
      top = inner;
    }
    return top;
  };
  const deepContains = (ancestor, node) => {
    if (!ancestor || !node) return false;
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 100) {
      if (cur === ancestor) return true;
      if (cur.assignedSlot) cur = cur.assignedSlot;
      else cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
    }
    return false;
  };
  if (doScroll) {
    // Like a person: scroll only when the target is off-screen or covered (sticky header…), never just to centre it.
    const r0 = el.getBoundingClientRect();
    const inView = r0.width > 0 && r0.height > 0 && r0.top >= 0 && r0.left >= 0 && r0.bottom <= innerHeight && r0.right <= innerWidth;
    let clear = false;
    if (inView) {
      const hit = deepElementFromPoint(Math.round(r0.left + r0.width / 2), Math.round(r0.top + r0.height / 2));
      clear = !!hit && (hit === el || deepContains(el, hit) || deepContains(hit, el));
    }
    if (!inView || !clear) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  }
  const r = el.getBoundingClientRect();
  const cx = Math.round(r.left + r.width / 2);
  const cy = Math.round(r.top + r.height / 2);
  let obscuredBy = '';
  try {
    const topEl = deepElementFromPoint(cx, cy);
    if (topEl && topEl !== el && !deepContains(el, topEl) && !deepContains(topEl, el)) {
      const blocker = topEl.closest('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [class*="modal" i], [class*="popup" i], [class*="cookie" i], [class*="overlay" i]') || topEl;
      obscuredBy = `<${blocker.tagName.toLowerCase()}> "${(blocker.getAttribute('aria-label') || blocker.innerText || blocker.className || '').replace(/\s+/g, ' ').trim().slice(0, 60)}"`;
    }
  } catch {}
  let sameOriginOffset = null;
  try {
    if (window !== window.top) {
      let ox = 0;
      let oy = 0;
      let w = window;
      let ok = true;
      let g = 0;
      while (w !== w.top && g++ < 15) {
        const fe = w.frameElement;
        if (!fe) {
          ok = false;
          break;
        }
        if (doScroll) fe.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        const fr = fe.getBoundingClientRect();
        const fcs = w.parent.getComputedStyle(fe);
        ox += fr.left + (parseFloat(fcs.borderLeftWidth) || 0) + (parseFloat(fcs.paddingLeft) || 0);
        oy += fr.top + (parseFloat(fcs.borderTopWidth) || 0) + (parseFloat(fcs.paddingTop) || 0);
        w = w.parent;
      }
      if (ok) sameOriginOffset = { x: Math.round(ox), y: Math.round(oy) };
    } else {
      sameOriginOffset = { x: 0, y: 0 };
    }
  } catch {
    sameOriginOffset = null;
  }
  const labelled = el.labels && el.labels[0] ? el.labels[0].innerText : '';
  const own = /^(checkbox|radio)$/i.test(el.type || '') ? '' : el.value;
  const name = (el.getAttribute('aria-label') || labelled || el.innerText || own || el.title || el.alt || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    x: cx,
    y: cy,
    w: r.width,
    h: r.height,
    rect: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
    tag: el.tagName.toLowerCase(),
    name,
    obscuredBy,
    inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
    sameOriginOffset,
    frameSize: { w: innerWidth, h: innerHeight },
  };
}

function pageDescribePoint(x, y) {
  let el = document.elementFromPoint(x, y);
  let guard = 0;
  while (el && el.shadowRoot && guard++ < 20) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  if (!el) return null;
  const t = el.closest('button, a, input, select, textarea, [role], label') || el;
  return {
    tag: t.tagName.toLowerCase(),
    name: (t.getAttribute('aria-label') || t.innerText || t.value || t.title || '').replace(/\s+/g, ' ').trim().slice(0, 80),
  };
}

function pageFallbackClick(ref, x, y) {
  let el = null;
  if (ref) {
    const S = window.__omni;
    el = S && S.byId.get(ref) && S.byId.get(ref).deref();
  } else {
    el = document.elementFromPoint(x, y);
    let guard = 0;
    while (el && el.shadowRoot && guard++ < 20) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
  }
  if (!el) return false;
  el.focus && el.focus();
  el.click();
  return true;
}

function pageFocusRef(ref, clear) {
  const S = window.__omni;
  const el = S && S.byId.get(ref) && S.byId.get(ref).deref();
  if (!el) return { error: `Ref ${ref} not found or stale.` };
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  el.focus();
  if (clear) {
    if (typeof el.select === 'function') el.select();
    else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
  return { ok: true };
}

function pageInsertTextFallback(txt) {
  let el = document.activeElement;
  let g = 0;
  while (el && el.shadowRoot && el.shadowRoot.activeElement && g++ < 20) {
    el = el.shadowRoot.activeElement;
  }
  if (!el) return false;
  if ('value' in el) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    setter.call(el, el.value.slice(0, start) + txt + el.value.slice(end));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  if (el.isContentEditable) return document.execCommand('insertText', false, txt);
  return false;
}

function pageSetValue(ref, value) {
  const S = window.__omni;
  const el = S && S.byId.get(ref) && S.byId.get(ref).deref();
  if (!el) return { error: `Ref ${ref} not found or stale.` };
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const fire = () => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (el.tagName === 'SELECT') {
    const v = String(value).toLowerCase();
    const opt = [...el.options].find((o) => o.value.toLowerCase() === v) || [...el.options].find((o) => o.text.trim().toLowerCase() === v) || [...el.options].find((o) => o.text.toLowerCase().includes(v));
    if (!opt) return { error: 'Option not found. Options: ' + [...el.options].map((o) => o.text.trim()).slice(0, 40).join(' | ') };
    el.value = opt.value;
    fire();
    return { ok: true, set: opt.text.trim() };
  }
  if (el.type === 'checkbox' || el.type === 'radio') {
    const want = value === true || value === 'true' || value === 1 || value === '1' || value === 'on';
    if (el.checked !== want) el.click();
    return { ok: true, set: el.checked };
  }
  if (el.getAttribute('role') === 'checkbox' || el.getAttribute('role') === 'switch') {
    const want = value === true || value === 'true';
    if ((el.getAttribute('aria-checked') === 'true') !== want) el.click();
    return { ok: true };
  }
  if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
    el.focus();
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(value));
    fire();
    return { ok: true };
  }
  if (el.isContentEditable) {
    el.focus();
    document.execCommand('selectAll', false);
    document.execCommand('insertText', false, String(value));
    return { ok: true };
  }
  return { error: `Element <${el.tagName.toLowerCase()}> is not a form control.` };
}

function pageText(maxChars) {
  const root = document.querySelector('main, article, [role="main"]') || document.body;
  let t = (root ? root.innerText || '' : '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (root !== document.body && document.body && t.length < 400) {
    t = (document.body.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }
  return { title: document.title.replace(/^(?:🟠|🟡|⏸)\s+/, ''), url: location.href, text: t.slice(0, maxChars), truncated: t.length > maxChars, total: t.length };
}

function pageViewport() {
  return { w: innerWidth, h: innerHeight, sx: Math.round(scrollX), sy: Math.round(scrollY), url: location.href };
}

function pageScrollPos(x, y, ref) {
  const d = document.scrollingElement || document.documentElement;
  const deepElementFromPoint = (px, py) => {
    let el = document.elementFromPoint(px, py);
    let g = 0;
    while (el && el.shadowRoot && g++ < 20) {
      const inner = el.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const findScrollable = (start) => {
    let cur = start;
    let g = 0;
    while (cur && g++ < 50) {
      if (cur.nodeType === 1 && cur !== document.documentElement && cur !== document.body) {
        const cs = getComputedStyle(cur);
        const yOk = ['auto', 'scroll', 'overlay'].includes(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 2;
        const xOk = ['auto', 'scroll', 'overlay'].includes(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 2;
        if (yOk || xOk) return cur;
      }
      cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
    }
    return null;
  };
  let start = null;
  if (ref) {
    const S = window.__omni;
    start = S && S.byId.get(ref) && S.byId.get(ref).deref();
  }
  if (!start && typeof x === 'number' && typeof y === 'number') {
    start = deepElementFromPoint(x, y);
  }
  const container = start ? findScrollable(start) : null;
  const target = container || d;
  const isDoc = target === d;
  const cX = Math.round(isDoc ? scrollX : target.scrollLeft);
  const cY = Math.round(isDoc ? scrollY : target.scrollTop);
  const cH = target.scrollHeight;
  const cClientH = isDoc ? innerHeight : target.clientHeight;
  const cW = target.scrollWidth;
  const cClientW = isDoc ? innerWidth : target.clientWidth;
  return {
    winX: Math.round(scrollX),
    winY: Math.round(scrollY),
    winScrollHeight: d.scrollHeight,
    winAtBottom: Math.round(scrollY + innerHeight) >= d.scrollHeight - 2,
    containerTag: container ? container.tagName.toLowerCase() : null,
    cX,
    cY,
    cScrollHeight: cH,
    cClientHeight: cClientH,
    cAtBottom: Math.round(cY + cClientH) >= cH - 2,
    canScroll: cH > cClientH + 2 || cW > cClientW + 2 || d.scrollHeight > innerHeight + 2 || d.scrollWidth > innerWidth + 2,
  };
}

function pageDismissPopups(prefer = 'close') {
  const deepQueryAll = (root, selector) => {
    const res = [];
    const seen = new Set();
    const visit = (r) => {
      if (!r || seen.has(r)) return;
      seen.add(r);
      if (r.querySelectorAll) {
        try {
          for (const el of r.querySelectorAll(selector)) res.push(el);
        } catch {}
        for (const el of r.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root);
    return res;
  };
  const deepElementFromPoint = (x, y) => {
    let el = document.elementFromPoint(x, y);
    let g = 0;
    while (el && el.shadowRoot && g++ < 20) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  const CLOSE_RE = /^(kapat|close|dismiss|skip|atla|geç|şimdi değil|not now|no thanks|hayır|teşekkürler|istemiyorum|vazgeç|iptal|×|✕|✖|x)$/i;
  const REJECT_RE = /(reddet|reject|decline|deny|gerekli|necessary only|essential only|kabul etme|only essential|refuse)/i;
  const ACCEPT_RE = /(kabul et|tümünü kabul|accept all|accept|allow all|izin ver|onayla|tamam|anladım|got it|i agree|agree)/i;
  const LABEL = (el) => (el.getAttribute('aria-label') || el.title || el.innerText || el.value || '').replace(/\s+/g, ' ').trim();

  const candidates = deepQueryAll(
    document,
    'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [id*="modal" i], [class*="modal" i], [id*="popup" i], [class*="popup" i], [id*="overlay" i], [class*="overlay" i], [id*="onetrust" i], [class*="cmp" i]',
  );
  // Non-semantic fixed/sticky high-zIndex overlays or center-blocking elements
  for (const el of deepQueryAll(document, '*')) {
    if (el.tagName === 'OMNI-AGENT-OVERLAY') continue;
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
    const z = Number(cs.zIndex);
    if (!Number.isFinite(z) || z < 100) continue;
    const r = el.getBoundingClientRect();
    if (r.width * r.height >= innerWidth * innerHeight * 0.35) candidates.push(el);
  }
  const centerHit = deepElementFromPoint(Math.round(innerWidth / 2), Math.round(innerHeight / 2));
  if (centerHit) {
    let cur = centerHit;
    let g = 0;
    while (cur && g++ < 30) {
      if (cur.nodeType === 1 && cur.tagName !== 'HTML' && cur.tagName !== 'BODY' && cur.tagName !== 'OMNI-AGENT-OVERLAY') {
        const cs = getComputedStyle(cur);
        if (cs.position === 'fixed' && (Number(cs.zIndex) >= 50 || cs.zIndex === 'auto')) candidates.push(cur);
      }
      cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
    }
  }

  const seen = new Set();
  const containers = candidates.filter((el) => {
    if (!el || seen.has(el) || el.tagName === 'OMNI-AGENT-OVERLAY' || !isVis(el)) return false;
    const cs = getComputedStyle(el);
    const isModal = el.tagName === 'DIALOG' || el.getAttribute('aria-modal') === 'true' || /^(dialog|alertdialog)$/i.test(el.getAttribute('role') || '');
    if (!(isModal || cs.position === 'fixed' || cs.position === 'sticky')) return false;
    seen.add(el);
    return true;
  });

  const dismissed = [];
  for (const box of containers) {
    if (!isVis(box)) continue;
    const btns = deepQueryAll(box, 'button, [role="button"], a[href], input[type="button"], input[type="submit"]').filter(isVis);
    const order =
      prefer === 'accept'
        ? [ACCEPT_RE, CLOSE_RE, REJECT_RE]
        : prefer === 'reject'
          ? [REJECT_RE, CLOSE_RE, ACCEPT_RE]
          : [CLOSE_RE, REJECT_RE, ACCEPT_RE];
    let hit = null;
    for (const re of order) {
      hit = btns.find((b) => re.test(LABEL(b)));
      if (hit) break;
    }
    if (hit) {
      const lbl = LABEL(hit).slice(0, 40) || hit.tagName.toLowerCase();
      hit.click();
      dismissed.push(lbl);
    }
  }
  return { url: location.href, dismissed, containersFound: containers.length };
}

function pageCheckCenterOcclusion() {
  let el = document.elementFromPoint(Math.round(innerWidth / 2), Math.round(innerHeight / 2));
  let g = 0;
  while (el && el.shadowRoot && g++ < 20) {
    const inner = el.shadowRoot.elementFromPoint(Math.round(innerWidth / 2), Math.round(innerHeight / 2));
    if (!inner || inner === el) break;
    el = inner;
  }
  let cur = el;
  let k = 0;
  while (cur && k++ < 30) {
    if (cur.nodeType === 1 && cur.tagName !== 'HTML' && cur.tagName !== 'BODY' && cur.tagName !== 'OMNI-AGENT-OVERLAY') {
      const cs = getComputedStyle(cur);
      const isModal = cur.tagName === 'DIALOG' || cur.getAttribute('aria-modal') === 'true' || /^(dialog|alertdialog)$/i.test(cur.getAttribute('role') || '');
      const isOverlay = (cs.position === 'fixed' || cs.position === 'sticky') && (Number(cs.zIndex) >= 100 || /modal|popup|cookie|consent|overlay/i.test(String(cur.id) + ' ' + String(cur.className)));
      if (isModal || isOverlay) return true;
    }
    cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
  }
  return false;
}

function pageScrollFallback(dx, dy, x, y, ref) {
  const deepElementFromPoint = (px, py) => {
    let el = document.elementFromPoint(px, py);
    let g = 0;
    while (el && el.shadowRoot && g++ < 20) {
      const inner = el.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const findScrollable = (start) => {
    let cur = start;
    let g = 0;
    while (cur && g++ < 50) {
      if (cur.nodeType === 1 && cur !== document.documentElement && cur !== document.body) {
        const cs = getComputedStyle(cur);
        const yOk = dy !== 0 && ['auto', 'scroll', 'overlay'].includes(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 2;
        const xOk = dx !== 0 && ['auto', 'scroll', 'overlay'].includes(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 2;
        if (yOk || xOk) return cur;
      }
      cur = cur.parentNode || (cur instanceof ShadowRoot ? cur.host : null);
    }
    return null;
  };
  let start = null;
  if (ref) {
    const S = window.__omni;
    start = S && S.byId.get(ref) && S.byId.get(ref).deref();
  }
  if (!start && typeof x === 'number' && typeof y === 'number') {
    start = deepElementFromPoint(x, y);
  }
  const container = start ? findScrollable(start) : null;
  if (container) {
    if (typeof container.scrollBy === 'function') container.scrollBy(dx, dy);
    else {
      container.scrollTop += dy;
      container.scrollLeft += dx;
    }
  } else {
    scrollBy(dx, dy);
  }
  const d = document.scrollingElement || document.documentElement;
  const target = container || d;
  const isDoc = target === d;
  const cX = Math.round(isDoc ? scrollX : target.scrollLeft);
  const cY = Math.round(isDoc ? scrollY : target.scrollTop);
  const cH = target.scrollHeight;
  const cClientH = isDoc ? innerHeight : target.clientHeight;
  return {
    containerTag: container ? container.tagName.toLowerCase() : null,
    cX,
    cY,
    cScrollHeight: cH,
    cAtBottom: Math.round(cY + cClientH) >= cH - 2,
    winY: Math.round(scrollY),
    scrollHeight: d.scrollHeight,
  };
}

// ---------------------------------------------------------------- visible agent cursor + persistent Claude-style HUD & glow
// Runs in the extension's isolated world; drawn in a closed shadow root with pointer-events:none
// (except the compact Stop button on the floating pill), so it never blocks page interaction.

export function pageOverlay(cmd) {
  cmd = cmd || {};
  const op = cmd.op || 'sync';
  let o = window.__omniOverlay;
  if (o && (o.v !== 4 || !o.host?.isConnected)) {
    // Left over from an older version of the extension, or from a document that was replaced: start clean.
    try {
      o.host?.remove();
    } catch {}
    o = null;
  }
  let fresh = false;
  if (!o) {
    if (op === 'hide' || op === 'shot-hide' || op === 'shot-show' || op === 'where') return false; // nothing to hide yet
    fresh = true;
    // An overlay left behind by an earlier copy of the extension (reloaded or updated) would stay on screen.
    for (const old of document.querySelectorAll('omni-agent-overlay')) old.remove();
    const host = document.createElement('omni-agent-overlay');
    host.style.cssText =
      'all:initial;position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:0;background:transparent;overflow:visible;z-index:2147483647;pointer-events:none;display:block;';
    const root = host.attachShadow({ mode: 'closed' });
    // A real-looking mouse pointer: arrow, pointing hand (links, buttons), I-beam (text) and grabbing hand.
    const ARROW =
      '<svg class="s-arrow" width="24" height="24" viewBox="0 0 24 24" style="left:-3px;top:-2px;transform-origin:3px 2px"><path d="M3 2v16.6l4.3-4 2.9 6.6 2.7-1.2-2.9-6.5H16z" fill="#fff" stroke="#16161a" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    const HAND =
      '<svg class="s-hand" width="24" height="24" viewBox="0 0 24 24" style="left:-9.5px;top:-1.5px;transform-origin:9.5px 1.5px"><path d="M7.7 3.3c0-1 .8-1.8 1.8-1.8s1.8.8 1.8 1.8v6.3c0-.9.7-1.6 1.6-1.6s1.6.7 1.6 1.6v.6c0-.9.7-1.6 1.6-1.6s1.6.7 1.6 1.6v.8c0-.9.7-1.6 1.6-1.6s1.6.7 1.6 1.6v6.2c0 2.7-2.1 4.8-4.7 4.8h-3.3c-1.9 0-3.5-1-4.4-2.6L3.7 12.9c-.6-.7-.6-1.7 0-2.3.6-.6 1.6-.6 2.2 0l1.8 1.8z" fill="#fff" stroke="#16161a" stroke-width="1.3" stroke-linejoin="round"/><path d="M11.3 9.6v3.4M14.5 10.2v3.2M17.7 11v3" stroke="#16161a" stroke-width="1.1" stroke-linecap="round"/></svg>';
    const IBEAM_D = 'M8.6 4.2h1.6c1 0 1.8.8 1.8 1.8v12c0 1-.8 1.8-1.8 1.8H8.6M15.4 4.2h-1.6c-1 0-1.8.8-1.8 1.8v12c0 1 .8 1.8 1.8 1.8h1.6M10 12h4';
    const IBEAM = `<svg class="s-text" width="24" height="24" viewBox="0 0 24 24" style="left:-12px;top:-12px;transform-origin:12px 12px"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="${IBEAM_D}" stroke="#fff" stroke-width="3.4"/><path d="${IBEAM_D}" stroke="#16161a" stroke-width="1.5"/></g></svg>`;
    const GRAB =
      '<svg class="s-grab" width="24" height="24" viewBox="0 0 24 24" style="left:-12px;top:-11px;transform-origin:12px 11px"><path d="M6.4 11.2c0-.9.7-1.6 1.6-1.6s1.6.7 1.6 1.6v-.9c0-.9.7-1.6 1.6-1.6s1.6.7 1.6 1.6v.3c0-.9.7-1.6 1.6-1.6s1.6.7 1.6 1.6v.6c0-.9.7-1.6 1.6-1.6s1.6.7 1.6 1.6v5.6c0 2.7-2.1 4.8-4.7 4.8h-3c-1.8 0-3.3-.9-4.2-2.4l-2.3-3.7c-.5-.8-.3-1.8.5-2.3.7-.4 1.6-.3 2.1.3l.7.8z" fill="#fff" stroke="#16161a" stroke-width="1.3" stroke-linejoin="round"/><path d="M9.6 10.3v2.6M12.8 9.7v3M16 10.3v2.8" stroke="#16161a" stroke-width="1.1" stroke-linecap="round"/></svg>';
    root.innerHTML = `<style>
      :host{all:initial;--acc:#d97757;--acc2:#bc5c3b;--acc-a95:rgba(217,119,87,.95);--acc-a45:rgba(217,119,87,.45);
        --acc-a28:rgba(217,119,87,.28);--acc-a20:rgba(217,119,87,.2);--acc-a14:rgba(217,119,87,.14)}
      .ui{position:fixed;inset:0;pointer-events:none}
      .ui.shot{visibility:hidden}
      .ui.fade{animation:omni-in .22s ease-out}
      @keyframes omni-in{from{opacity:0}to{opacity:1}}
      .glow{position:fixed;inset:0;pointer-events:none;opacity:0;transition:opacity .3s,box-shadow .3s;
        box-shadow:inset 0 0 0 3px var(--acc-a95),inset 0 0 38px var(--acc-a45)}
      .glow.on{opacity:1;animation:omni-pulse 2.4s ease-in-out infinite}
      .glow.approval,.glow.handoff{box-shadow:inset 0 0 0 3px rgba(234,179,8,.95),inset 0 0 38px rgba(234,179,8,.45)}
      .glow.paused{box-shadow:inset 0 0 0 3px rgba(59,130,246,.9),inset 0 0 34px rgba(59,130,246,.36);animation:none}
      .glow.done{box-shadow:inset 0 0 0 3px rgba(34,197,94,.9),inset 0 0 30px rgba(34,197,94,.34);animation:none}
      @keyframes omni-pulse{0%,100%{opacity:1}50%{opacity:.76}}
      .hl{position:fixed;pointer-events:none;opacity:0;border-radius:6px;border:2px solid var(--acc);
        background:var(--acc-a14);box-shadow:0 0 0 3px var(--acc-a20);transition:opacity .22s}
      .hl.on{opacity:1}
      /* Claude-style top-center docked notch */
      .hud{position:fixed;left:50%;top:0;transform:translateX(-50%) translateY(-100%);opacity:0;pointer-events:none;
        max-width:calc(100vw - 24px);flex-wrap:wrap;justify-content:center;
        display:flex;align-items:center;gap:8px;padding:7px 10px 8px 14px;border-radius:0 0 14px 14px;
        background:linear-gradient(180deg,var(--acc) 0%,var(--acc2) 100%);color:#fff;
        box-shadow:0 6px 24px rgba(0,0,0,.28),inset 0 -1px 0 rgba(255,255,255,.16);
        font:600 13px/1.2 system-ui,-apple-system,sans-serif;transition:opacity .25s,transform .25s,background .25s}
      .hud.on{opacity:1;transform:translateX(-50%) translateY(0);pointer-events:auto}
      .hud.on.dodge{opacity:.14;pointer-events:none}
      .hud.approval,.hud.handoff{background:linear-gradient(180deg,#d99b08 0%,#b88005 100%)}
      .hud.paused{background:linear-gradient(180deg,#3b82f6 0%,#2563eb 100%)}
      .hud.done{background:linear-gradient(180deg,#22c55e 0%,#16a34a 100%)}
      .spark{width:16px;height:16px;flex:none;animation:omni-spin 5s linear infinite}
      .hud.paused .spark,.hud.done .spark,.hud.handoff .spark{animation:none}
      @keyframes omni-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
      .title{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;letter-spacing:-.01em}
      .fb-wrap{display:inline-flex;align-items:center;gap:4px;background:rgba(20,20,23,.26);padding:2px 3px 2px 8px;border-radius:8px;border:1px solid rgba(255,255,255,.18)}
      .fb-in{width:136px;min-width:80px;max-width:200px;border:0;outline:none;background:transparent;color:#fff;font:500 12px/1.2 system-ui,-apple-system,sans-serif}
      .fb-in::placeholder{color:rgba(255,255,255,.72)}
      .fb-notice{font:600 11px/1 system-ui,sans-serif;color:#fff;background:rgba(20,20,23,.55);padding:3px 7px;border-radius:6px;display:none;white-space:nowrap}
      .fb-notice.on{display:inline-block}
      .hbtn{display:inline-flex;align-items:center;gap:5px;border:0;background:rgba(20,20,23,.86);color:#fff;
        font:600 12px/1 system-ui,sans-serif;padding:6px 10px;border-radius:8px;cursor:pointer;transition:background .15s,transform .1s;white-space:nowrap}
      .hbtn:active{transform:scale(.95)}
      .hbtn.fb-send{padding:5px 8px;background:rgba(20,20,23,.56)}
      .hbtn.fb-send:hover{background:rgba(20,20,23,.84)}
      .hbtn.pause{background:rgba(20,20,23,.42)}
      .hbtn.pause:hover{background:rgba(20,20,23,.72)}
      .hbtn.handoff-done{display:none;background:#16a34a;color:#fff}
      .hbtn.handoff-done:hover{background:#15803d}
      .hud.handoff .hbtn.handoff-done{display:inline-flex}
      .hbtn.stop:hover{background:rgba(15,15,18,.98)}
      .sq{width:8px;height:8px;border-radius:2px;background:#fff;display:inline-block}
      .hud.done .hbtn,.hud.done .fb-wrap,.hud.done .fb-notice{display:none}
      @media (max-width:640px){.fb-in{width:96px}.title{max-width:140px}}
      /* Claude-style bottom-left live action pill */
      .act{position:fixed;left:16px;bottom:14px;pointer-events:none;opacity:0;transform:translateY(8px);
        max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
        background:var(--acc-a95);color:#fff;padding:5px 11px;border-radius:8px;
        box-shadow:0 4px 16px rgba(0,0,0,.22);font:600 12px/1.2 system-ui,-apple-system,sans-serif;
        transition:opacity .2s,transform .2s}
      .act.on{opacity:1;transform:translateY(0)}
      /* The agent's mouse pointer */
      .cur{position:fixed;left:0;top:0;width:1px;height:1px;pointer-events:none;opacity:0;transition:opacity .25s ease;will-change:transform}
      .cur.on{opacity:1}
      .cur.on.dim{opacity:.55}
      .ptr{position:absolute;left:0;top:0;filter:drop-shadow(0 1px 1.2px rgba(0,0,0,.5)) drop-shadow(0 3px 6px rgba(0,0,0,.2))}
      .ptr svg{position:absolute;display:none;transition:transform .08s ease-out}
      .ptr[data-shape="arrow"] .s-arrow,.ptr[data-shape="hand"] .s-hand,.ptr[data-shape="text"] .s-text,.ptr[data-shape="grab"] .s-grab{display:block}
      .cur.press .ptr svg{transform:scale(.84)}
      .tag{position:absolute;left:14px;top:21px;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
        font:600 11px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif;color:#fff;background:var(--acc);
        padding:2px 8px;border-radius:9px;box-shadow:0 2px 8px rgba(0,0,0,.25)}
      .tag.shot{visibility:hidden}
      .rip{position:fixed;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;pointer-events:none;
        border:2px solid var(--acc);background:var(--acc-a20);animation:rip .5s ease-out forwards}
      @keyframes rip{from{transform:scale(.35);opacity:1}to{transform:scale(1.6);opacity:0}}
    </style><div class="ui"><div class="glow"></div><div class="hl"></div>
    <div class="hud">
      <svg class="spark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round">
        <path d="M12 2v20M2 12h20M4.9 4.9l14.2 14.2M19.1 4.9L4.9 19.1"/>
      </svg>
      <span class="title">Omni</span>
      <span class="fb-wrap">
        <input class="fb-in" type="text" placeholder="Guide agent…" aria-label="Send feedback to agent" />
        <button class="hbtn fb-send" type="button">Send</button>
      </span>
      <span class="fb-notice"></span>
      <button class="hbtn handoff-done" type="button">Done / Resume</button>
      <button class="hbtn pause" type="button">Pause</button>
      <button class="hbtn stop" type="button"><span class="sq"></span><span class="stop-txt">Stop</span></button>
    </div>
    <div class="act"></div></div>
    <div class="cur"><div class="ptr" data-shape="arrow">${ARROW}${HAND}${IBEAM}${GRAB}</div><span class="tag">Omni</span></div>`;
    document.documentElement.appendChild(host);
    const hud = root.querySelector('.hud');
    const pauseBtn = root.querySelector('.pause');
    const stopBtn = root.querySelector('.stop');
    const fbIn = root.querySelector('.fb-in');
    const fbSend = root.querySelector('.fb-send');
    const fbNotice = root.querySelector('.fb-notice');
    const handoffBtn = root.querySelector('.handoff-done');
    const home = cmd.home && Number.isFinite(cmd.home.x) && Number.isFinite(cmd.home.y) ? cmd.home : null;
    o = window.__omniOverlay = {
      v: 4,
      host,
      root,
      ui: root.querySelector('.ui'),
      glow: root.querySelector('.glow'),
      hl: root.querySelector('.hl'),
      hud,
      title: root.querySelector('.title'),
      act: root.querySelector('.act'),
      fbIn,
      fbSend,
      fbNotice,
      handoffBtn,
      pauseBtn,
      stopBtn,
      stopTxt: root.querySelector('.stop-txt'),
      timer: 0,
      curTimer: 0,
      hlTimer: 0,
      fbTimer: 0,
      tagTimer: 0,
      pressTimer: 0,
      dodgeTimer: 0,
      landTimer: 0,
      fadeTimer: 0,
      shotTimer: 0,
      animRaf: 0,
      cur: root.querySelector('.cur'),
      ptr: root.querySelector('.ptr'),
      tag: root.querySelector('.tag'),
      active: false,
      state: '',
      run: '',
      agentName: 'Omni',
      shape: 'arrow',
      forceShape: '',
      origTitle: null,
      lastTop: null,
      placed: !!home,
      // Where the user last saw the pointer (kept across page loads), else the middle of the page.
      x: home ? Math.max(0, Math.min(innerWidth - 2, home.x)) : Math.round(innerWidth * 0.5),
      y: home ? Math.max(0, Math.min(innerHeight - 2, home.y)) : Math.round(innerHeight * 0.35),
    };
    o.place = (x, y) => {
      o.x = x;
      o.y = y;
      o.cur.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
    };
    o.place(o.x, o.y);
    o.setShape = (sh) => {
      if (sh && sh !== o.shape) {
        o.shape = sh;
        o.ptr.dataset.shape = sh;
      }
    };
    // What a real mouse pointer would look like over the page at (x, y).
    o.shapeAt = (x, y) => {
      try {
        let el = document.elementFromPoint(x, y);
        for (let i = 0; el && el.shadowRoot && i < 6; i++) {
          const inner = el.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === el) break;
          el = inner;
        }
        if (!el || el === o.host) return 'arrow';
        const c = getComputedStyle(el).cursor || 'auto';
        if (c === 'pointer') return 'hand';
        if (c === 'text' || c === 'vertical-text') return 'text';
        if (c === 'grab' || c === 'grabbing' || c === 'move' || c === 'all-scroll') return 'grab';
        if (c !== 'auto') return 'arrow';
        if (el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/i.test(el.type || ''))) return 'text';
        const cr = document.caretRangeFromPoint ? document.caretRangeFromPoint(x, y) : null;
        const n = cr && cr.startContainer;
        if (n && n.nodeType === 3 && n.textContent.trim()) {
          const i = Math.max(0, Math.min(cr.startOffset, n.length - 1));
          const rg = document.createRange();
          rg.setStart(n, i);
          rg.setEnd(n, Math.min(n.length, i + 1));
          const b = rg.getBoundingClientRect();
          if (b.width && x >= b.left - 3 && x <= b.right + 3 && y >= b.top - 1 && y <= b.bottom + 1) return 'text';
        }
        return 'arrow';
      } catch {
        return 'arrow';
      }
    };
    o.setTag = (txt, ms = 2600) => {
      clearTimeout(o.tagTimer);
      o.tag.textContent = txt ? String(txt).slice(0, 90) : o.agentName || 'Omni';
      o.tag.dataset.act = txt ? '1' : '';
      if (txt && ms) {
        o.tagTimer = setTimeout(() => {
          o.tag.textContent = o.agentName || 'Omni';
          o.tag.dataset.act = '';
        }, ms);
      }
    };
    o.setAccent = (hex) => {
      const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
      if (!m) return;
      const n = parseInt(m[1], 16);
      const r = n >> 16;
      const g = (n >> 8) & 255;
      const b = n & 255;
      const st = o.host.style;
      st.setProperty('--acc', `rgb(${r},${g},${b})`);
      st.setProperty('--acc2', `rgb(${Math.round(r * 0.86)},${Math.round(g * 0.86)},${Math.round(b * 0.86)})`);
      for (const a of [95, 45, 28, 20, 14]) st.setProperty('--acc-a' + a, `rgba(${r},${g},${b},${a / 100})`);
    };
    // While a run is working here the pointer stays put and visible (dimmed while it waits for the user);
    // otherwise it shows after an action and fades out a few seconds later.
    o.life = (acted) => {
      clearTimeout(o.curTimer);
      const waiting = o.state === 'paused' || o.state === 'handoff' || o.state === 'approval';
      if (o.active) {
        o.cur.classList.add('on');
        o.cur.classList.toggle('dim', waiting);
        return;
      }
      if (!acted) return;
      o.cur.classList.add('on');
      o.cur.classList.remove('dim');
      o.glow.classList.add('on');
      o.curTimer = setTimeout(() => {
        if (o.active) return;
        o.cur.classList.remove('on');
        o.glow.classList.remove('on');
      }, 6000);
    };
    o.land = (tx, ty) => {
      o.animRaf = 0;
      o.place(tx, ty);
      o.setShape(o.forceShape || o.shapeAt(tx, ty));
    };
    // Same curve and timing as the real (debugger) pointer that the extension moves at the same time.
    o.glide = (fx, fy, tx, ty, dur, bend) => {
      if (o.animRaf) cancelAnimationFrame(o.animRaf);
      o.animRaf = 0;
      clearTimeout(o.landTimer);
      if (document.hidden || !(dur > 0)) return o.land(tx, ty);
      const dx = tx - fx;
      const dy = ty - fy;
      const mx = (fx + tx) / 2 - bend * dy;
      const my = (fy + ty) / 2 + bend * dx;
      const t0 = performance.now();
      let n = 0;
      const step = (now) => {
        const p = Math.min(1, (now - t0) / dur);
        const e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        const cx = (1 - e) * (1 - e) * fx + 2 * (1 - e) * e * mx + e * e * tx;
        const cy = (1 - e) * (1 - e) * fy + 2 * (1 - e) * e * my + e * e * ty;
        o.place(cx, cy);
        if (!o.forceShape && ++n % 4 === 0) o.setShape(o.shapeAt(cx, cy));
        if (p < 1) o.animRaf = requestAnimationFrame(step);
        else o.land(tx, ty);
      };
      o.animRaf = requestAnimationFrame(step);
      // A tab in the background gets no animation frames: land on the target anyway.
      o.landTimer = setTimeout(() => {
        if (!o.animRaf) return;
        cancelAnimationFrame(o.animRaf);
        o.land(tx, ty);
      }, dur + 250);
    };
    o.press = (x, y) => {
      o.cur.classList.add('press');
      clearTimeout(o.pressTimer);
      o.pressTimer = setTimeout(() => o.cur.classList.remove('press'), 170);
      const r = document.createElement('div');
      r.className = 'rip';
      r.style.left = x + 'px';
      r.style.top = y + 'px';
      o.root.appendChild(r);
      setTimeout(() => r.remove(), 560);
    };
    // The notch fades out of the way (and lets clicks through) when the agent works right under it.
    o.dodge = (x, y) => {
      if (!o.hud.classList.contains('on')) return;
      const b = o.hud.getBoundingClientRect();
      if (x >= b.left - 28 && x <= b.right + 28 && y >= b.top - 8 && y <= b.bottom + 28) {
        o.hud.classList.add('dodge');
        clearTimeout(o.dodgeTimer);
        o.dodgeTimer = setTimeout(() => o.hud.classList.remove('dodge'), 3200);
      }
    };
    // Modal <dialog>s and fullscreen elements sit in the top layer, above any z-index: join it after them.
    o.raise = () => {
      try {
        if (typeof o.host.showPopover !== 'function') return;
        const top = document.fullscreenElement || document.querySelector('dialog:modal');
        const open = o.host.matches(':popover-open');
        if (!top || (open && o.lastTop === top)) return;
        if (!o.host.hasAttribute('popover')) o.host.setAttribute('popover', 'manual');
        if (open) o.host.hidePopover();
        o.host.showPopover();
        o.lastTop = top;
      } catch {}
    };
    o.setTabMark = (mark) => {
      try {
        const strip = (s) => String(s || '').replace(/^(?:🟠|🟡|⏸)\s+/, '');
        if (mark) {
          if (o.origTitle === null) o.origTitle = strip(document.title);
          const clean = strip(document.title);
          if (!document.title.startsWith(mark + ' ')) document.title = mark + ' ' + clean;
        } else if (o.origTitle !== null) {
          document.title = strip(document.title);
          o.origTitle = null;
        }
      } catch {}
    };
    o.applyState = (st) => {
      const cls = st === 'approval' ? ' approval' : st === 'handoff' ? ' handoff' : st === 'paused' ? ' paused' : st === 'done' ? ' done' : '';
      const dodging = o.hud.classList.contains('dodge');
      o.glow.className = 'glow on' + cls;
      o.hud.className = 'hud on' + cls + (dodging ? ' dodge' : '');
      o.setTabMark(st === 'approval' || st === 'handoff' ? '🟡' : st === 'paused' ? '⏸' : '🟠');
    };
    o.quiet = () => {
      o.glow.className = 'glow';
      o.hud.className = 'hud';
      o.act.classList.remove('on');
      o.act.textContent = '';
      o.setTabMark(null);
    };
    o.cur.style.transform = `translate(${o.x}px,${o.y}px)`;
    const showNotice = (txt) => {
      if (!txt) return;
      o.fbNotice.textContent = txt;
      o.fbNotice.classList.add('on');
      clearTimeout(o.fbTimer);
      o.fbTimer = setTimeout(() => o.fbNotice.classList.remove('on'), 2200);
    };
    o.showNotice = showNotice;
    const submitFeedback = () => {
      const txt = fbIn.value.trim();
      if (!txt) return;
      fbIn.value = '';
      try {
        chrome.runtime.sendMessage({ type: 'feedback-from-page', run: o.run, text: txt, ts: Date.now() }, (resp) => {
          void chrome.runtime?.lastError;
          showNotice(resp?.ok ? 'Sent ✓' : 'Queued');
        });
      } catch {
        showNotice('Sent ✓');
      }
    };
    for (const evName of ['keydown', 'keyup', 'keypress', 'input']) {
      fbIn.addEventListener(evName, (e) => {
        e.stopPropagation();
        if (evName === 'keydown' && e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          submitFeedback();
        }
      });
    }
    fbSend.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      submitFeedback();
    });
    handoffBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        chrome.runtime.sendMessage({ type: 'handoff-done-from-page', run: o.run, ts: Date.now() }, () => {
          void chrome.runtime?.lastError;
        });
      } catch {}
    });
    pauseBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        Promise.resolve(chrome.runtime.sendMessage({ type: 'toggle-pause-from-page', run: o.run })).catch(() => {});
      } catch {}
    });
    stopBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        Promise.resolve(chrome.runtime.sendMessage({ type: 'stop-from-page', run: o.run })).catch(() => {});
      } catch {}
    });
  }
  const pos = (extra) => Object.assign({ fresh, x: Math.round(o.x), y: Math.round(o.y), on: o.cur.classList.contains('on'), shape: o.shape }, extra || {});

  // Screenshots: hide the border, notch, labels and highlights for a moment, but never the pointer itself
  // (it would blink on every step); the agent is told the pointer in the image is its own.
  if (op === 'shot-hide') {
    o.ui.classList.add('shot');
    o.tag.classList.add('shot');
    o.hl.classList.remove('on');
    for (const r of o.root.querySelectorAll('.rip')) r.remove();
    clearTimeout(o.shotTimer);
    o.shotTimer = setTimeout(() => {
      o.ui.classList.remove('shot');
      o.tag.classList.remove('shot');
    }, 4000);
    const info = pos();
    if (cmd.wait === false) return info;
    return new Promise((res) => {
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        res(info);
      };
      requestAnimationFrame(() => requestAnimationFrame(fin));
      setTimeout(fin, 120);
    });
  }
  if (op === 'shot-show') {
    clearTimeout(o.shotTimer);
    o.tag.classList.remove('shot');
    if (o.ui.classList.contains('shot')) {
      o.ui.classList.remove('shot');
      o.ui.classList.remove('fade');
      void o.ui.offsetWidth;
      o.ui.classList.add('fade');
      clearTimeout(o.fadeTimer);
      o.fadeTimer = setTimeout(() => o.ui.classList.remove('fade'), 300);
    }
    return pos();
  }
  if (op === 'where') return pos();
  if (op === 'hide') {
    o.host.style.visibility = 'hidden';
    return true;
  }
  o.host.style.visibility = 'visible';
  o.raise();
  if (!o.placed && cmd.home && Number.isFinite(cmd.home.x) && Number.isFinite(cmd.home.y)) {
    o.placed = true;
    o.place(Math.max(0, Math.min(innerWidth - 2, cmd.home.x)), Math.max(0, Math.min(innerHeight - 2, cmd.home.y)));
  }
  if (cmd.run) o.run = cmd.run;
  if (cmd.accent) o.setAccent(cmd.accent);
  if (cmd.agent) {
    o.agentName = String(cmd.agent).slice(0, 40);
    if (!o.tag.dataset.act) o.tag.textContent = o.agentName;
  }
  if (cmd.stopLabel) o.stopTxt.textContent = cmd.stopLabel;
  if (cmd.pauseLabel) o.pauseBtn.textContent = cmd.pauseLabel;
  if (cmd.feedbackPlaceholder) o.fbIn.placeholder = cmd.feedbackPlaceholder;
  if (cmd.feedbackSendLabel) o.fbSend.textContent = cmd.feedbackSendLabel;
  if (cmd.resumeLabel) o.handoffBtn.textContent = cmd.resumeLabel;
  if (cmd.feedbackNotice?.text && o.showNotice) o.showNotice(cmd.feedbackNotice.text);
  const hasObstacles = Array.isArray(cmd.obstacles) && cmd.obstacles.length > 0;
  if (cmd.handoffLabel && (cmd.state === 'handoff' || hasObstacles)) o.title.textContent = cmd.handoffLabel;
  else if (cmd.label) o.title.textContent = cmd.label;
  const live = (st) => !!st && st !== 'idle' && st !== 'done';

  if (op === 'show' || op === 'sync') {
    if (cmd.action !== undefined && (!cmd.softAction || !o.act.textContent)) {
      o.act.textContent = cmd.action || '';
      o.act.classList.toggle('on', !!cmd.action);
    }
    const st = cmd.state || (hasObstacles ? 'handoff' : '');
    if (live(st)) {
      o.active = true;
      o.state = st;
      o.applyState(st);
      o.life(false);
    }
    return pos();
  }
  if (op === 'start' || op === 'state') {
    clearTimeout(o.timer);
    if (cmd.state === 'idle' || cmd.state === 'done') {
      // Between tasks: nothing working here.
      o.active = false;
      o.state = '';
      o.quiet();
      o.cur.classList.remove('on');
      return pos();
    }
    o.active = true;
    o.state = cmd.state || (hasObstacles ? 'handoff' : 'running');
    o.applyState(o.state);
    if (cmd.action !== undefined && (!cmd.softAction || !o.act.textContent || /^\S+ \d+$/.test(o.act.textContent))) {
      o.act.textContent = cmd.action || '';
      o.act.classList.toggle('on', !!cmd.action);
    }
    o.life(false);
    return pos();
  }
  if (op === 'stop') {
    o.active = false;
    o.state = '';
    clearTimeout(o.timer);
    clearTimeout(o.curTimer);
    clearTimeout(o.hlTimer);
    o.hl.classList.remove('on');
    o.act.classList.remove('on');
    o.act.textContent = '';
    o.setTabMark(null);
    if (cmd.silent) {
      o.quiet();
      o.cur.classList.remove('on');
      return pos();
    }
    o.glow.className = 'glow on done';
    o.hud.className = 'hud on done';
    o.timer = setTimeout(() => {
      if (o.active) return;
      o.quiet();
      o.cur.classList.remove('on');
    }, 1800);
    return pos();
  }

  // Actions: keep the page in step with the run that owns this tab (a page that just loaded has no state yet).
  if (typeof cmd.active === 'boolean') {
    if (cmd.active && (!o.active || (live(cmd.state) && cmd.state !== o.state))) {
      o.active = true;
      o.state = cmd.state || 'running';
      o.applyState(o.state);
    } else if (!cmd.active && o.active) {
      o.active = false;
      o.state = '';
      o.quiet();
    }
  }
  if (cmd.action !== undefined && cmd.action) {
    o.act.textContent = cmd.action;
    o.act.classList.add('on');
  }
  if (cmd.rect && cmd.rect.width > 0 && cmd.rect.height > 0) {
    o.hl.style.left = Math.max(0, cmd.rect.left - 3) + 'px';
    o.hl.style.top = Math.max(0, cmd.rect.top - 3) + 'px';
    o.hl.style.width = cmd.rect.width + 6 + 'px';
    o.hl.style.height = cmd.rect.height + 6 + 'px';
    o.hl.classList.add('on');
    clearTimeout(o.hlTimer);
    o.hlTimer = setTimeout(() => o.hl.classList.remove('on'), 900);
  }
  if ('shape' in cmd) o.forceShape = cmd.shape || '';
  if (op === 'glide' || op === 'move' || op === 'click') {
    o.placed = true;
    const tx = Number(cmd.x) || 0;
    const ty = Number(cmd.y) || 0;
    const fx = o.x;
    const fy = o.y;
    const dist = Math.hypot(tx - fx, ty - fy);
    let dur = Number.isFinite(cmd.dur) && cmd.dur >= 0 ? cmd.dur : dist < 3 ? 0 : cmd.human === false ? 140 : Math.round(Math.max(200, Math.min(720, 130 + dist * 0.75)));
    if (Number.isFinite(cmd.minDur)) dur = Math.max(dur, cmd.minDur);
    o.cur.classList.add('on');
    if (cmd.action) o.setTag(cmd.action, Math.max(2600, dur + 1800));
    o.dodge(tx, ty);
    o.glide(fx, fy, tx, ty, dur, Number.isFinite(cmd.bend) ? cmd.bend : (Math.random() - 0.5) * 0.4);
    if (op === 'click') setTimeout(() => o.press(tx, ty), dur);
    o.life(true);
    return pos({ fx: Math.round(fx), fy: Math.round(fy), dur });
  }
  if (op === 'press') {
    const x = Number.isFinite(cmd.x) ? cmd.x : o.x;
    const y = Number.isFinite(cmd.y) ? cmd.y : o.y;
    o.cur.classList.add('on');
    o.dodge(x, y);
    o.press(x, y);
    o.life(true);
    return pos();
  }
  // 'pulse': the pointer stays where it is and says what the agent is doing (reading, typing, waiting…).
  if (cmd.action) o.setTag(cmd.action, cmd.tagMs || 2600);
  if ('shape' in cmd) o.setShape(o.forceShape || o.shapeAt(o.x, o.y));
  o.life(true);
  return pos();
}

let cursorPref = { at: 0, on: true };
async function cursorEnabled() {
  if (Date.now() - cursorPref.at > 4000) {
    const { settings } = await chrome.storage.local.get('settings').catch(() => ({}));
    cursorPref = { at: Date.now(), on: settings?.showCursor !== false };
  }
  return cursorPref.on;
}

async function syncOverlay(key, r, op = 'start', targetTabId = r?.tabId, silent = false) {
  if (!Number.isInteger(targetTabId) || !(await cursorEnabled())) return;
  try {
    const tab = await chrome.tabs.get(targetTabId);
    if (!tab?.url || RESTRICTED.test(tab.url)) return;
    const st = r?.state || 'running';
    const obs = Array.isArray(r?.obstacles) ? r.obstacles : [];
    const agent = r?.agentName || 'Omni';
    const base = r?.taskName ? `${agent} · ${r.taskName}` : agent;
    let label = base;
    if (op === 'stop' || st === 'done') label = `${base} · ${t('hud.done')}`;
    else if (st === 'approval') label = `${base} · ${t('hud.approval')}`;
    else if (st === 'handoff') label = `${base} · ${tr('hud.handoff', 'waiting for you')}`;
    else if (st === 'paused') label = `${base} · ${t('hud.paused')}`;
    else label = r?.taskName ? `${agent} · ${r.taskName}` : t('hud.workingBy', { agent });
    const stepText = r?.step > 0 && st === 'running' && op !== 'stop' ? t('hud.step', { n: r.step }) : undefined;
    const obsKinds = obs.map((x) => x.kind).join(', ');
    await inPage(targetTabId, pageOverlay, [
      {
        op,
        run: key,
        state: st,
        label,
        obstacles: obs,
        handoffLabel: obsKinds ? `${tr('hud.waitingForYou', 'Waiting for you')} · ${obsKinds}` : undefined,
        resumeLabel: tr('hud.doneResume', 'Done / Resume'),
        feedbackPlaceholder: tr('hud.feedbackPh', 'Guide agent…'),
        feedbackSendLabel: tr('btn.send', 'Send'),
        action: stepText,
        softAction: true,
        stopLabel: t('hud.stop'),
        pauseLabel: st === 'paused' ? t('hud.resume') : t('hud.pause'),
        silent,
        agent,
        accent: ACCENT_HEX[r?.color] || ACCENT_HEX.orange,
        home: lastPointer.get(targetTabId) || null,
      },
    ]);
  } catch {}
}

// What the page overlay needs to look right on its own: whose run owns the tab, its colour and state, and
// where the pointer was (so on a page that just loaded it shows up in the same place, not in the middle).
function overlayCtx(tabId) {
  const c = { home: lastPointer.get(tabId) || null };
  const hit = runForTab(tabId);
  if (hit) {
    const [key, r] = hit;
    c.run = key;
    c.agent = r.agentName || 'Omni';
    c.accent = ACCENT_HEX[r.color] || ACCENT_HEX.orange;
    c.active = isLive(r);
    c.state = r.state || 'running';
  }
  return c;
}

async function overlayCmd(tabId, cmd) {
  if (!Number.isInteger(tabId) || !(await cursorEnabled())) return null;
  const c = overlayCtx(tabId);
  let res = null;
  try {
    res = await inPage(tabId, pageOverlay, [{ ...c, ...cmd }]);
  } catch {
    return null;
  }
  if (!res || typeof res !== 'object') return null;
  // A page that just loaded got a bare overlay: fill in the notch (labels, buttons) for the run working here.
  if (res.fresh && c.run && c.active) {
    const r = runs.get(c.run);
    if (r) syncOverlay(c.run, r, 'state', tabId).catch(() => {});
  }
  return res;
}

// The pointer glides to (x, y) on its own, without real mouse events (for actions done by script).
async function showCursor(tabId, op, x, y, extra = {}) {
  return overlayCmd(tabId, { op, x, y, rect: extra.rect, action: extra.action, shape: extra.shape || '', human: await humanPace() });
}

// The pointer stays where it is and says what the agent is doing (reading, typing, waiting…).
function cursorPulse(tabId, action, extra = {}) {
  overlayCmd(tabId, { op: 'pulse', action, ...extra }).catch(() => {});
}

function pressVisual(tabId, x, y) {
  overlayCmd(tabId, { op: 'press', x, y }).catch(() => {});
}

// Screenshots leave out Omni's border, notch and labels but keep the pointer (hiding it would make it blink
// on every step; the agent is told it is its own). Returns where the pointer is, if it is shown.
async function overlayShotHide(tabId) {
  const res = await Promise.race([inPage(tabId, pageOverlay, [{ op: 'shot-hide' }]).catch(() => null), sleep(800).then(() => null)]);
  return res && typeof res === 'object' ? res : null;
}

function overlayShotShow(tabId) {
  inPage(tabId, pageOverlay, [{ op: 'shot-show' }]).catch(() => {});
}

const POINTER_NOTE = ' The white mouse pointer in the image is your own (Omni draws it where you last acted); it is not part of the page.';

// ---------------------------------------------------------------- coordinates

function toCss(tabId, coord) {
  if (!Array.isArray(coord) || coord.length < 2) throw new Error('coordinate must be [x, y].');
  const s = lastShot.get(tabId);
  const k = s ? s.cssW / s.imgW : 1;
  return { x: Math.round(coord[0] * k), y: Math.round(coord[1] * k) };
}

function normFrameUrl(u) {
  return String(u || '').split('#')[0].replace(/\/+$/, '');
}

async function resolveFrameOffsetCdp(tabId, frameUrl, frameSize) {
  await attach(tabId);
  await cdp(tabId, 'DOM.enable').catch(() => {});
  const { frameTree } = await cdp(tabId, 'Page.getFrameTree');
  const flat = [];
  const walkTree = (node, ancestors) => {
    if (!node?.frame) return;
    if (ancestors.length > 0) flat.push({ frame: node.frame, ancestors });
    for (const ch of node.childFrames || []) walkTree(ch, [...ancestors, ch.frame]);
  };
  for (const ch of frameTree?.childFrames || []) walkTree(ch, [ch.frame]);
  if (!flat.length) return { x: 0, y: 0 };

  const targetFull = String(frameUrl || '');
  const targetNorm = normFrameUrl(targetFull);
  let candidates = flat.filter((f) => f.frame.url === targetFull);
  if (!candidates.length && targetNorm) candidates = flat.filter((f) => normFrameUrl(f.frame.url) === targetNorm);
  if (!candidates.length) candidates = flat;

  let chosen = candidates[0];
  if (candidates.length > 1 && frameSize) {
    for (const cand of candidates) {
      try {
        const owner = await cdp(tabId, 'DOM.getFrameOwner', { frameId: cand.frame.id });
        const refParam = owner.backendNodeId ? { backendNodeId: owner.backendNodeId } : { nodeId: owner.nodeId };
        const { quads } = await cdp(tabId, 'DOM.getContentQuads', refParam).catch(() => ({ quads: [] }));
        const q = quads && quads[0];
        if (q && q.length >= 8) {
          const qw = Math.round(Math.abs(q[2] - q[0]));
          const qh = Math.round(Math.abs(q[5] - q[1]));
          if (Math.abs(qw - frameSize.w) <= 4 && Math.abs(qh - frameSize.h) <= 4) {
            chosen = cand;
            break;
          }
        }
      } catch {}
    }
  }

  // Scroll ancestor iframes top-down into view, then compute content box origin of the target iframe.
  let lastOwnerParam = null;
  for (const anc of chosen.ancestors) {
    try {
      const owner = await cdp(tabId, 'DOM.getFrameOwner', { frameId: anc.id });
      const refParam = owner.backendNodeId ? { backendNodeId: owner.backendNodeId } : { nodeId: owner.nodeId };
      lastOwnerParam = refParam;
      await cdp(tabId, 'DOM.scrollIntoViewIfNeeded', refParam).catch(() => {});
    } catch {}
  }
  if (!lastOwnerParam) return { x: 0, y: 0 };
  try {
    const { quads } = await cdp(tabId, 'DOM.getContentQuads', lastOwnerParam);
    if (quads && quads[0] && quads[0].length >= 2) {
      return { x: Math.round(quads[0][0]), y: Math.round(quads[0][1]) };
    }
  } catch {}
  try {
    const { model } = await cdp(tabId, 'DOM.getBoxModel', lastOwnerParam);
    if (model?.content && model.content.length >= 2) {
      return { x: Math.round(model.content[0]), y: Math.round(model.content[1]) };
    }
  } catch {}
  return { x: 0, y: 0 };
}

async function targetPoint(tab, input) {
  if (input.ref) {
    const entry = resolveRefEntry(tab.id, input.ref);
    let r;
    try {
      r = await inPage(tab.id, pageResolveRef, [entry.localRef, true], 'ISOLATED', entry.frameId);
    } catch (e) {
      if (/frame|not found|removed/i.test(String(e?.message || e))) {
        throw new Error(`Ref ${input.ref} not found or stale.${await staleRefHint(tab, input.ref)}`);
      }
      throw e;
    }
    if (!r) throw new Error(`Ref ${input.ref} not found or stale.${await staleRefHint(tab, input.ref)}`);
    if (r.error) {
      if (/not found or stale/.test(r.error)) throw new Error(`Ref ${input.ref} not found or stale.${await staleRefHint(tab, input.ref)}`);
      throw new Error(r.error.replace(entry.localRef, input.ref));
    }
    let ox = 0;
    let oy = 0;
    if (entry.frameId !== 0) {
      const off = r.sameOriginOffset || (await resolveFrameOffsetCdp(tab.id, entry.frameUrl, r.frameSize).catch(() => ({ x: 0, y: 0 })));
      ox = off.x || 0;
      oy = off.y || 0;
    }
    await sleep(60);
    return {
      ...r,
      frameX: r.x,
      frameY: r.y,
      x: r.x + ox,
      y: r.y + oy,
      rect: { ...r.rect, left: r.rect.left + ox, top: r.rect.top + oy },
      frameId: entry.frameId,
      localRef: entry.localRef,
    };
  }
  if (input.coordinate) {
    const p = toCss(tab.id, input.coordinate);
    return { ...p, frameX: p.x, frameY: p.y, frameId: 0, localRef: null };
  }
  throw new Error('Provide "ref" or "coordinate".');
}

// ---------------------------------------------------------------- screenshot

let lastCapture = 0;
// Runs in the page: visible, clickable elements in the viewport, registered in the same ref registry
// as read_page/find, so the label drawn on the screenshot can be passed directly as "ref".
function pageMarks(max) {
  const S = (window.__omni = window.__omni || { next: 1, byId: new Map(), byEl: new WeakMap() });
  const W = innerWidth;
  const H = innerHeight;
  const SEL =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,label[for],[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],' +
    '[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],' +
    '[role=slider],[role=spinbutton],[role=treeitem],[contenteditable=""],[contenteditable=true],[onclick],[jsaction],[tabindex]';
  const CONTROL = /^(A|BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY|LABEL)$/;
  const CONTROL_ROLE = /^(button|link|checkbox|radio|tab|menuitem|menuitemcheckbox|menuitemradio|option|switch|combobox|textbox|searchbox|slider|spinbutton|treeitem)$/;
  const isControl = (el) => CONTROL.test(el.tagName) || CONTROL_ROLE.test(el.getAttribute('role') || '') || (el.isContentEditable && el.hasAttribute('contenteditable'));
  const parentOf = (n) => n.parentElement || (n.parentNode instanceof ShadowRoot ? n.parentNode.host : null);
  const contains = (anc, node) => {
    for (let c = node, g = 0; c && g < 300; c = parentOf(c), g++) if (c === anc) return true;
    return false;
  };
  const deepHit = (x, y) => {
    let el = document.elementFromPoint(x, y);
    for (let g = 0; el && el.shadowRoot && g < 20; g++) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const cands = [];
  const visit = (root, depth) => {
    for (const el of root.querySelectorAll(SEL)) cands.push(el);
    if (depth < 5) for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
  };
  visit(document, 0);
  const vis = [];
  for (const el of cands) {
    if (vis.length >= 400) break;
    if (el.hasAttribute('tabindex') && el.tabIndex < 0 && !isControl(el) && !el.hasAttribute('onclick') && !el.hasAttribute('jsaction')) continue;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom <= 0 || r.right <= 0 || r.top >= H || r.left >= W) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || +cs.opacity < 0.05 || cs.pointerEvents === 'none') continue;
    const x1 = Math.max(0, r.left);
    const y1 = Math.max(0, r.top);
    const x2 = Math.min(W, r.right);
    const y2 = Math.min(H, r.bottom);
    const top = deepHit((x1 + x2) / 2, (y1 + y2) / 2);
    // Covered by something else (a modal, a sticky bar…): not clickable right now.
    if (top && top !== el && top.tagName !== 'OMNI-AGENT-OVERLAY' && !contains(el, top) && !contains(top, el)) continue;
    vis.push({ el, x: x1, y: y1, w: x2 - x1, h: y2 - y1, control: isControl(el) });
  }
  const byEl = new Map(vis.map((v) => [v.el, v]));
  const drop = new Set();
  for (const v of vis) {
    if (!v.control && v.w * v.h > 0.5 * W * H) drop.add(v.el); // page-size wrapper with a click handler
    for (let p = parentOf(v.el), g = 0; p && g < 80; p = parentOf(p), g++) {
      const pv = byEl.get(p);
      if (!pv) continue;
      if (pv.control) drop.add(v.el); // <span> inside <button>: the control is the target
      else drop.add(p); // clickable wrapper around real targets: label the targets
      break;
    }
  }
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const nameOf = (el) =>
    norm(
      el.getAttribute('aria-label') ||
        (el.getAttribute('aria-labelledby') || '').split(/\s+/).map((id) => (id && document.getElementById(id)?.innerText) || '').join(' ') ||
        (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)
          ? el.labels?.[0]?.innerText || el.placeholder || (/^(submit|button|reset)$/i.test(el.type) ? el.value : '') || el.title || el.name || ''
          : '') ||
        el.getAttribute('title') ||
        el.getAttribute('alt') ||
        el.querySelector?.('img[alt]')?.getAttribute('alt') ||
        el.innerText ||
        el.textContent,
    ).slice(0, 40);
  const IN_TYPES = { checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button', image: 'button', range: 'slider', search: 'searchbox', number: 'spinbutton', file: 'file input' };
  const roleOf = (el) =>
    el.getAttribute('role') ||
    { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button', LABEL: 'label' }[el.tagName] ||
    (el.tagName === 'INPUT' ? IN_TYPES[(el.type || 'text').toLowerCase()] || 'textbox' : el.isContentEditable ? 'textbox' : 'clickable');
  const out = [];
  for (const v of vis) {
    if (out.length >= max) break;
    if (drop.has(v.el)) continue;
    const el = v.el;
    let id = S.byEl.get(el);
    if (!id) {
      id = 'e' + S.next++;
      S.byEl.set(el, id);
    }
    S.byId.set(id, new WeakRef(el));
    const role = roleOf(el);
    let state = '';
    if (/^(checkbox|radio|switch)$/.test(role)) state = el.checked || el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked';
    else if (el.tagName === 'SELECT') state = `= "${norm(el.selectedOptions?.[0]?.text).slice(0, 30)}"`;
    out.push({ localRef: id, tag: el.tagName.toLowerCase(), role, name: nameOf(el), state, x: v.x, y: v.y, w: v.w, h: v.h });
  }
  return out;
}

function drawMarks(ctx2d, marks, k, imgW, imgH) {
  ctx2d.font = 'bold 11px sans-serif';
  ctx2d.textBaseline = 'top';
  for (const m of marks) {
    const x = Math.round(m.x * k);
    const y = Math.round(m.y * k);
    const w = Math.max(3, Math.round(m.w * k));
    const h = Math.max(3, Math.round(m.h * k));
    ctx2d.lineWidth = 1.5;
    ctx2d.strokeStyle = 'rgba(232,62,140,0.85)';
    ctx2d.strokeRect(x + 0.75, y + 0.75, w - 1.5, h - 1.5);
    const tw = Math.ceil(ctx2d.measureText(m.ref).width) + 6;
    const th = 14;
    // Top-right corner inside the box (usually padding) for normal-size targets, outside for tiny ones.
    let lx = x + w - tw;
    let ly = y;
    if (h < 22 || w < tw + 24) {
      lx = x + w - 2;
      ly = y - th + 2;
      if (ly < 0) ly = y + h - 2;
    }
    lx = Math.min(Math.max(0, lx), imgW - tw);
    ly = Math.min(Math.max(0, ly), imgH - th);
    ctx2d.fillStyle = 'rgba(232,62,140,0.92)';
    ctx2d.fillRect(lx, ly, tw, th);
    ctx2d.fillStyle = '#fff';
    ctx2d.fillText(m.ref, lx + 3, ly + 1.5);
  }
}

// Runs in the page: find elements that look like a stale ref's element (same tag/role and name).
function pageRefind(q) {
  const S = (window.__omni = window.__omni || { next: 1, byId: new Map(), byEl: new WeakMap() });
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const want = norm(q.name).replace(/…$/, '');
  if (!want) return [];
  const nameOf = (el) =>
    norm(
      el.getAttribute('aria-label') ||
        (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? el.labels?.[0]?.innerText || el.placeholder || el.value || el.title || el.name : '') ||
        el.getAttribute('title') ||
        el.getAttribute('alt') ||
        el.innerText ||
        el.textContent,
    ).slice(0, 200);
  const tag = String(q.tag || '').toUpperCase();
  const pool = tag ? document.getElementsByTagName(tag) : document.querySelectorAll('[role]');
  const out = [];
  for (const el of pool) {
    if (out.length >= 5) break;
    if (q.role && el.getAttribute('role') && el.getAttribute('role') !== q.role) continue;
    const n = nameOf(el);
    if (!(n === want || (want.length >= 12 && n.startsWith(want)))) continue;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    let id = S.byEl.get(el);
    if (!id) {
      id = 'e' + S.next++;
      S.byEl.set(el, id);
    }
    S.byId.set(id, new WeakRef(el));
    out.push({ localRef: id, tag: el.tagName.toLowerCase() });
  }
  return out;
}

// Runs in the page: where a ref's element is right now (same center formula as pageResolveRef).
function pageRefRect(ref) {
  const el = window.__omni?.byId.get(ref)?.deref();
  if (!el || !el.isConnected) return { error: 'stale' };
  const r = el.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2);
  const y = Math.round(r.top + r.height / 2);
  return { x, y, inView: x >= 0 && y >= 0 && x < innerWidth && y < innerHeight };
}

// Extra help for a stale ref: does the same element still exist under a new ref?
async function staleRefHint(tab, ref) {
  try {
    const entry = tabRefs.get(tab.id)?.byRef.get(ref);
    if (!entry?.name) return ' Call read_page or find again.';
    const found = await inPage(tab.id, pageRefind, [{ tag: entry.tag, role: entry.role, name: entry.name }], 'ISOLATED', entry.frameId);
    if (!Array.isArray(found)) return ' Call read_page or find again.';
    const label = `${entry.role || entry.tag || 'element'} "${entry.name}"`;
    if (!found.length) return ` No ${label} is on the page any more (it closed, or the page changed) — take a screenshot or call read_page.`;
    const refs = found.map((f) => allocUnifiedRef(tab.id, entry.frameId, f.localRef, { frameUrl: entry.frameUrl, tag: f.tag, role: entry.role, name: entry.name }));
    if (refs.length === 1) return ` The page re-rendered: the same ${label} is now ref "${refs[0]}". Check it is the one you mean, then use it.`;
    return ` The page re-rendered and ${refs.length} elements match ${label} (${refs.join(', ')}); call find or read_page to pick the right one.`;
  } catch {
    return ' Call read_page or find again.';
  }
}

// Right before pressing: the pointer took a moment to travel, and the user may have scrolled meanwhile.
// Ref targets are re-aimed; coordinate targets are refused if the page moved under them.
async function aimCheck(tab, input, p, ctx) {
  try {
    if (input.ref && p.localRef) {
      const r = await inPage(tab.id, pageRefRect, [p.localRef], 'ISOLATED', p.frameId || 0);
      if (!r || r.error) return {};
      if (r.inView && Math.abs(r.x - (p.frameX ?? p.x)) <= 4 && Math.abs(r.y - (p.frameY ?? p.y)) <= 4) return {};
      return { p: await targetPoint(tab, input), reaimed: true };
    }
    if (input.coordinate && ctx?.__watch?.tabId === tab.id) {
      const v = await inPage(tab.id, pageViewport);
      const dy = v.sy - ctx.__watch.sy;
      const dx = v.sx - ctx.__watch.sx;
      if (Math.abs(dy) > 8 || Math.abs(dx) > 8 || v.url !== ctx.__watch.url) {
        const how = v.url !== ctx.__watch.url ? 'navigated' : `scrolled by ${dy || dx}px`;
        return {
          abort: {
            content: [{ type: 'text', text: `[STALE COORDINATES] The click was NOT performed: the page ${how} while the pointer was moving to it (the user is probably scrolling), so it would hit something else. Take a new screenshot, or use a ref.` }],
            isError: true,
          },
        };
      }
    }
  } catch {}
  return {};
}

async function captureTab(tab, opts = {}) {
  if (tab.status === 'loading') {
    await waitForLoad(tab.id, 5000);
    tab = await chrome.tabs.get(tab.id).catch(() => tab);
  }
  assertNoDialog(tab.id);
  const { bg } = await workspacePrefs();
  let dataUrl;
  let shotCursor = null;
  if (!tab.active && bg) {
    // Background tab: capture through the debugger, without switching the user's tab.
    await attach(tab.id);
    await cdp(tab.id, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    await cdp(tab.id, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    assertNoDialog(tab.id);
    const hid = await overlayShotHide(tab.id);
    if (hid?.on) shotCursor = { x: hid.x, y: hid.y };
    try {
      // Flush layout and wake compositor frame (bounded by 80ms timeout if rAF is throttled).
      await Promise.race([
        inPage(tab.id, () => new Promise((r) => {
          void document.documentElement?.offsetHeight;
          requestAnimationFrame(() => requestAnimationFrame(r));
          setTimeout(r, 80);
        })).catch(() => {}),
        sleep(300),
      ]);
      const tryShot = async (fromSurface, timeoutMs) => {
        const res = await Promise.race([
          cdp(tab.id, 'Page.captureScreenshot', { format: 'jpeg', quality: 72, fromSurface }),
          sleep(timeoutMs).then(() => null),
        ]);
        return res?.data && res.data.length > 0 ? res.data : null;
      };
      let b64 = await tryShot(true, 3500).catch(() => null);
      if (!b64) {
        b64 = await tryShot(false, 3000).catch(() => null);
      }
      if (b64) {
        dataUrl = 'data:image/jpeg;base64,' + b64;
      } else {
        // Last-resort headless/evicted-surface fallback: briefly activate, capture, and restore previous active tab.
        assertNoDialog(tab.id);
        const [prevActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
        await chrome.tabs.update(tab.id, { active: true });
        try {
          await sleep(180);
          const wait = 550 - (Date.now() - lastCapture);
          if (wait > 0) await sleep(wait);
          lastCapture = Date.now();
          dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 72 });
        } finally {
          if (prevActive && prevActive.id !== tab.id) {
            await chrome.tabs.update(prevActive.id, { active: true }).catch(() => {});
          }
        }
      }
    } finally {
      overlayShotShow(tab.id);
    }
  } else {
    if (!tab.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(250);
    }
    const wait = 550 - (Date.now() - lastCapture); // Chrome limits captureVisibleTab to ~2/s
    if (wait > 0) await sleep(wait);
    lastCapture = Date.now();
    // Keep the border, notch and labels out of what the model sees (the pointer stays: see POINTER_NOTE).
    const hid = await overlayShotHide(tab.id);
    if (hid?.on) shotCursor = { x: hid.x, y: hid.y };
    try {
      dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 72 });
    } finally {
      overlayShotShow(tab.id);
    }
  }
  let css = null;
  try {
    const v = await Promise.race([inPage(tab.id, pageViewport), sleep(800).then(() => null)]);
    if (v) css = { w: v.w, h: v.h, sx: v.sx, sy: v.sy, url: v.url };
  } catch {}
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  const targetW = Math.min(css ? css.w : bmp.width, 1280);
  const scale = targetW / bmp.width;
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = new OffscreenCanvas(w, h);
  const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
  ctx2d.drawImage(bmp, 0, 0, w, h);
  // Brightness grid of the clean image (before labels): lets the next step tell what visibly changed.
  let thumb = null;
  try {
    thumb = gridOf(ctx2d.getImageData(0, 0, w, h).data, w, h);
  } catch {}
  let legend = '';
  if (opts.marks) {
    try {
      const marks = await Promise.race([inPage(tab.id, pageMarks, [opts.max || 60]), sleep(1200).then(() => null)]);
      if (Array.isArray(marks) && marks.length) {
        for (const m of marks) m.ref = allocUnifiedRef(tab.id, 0, m.localRef, { tag: m.tag, role: m.role, name: m.name });
        drawMarks(ctx2d, marks, w / (css ? css.w : bmp.width), w, h);
        legend =
          'Clickable elements are outlined in pink with their ref label. Pass the label as "ref" to click/type/hover/form_input — refs keep working after scrolling, coordinates do not:\n' +
          marks.map((m) => `${m.ref} ${m.role}${m.name ? ` "${m.name}"` : ''}${m.state ? ` ${m.state}` : ''}`).join('\n');
      }
    } catch {}
  }
  const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.72 });
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  const cssW = css ? css.w : bmp.width;
  const cssH = css ? css.h : bmp.height;
  // Remember what the model saw (scroll position + URL) so later coordinate actions can be checked against it.
  lastShot.set(tab.id, { imgW: w, imgH: h, cssW, cssH, sx: css?.sx ?? null, sy: css?.sy ?? null, url: css?.url || tab.url || '', at: Date.now(), thumb, cursor: shotCursor });
  return { data: btoa(bin), w, h, legend, thumb, cursor: shotCursor };
}

// ---------------------------------------------------------------- SPA settle & obstacles

async function waitForDomSettle(tabId, { quietMs = 150, maxMs = 1500 } = {}) {
  if (sessions.get(tabId)?.dialog) return { skipped: true };
  try {
    return await raceWithDialog(
      tabId,
      inPage(
        tabId,
        (qMs, mMs) =>
          new Promise((resolve) => {
            const target = document.body || document.documentElement;
            if (!target) return resolve({ settled: true, mutations: 0 });
            let count = 0;
            let idleTimer = null;
            let maxTimer = null;
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              obs.disconnect();
              clearTimeout(idleTimer);
              clearTimeout(maxTimer);
              resolve({ settled: true, mutations: count });
            };
            const obs = new MutationObserver((list) => {
              for (const m of list) {
                if (m.target?.tagName === 'OMNI-AGENT-OVERLAY') continue;
                count++;
              }
              if (count > 0) {
                clearTimeout(idleTimer);
                idleTimer = setTimeout(finish, qMs);
              }
            });
            obs.observe(target, { childList: true, subtree: true });
            idleTimer = setTimeout(() => {
              if (count === 0) finish();
            }, 40);
            maxTimer = setTimeout(finish, mMs);
          }),
        [quietMs, maxMs],
      ),
      { timeoutMs: maxMs + 300, throwOnDialog: false },
    );
  } catch {
    return { settled: false };
  }
}

async function detectObstacles(tabId, ctx) {
  if (sessions.get(tabId)?.dialog) return [];
  try {
    const frames = await inPage(tabId, pageDetectObstacles, [], 'ISOLATED', 'all');
    const seen = new Set();
    const obstacles = [];
    for (const f of frames || []) {
      for (const ob of f.result?.obstacles || []) {
        if (seen.has(ob.kind)) continue;
        seen.add(ob.kind);
        obstacles.push(ob);
      }
    }
    await updateRunObstacles(ctx, obstacles);
    return obstacles;
  } catch {
    return [];
  }
}

export async function inspectTabObstacles(tabId) {
  if (!Number.isInteger(tabId)) return { ok: false, restricted: false, closed: false, obstacles: [] };
  if (sessions.get(tabId)?.dialog) {
    return { ok: true, restricted: false, closed: false, obstacles: [{ kind: 'dialog', detail: 'JavaScript dialog open' }] };
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, restricted: false, closed: true, obstacles: [] };
  const base = { url: tab.url || '', title: tab.title || '', status: tab.status || '' };
  if (RESTRICTED.test(tab.url || '')) return { ok: false, restricted: true, closed: false, ...base, obstacles: [] };
  try {
    const frames = await inPage(tabId, pageDetectObstacles, [], 'ISOLATED', 'all');
    const seen = new Set();
    const obstacles = [];
    for (const f of frames || []) {
      for (const ob of f.result?.obstacles || []) {
        if (seen.has(ob.kind)) continue;
        seen.add(ob.kind);
        obstacles.push(ob);
      }
    }
    return { ok: true, restricted: false, closed: false, ...base, obstacles };
  } catch {
    return { ok: false, restricted: true, closed: false, ...base, obstacles: [] };
  }
}

function formatHandoffBanner(obstacles) {
  if (!obstacles || !obstacles.length) return '';
  const kinds = obstacles.map((o) => o.kind).join('|');
  const details = obstacles.map((o) => o.detail).join('; ');
  return `⚠️ HUMAN HANDOFF DETECTED (${kinds}): ${details}. Do NOT attempt to solve CAPTCHAs or enter credentials/OTPs. Tell the user what to complete in Chrome, then call wait_for_handoff so this session stays alive and resumes automatically.`;
}

async function checkRouteNote(tabId, beforeUrl) {
  if (sessions.get(tabId)?.dialog) return '';
  const t2 = await chrome.tabs.get(tabId).catch(() => null);
  const afterUrl = t2?.url || '';
  if (afterUrl && beforeUrl && afterUrl !== beforeUrl) {
    tabRefs.delete(tabId);
    return ` Route changed: ${beforeUrl} -> ${afterUrl} (call read_page for updated refs).`;
  }
  return '';
}

function rewriteFrameRefs(tabId, frameId, frameUrl, treeText, refsList) {
  if (!treeText) return '';
  const metaMap = new Map();
  for (const m of refsList || []) metaMap.set(m.localRef, m);
  return treeText.replace(/\[ref=__OMNI_REF_(e\d+)__\]/g, (_, localRef) => {
    const m = metaMap.get(localRef) || {};
    const uRef = allocUnifiedRef(tabId, frameId, localRef, { frameUrl, tag: m.tag, role: m.role, name: m.name });
    return `[ref=${uRef}]`;
  });
}

// ---------------------------------------------------------------- tool impls

const impl = {
  async read_page(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const mode = input.filter === 'interactive' ? 'interactive' : 'all';
    const maxChars = input.max_chars || 30000;
    const frames = await inPage(tab.id, pageReadTree, [{ mode, maxChars }], 'ISOLATED', 'all');
    const mainFrame = frames.find((f) => f.frameId === 0) || frames[0];
    if (!mainFrame) throw new Error('Could not read page frames.');
    const r = mainFrame.result;
    let mainTree = rewriteFrameRefs(tab.id, mainFrame.frameId, r.url, r.tree, r.refs);
    const subframes = frames.filter((f) => f.frameId !== mainFrame.frameId && f.result?.tree);
    const remainingBudget = () => Math.max(0, maxChars - mainTree.length);

    if (subframes.length) {
      const used = new Set();
      const lines = mainTree.split('\n');
      const outLines = [];
      for (const line of lines) {
        outLines.push(line);
        const m = line.match(/^(\s*)- iframe\b.*\bsrc=(\S+)/);
        if (m) {
          const indent = m[1] + '  ';
          const srcNorm = normFrameUrl(m[2]);
          const hit = subframes.find((sf) => !used.has(sf.frameId) && (normFrameUrl(sf.result.url) === srcNorm || srcNorm === 'about:srcdoc'));
          if (hit) {
            used.add(hit.frameId);
            const subTree = rewriteFrameRefs(tab.id, hit.frameId, hit.result.url, hit.result.tree, hit.result.refs);
            for (const sl of subTree.split('\n')) {
              if (sl) outLines.push(indent + sl);
            }
          }
        }
      }
      mainTree = outLines.join('\n');
      const extraSections = [];
      for (const sf of subframes) {
        if (used.has(sf.frameId)) continue;
        if (remainingBudget() < 120) break;
        const subTree = rewriteFrameRefs(tab.id, sf.frameId, sf.result.url, sf.result.tree, sf.result.refs);
        if (subTree.trim()) {
          extraSections.push(`\n--- IFRAME ${sf.result.url || '#' + sf.frameId} ---\n${subTree}`);
        }
      }
      if (extraSections.length) mainTree += extraSections.join('\n');
      if (mainTree.length > maxChars) mainTree = mainTree.slice(0, maxChars);
    }

    const obstacles = await detectObstacles(tab.id, ctx);
    const banner = formatHandoffBanner(obstacles);
    const head = `Tab ${tab.id} · ${r.title}\n${r.url}\nViewport ${r.viewport.width}x${r.viewport.height}, scrollY ${r.viewport.scrollY}/${r.viewport.scrollHeight}`;
    const body = `${banner ? banner + '\n\n' : ''}${mainTree || '(no elements found)'}${r.truncated || mainTree.length >= maxChars ? '\n\n[truncated — use find or filter "interactive"]' : ''}`;
    return text(`${head}\n\n${body}`);
  },

  async find(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const frames = await inPage(tab.id, pageReadTree, [{ mode: 'find', query: input.query, maxChars: 20000 }], 'ISOLATED', 'all');
    const matches = [];
    for (const f of frames) {
      if (!f.result?.tree) continue;
      const rewritten = rewriteFrameRefs(tab.id, f.frameId, f.result.url, f.result.tree, f.result.refs);
      for (const line of rewritten.split('\n')) {
        if (!line.trim()) continue;
        matches.push(f.frameId === 0 ? line : `${line}  (iframe ${normFrameUrl(f.result.url).slice(0, 60)})`);
        if (matches.length >= 25) break;
      }
      if (matches.length >= 25) break;
    }
    return text(matches.length ? `${matches.length} match(es) for "${input.query}":\n${matches.join('\n')}` : `No elements match "${input.query}". Try read_page or a screenshot.`);
  },

  async get_page_text(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const maxChars = input.max_chars || 40000;
    const frames = await inPage(tab.id, pageText, [maxChars], 'ISOLATED', 'all');
    const mainFrame = frames.find((f) => f.frameId === 0) || frames[0];
    if (!mainFrame) throw new Error('Could not read page text.');
    const r = mainFrame.result;
    let combined = r.text || '';
    const subtexts = frames
      .filter((f) => f.frameId !== mainFrame.frameId && (f.result?.text || '').trim().length >= 40)
      .map((f) => `\n\n--- IFRAME ${f.result.url || ''} ---\n${f.result.text.trim()}`);
    if (subtexts.length && (combined.length < 400 || subtexts.some((s) => s.length > 80))) {
      combined += subtexts.join('');
    }
    const truncated = r.truncated || combined.length > maxChars;
    return text(`${r.title}\n${r.url}\n\n${combined.slice(0, maxChars)}${truncated ? `\n\n[truncated: ${Math.max(r.total, combined.length)} chars total]` : ''}`);
  },

  async screenshot(input, ctx) {
    const tab = await resolveTab(input, ctx);
    const shot = await captureTab(tab, { marks: input.labels !== false });
    return {
      content: [
        { type: 'image', mediaType: 'image/jpeg', data: shot.data },
        { type: 'text', text: `Screenshot of tab ${tab.id} (${cleanTitle(tab.title)} — ${tab.url}), ${shot.w}x${shot.h}px. Use these pixel coordinates for click/hover/scroll.${shot.cursor ? POINTER_NOTE : ''}${shot.legend ? '\n' + shot.legend : ''}` },
      ],
    };
  },

  async click(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const beforeUrl = tab.url;
    let p = await targetPoint(tab, input);
    const button = input.button || 'left';
    const clickCount = Math.min(Math.max(input.click_count || 1, 1), 3);
    const modifiers = parseModifiers(input.modifiers);
    const clickVis = (pt) => ({ rect: pt.rect, action: pt.name ? `${t('tool.click')}: ${pt.name.slice(0, 28)}` : t('tool.click') });
    let reaimed = false;
    try {
      // Travel first, then check the target is still under the pointer, then press.
      await attach(tab.id);
      await moveTo(tab.id, p.x, p.y, modifiers, clickVis(p));
      const aim = await aimCheck(tab, input, p, ctx);
      if (aim.abort) return aim.abort;
      if (aim.p) {
        p = aim.p;
        reaimed = true;
        await moveTo(tab.id, p.x, p.y, modifiers, clickVis(p));
      }
      await trustedClick(tab.id, p.x, p.y, { button, clickCount, modifiers, moved: true });
    } catch (e) {
      if (sessions.get(tab.id)?.dialog) {
        const d = sessions.get(tab.id).dialog;
        return text(`Clicked${p.name ? ` "${p.name}"` : ''} at (${p.x}, ${p.y}). [DIALOG OPENED: ${d.type} "${d.message}". Call dialog({action:"accept"}) or dialog({action:"dismiss"}) first.]`);
      }
      // No debugger here (DevTools open, or another extension has it): click by script, and still show it.
      const g = await showCursor(tab.id, 'click', p.x, p.y, clickVis(p));
      if (g?.dur) await sleep(Math.min(720, g.dur + 60));
      const ok = await inPage(tab.id, pageFallbackClick, [p.localRef || null, p.frameX ?? p.x, p.frameY ?? p.y], 'ISOLATED', p.frameId || 0);
      if (!ok) throw e;
    }
    if (sessions.get(tab.id)?.dialog) {
      const d = sessions.get(tab.id).dialog;
      return text(`Clicked${p.name ? ` "${p.name}"` : ''} at (${p.x}, ${p.y}). [DIALOG OPENED: ${d.type} "${d.message}". Call dialog({action:"accept"}) or dialog({action:"dismiss"}) first.]`);
    }
    await waitForDomSettle(tab.id);
    if (sessions.get(tab.id)?.dialog) {
      const d = sessions.get(tab.id).dialog;
      return text(`Clicked${p.name ? ` "${p.name}"` : ''} at (${p.x}, ${p.y}). [DIALOG OPENED: ${d.type} "${d.message}". Call dialog({action:"accept"}) or dialog({action:"dismiss"}) first.]`);
    }
    const routeNote = await checkRouteNote(tab.id, beforeUrl);
    const label = p.name ? ` "${p.name}"` : '';
    const warn = p.obscuredBy ? ` Warning: target appeared covered by ${p.obscuredBy}. If the click did not work, call dismiss_popups or close that overlay first.` : '';
    const moved = reaimed ? ' (The page moved while the pointer was on its way — probably the user scrolling — so it re-aimed at the element before clicking.)' : '';
    return text(`Clicked${label} at (${p.x}, ${p.y})${clickCount > 1 ? ` x${clickCount}` : ''}.${moved}${warn}${routeNote}`);
  },

  async hover(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const p = await targetPoint(tab, input);
    await attach(tab.id);
    await moveTo(tab.id, p.x, p.y, 0, { rect: p.rect, action: p.name ? `${t('tool.hover')}: ${p.name.slice(0, 28)}` : t('tool.hover') });
    await sleep(250);
    return text(`Hovering at (${p.x}, ${p.y}).`);
  },

  async type(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    let targetFrameId = 0;
    if (input.ref) {
      const p = await targetPoint(tab, input);
      targetFrameId = p.frameId || 0;
      const vis = { rect: p.rect, action: `${t('tool.type')}: "${String(input.text || '').slice(0, 20)}"` };
      try {
        await trustedClick(tab.id, p.x, p.y, { vis });
      } catch {
        await showCursor(tab.id, 'click', p.x, p.y, vis);
      }
      const f = await inPage(tab.id, pageFocusRef, [p.localRef, !!input.clear], 'ISOLATED', targetFrameId);
      if (f?.error) throw new Error(/not found or stale/.test(f.error) ? `Ref ${input.ref} not found or stale.${await staleRefHint(tab, input.ref)}` : f.error.replace(p.localRef, input.ref));
    } else if (input.clear) {
      cursorPulse(tab.id, t('tool.type'));
      await attach(tab.id);
      await pressCombo(tab.id, 'ctrl+a');
    } else {
      cursorPulse(tab.id, t('tool.type'));
    }
    try {
      await attach(tab.id);
      await typeText(tab.id, input.text);
    } catch (e) {
      const ok = await inPage(tab.id, pageInsertTextFallback, [input.text], 'ISOLATED', targetFrameId);
      if (!ok) throw e;
    }
    return text(`Typed ${input.text.length} character(s).`);
  },

  async key(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const beforeUrl = tab.url;
    cursorPulse(tab.id, `${t('tool.key')}: ${input.keys}`);
    await attach(tab.id);
    const seq = String(input.keys).trim().split(/\s+/).filter(Boolean);
    const times = Math.min(Math.max(input.repeat || 1, 1), 50);
    for (let i = 0; i < times; i++) {
      for (const combo of seq) {
        try {
          await pressCombo(tab.id, combo);
        } catch (e) {
          if (sessions.get(tab.id)?.dialog) {
            const d = sessions.get(tab.id).dialog;
            return text(`Pressed ${seq.join(' ')}. [DIALOG OPENED: ${d.type} "${d.message}". Call dialog({action:"accept"}) or dialog({action:"dismiss"}) first.]`);
          }
          throw e;
        }
        if (sessions.get(tab.id)?.dialog) {
          const d = sessions.get(tab.id).dialog;
          return text(`Pressed ${seq.join(' ')}. [DIALOG OPENED: ${d.type} "${d.message}". Call dialog({action:"accept"}) or dialog({action:"dismiss"}) first.]`);
        }
        await sleep(40);
      }
    }
    await waitForDomSettle(tab.id);
    if (sessions.get(tab.id)?.dialog) {
      const d = sessions.get(tab.id).dialog;
      return text(`Pressed ${seq.join(' ')}. [DIALOG OPENED: ${d.type} "${d.message}". Call dialog({action:"accept"}) or dialog({action:"dismiss"}) first.]`);
    }
    const routeNote = await checkRouteNote(tab.id, beforeUrl);
    return text(`Pressed ${seq.join(' ')}${times > 1 ? ` x${times}` : ''}.${routeNote}`);
  },

  async form_input(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const beforeUrl = tab.url;
    const entry = resolveRefEntry(tab.id, input.ref);
    const at = await targetPoint(tab, { ref: input.ref }).catch(() => null);
    if (at && !at.error) {
      // The value is set by script, so only the pointer moves (no real mouse events that could open hover menus).
      await moveTo(tab.id, at.x, at.y, 0, { rect: at.rect, action: at.name ? `${t('tool.form_input')}: ${at.name.slice(0, 24)}` : t('tool.form_input'), visualOnly: true });
      pressVisual(tab.id, at.x, at.y);
    }
    const r = await inPage(tab.id, pageSetValue, [entry.localRef, input.value], 'ISOLATED', entry.frameId);
    if (r?.error) throw new Error(/not found or stale/.test(r.error) ? `Ref ${input.ref} not found or stale.${await staleRefHint(tab, input.ref)}` : r.error.replace(entry.localRef, input.ref));
    await waitForDomSettle(tab.id, { quietMs: 120, maxMs: 800 });
    const routeNote = await checkRouteNote(tab.id, beforeUrl);
    return text(`Set ${input.ref}${r?.set !== undefined ? ` to "${r.set}"` : ''}.${routeNote}`);
  },

  async scroll(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    if (input.ref && !input.direction) {
      const entry = resolveRefEntry(tab.id, input.ref);
      const r = await inPage(tab.id, pageResolveRef, [entry.localRef, true], 'ISOLATED', entry.frameId);
      if (r?.error) throw new Error(r.error.replace(entry.localRef, input.ref));
      return text(`Scrolled ${input.ref} into view.`);
    }
    const dir = input.direction || 'down';
    const ticks = Math.min(Math.max(input.amount || 5, 1), 30);
    const dx = dir === 'left' ? -100 * ticks : dir === 'right' ? 100 * ticks : 0;
    const dy = dir === 'up' ? -100 * ticks : dir === 'down' ? 100 * ticks : 0;
    let p;
    if (input.coordinate || input.ref) p = await targetPoint(tab, input);
    else {
      const v = await inPage(tab.id, pageViewport);
      p = { x: Math.round(v.w / 2), y: Math.round(v.h / 2), frameX: Math.round(v.w / 2), frameY: Math.round(v.h / 2), frameId: 0, localRef: null };
    }
    const fid = p.frameId || 0;
    const fx = p.frameX ?? p.x;
    const fy = p.frameY ?? p.y;
    const dirArrow = dir === 'up' ? '↑' : dir === 'down' ? '↓' : dir === 'left' ? '←' : '→';
    const scrollVis = { action: `${t('tool.scroll')} ${dirArrow}` };
    const before = await inPage(tab.id, pageScrollPos, [fx, fy, p.localRef], 'ISOLATED', fid).catch(() => null);
    let after = null;
    try {
      await attach(tab.id);
      await moveTo(tab.id, p.x, p.y, 0, scrollVis);
      const wheel = (ddx, ddy) => Promise.race([mouse(tab.id, 'mouseWheel', p.x, p.y, { deltaX: ddx, deltaY: ddy }).catch(() => {}), sleep(400)]);
      if (await humanPace()) {
        // Several wheel notches instead of one jump.
        const n = Math.min(ticks, 10);
        for (let i = 0; i < n; i++) {
          wheel(dx / n, dy / n);
          await sleep(rand(45, 90));
        }
      } else wheel(dx, dy);
      await sleep(160);
      after = await inPage(tab.id, pageScrollPos, [fx, fy, p.localRef], 'ISOLATED', fid).catch(() => null);
      if (before && after && before.cX === after.cX && before.cY === after.cY && before.winX === after.winX && before.winY === after.winY && before.canScroll) {
        await inPage(tab.id, pageScrollFallback, [dx, dy, fx, fy, p.localRef], 'ISOLATED', fid);
        await sleep(150);
        after = await inPage(tab.id, pageScrollPos, [fx, fy, p.localRef], 'ISOLATED', fid).catch(() => null);
      }
    } catch {
      showCursor(tab.id, 'move', p.x, p.y, scrollVis).catch(() => {});
      await inPage(tab.id, pageScrollFallback, [dx, dy, fx, fy, p.localRef], 'ISOLATED', fid).catch(() => null);
      await sleep(150);
      after = await inPage(tab.id, pageScrollPos, [fx, fy, p.localRef], 'ISOLATED', fid).catch(() => null);
    }
    const changed = before && after ? before.cX !== after.cX || before.cY !== after.cY || before.winX !== after.winX || before.winY !== after.winY : true;
    const metrics = after ? ` scrollTop=${after.cY}/${after.cScrollHeight}, atBottom=${after.cAtBottom}, changed=${changed}.` : '';
    return text(`Scrolled ${dir} by ${ticks}.${metrics}`);
  },

  async navigate(input, ctx) {
    const tab = await resolveTab(input, ctx);
    const beforeUrl = tab.url;
    const u = String(input.url || '').trim();
    const targetUrl = ['back', 'forward', 'reload'].includes(u) ? tab.url || '' : (/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : 'https://' + u);
    if (targetUrl && !RESTRICTED.test(targetUrl)) {
      await attach(tab.id).catch(() => {});
    }
    if (u === 'back') await chrome.tabs.goBack(tab.id);
    else if (u === 'forward') await chrome.tabs.goForward(tab.id);
    else if (u === 'reload') await chrome.tabs.reload(tab.id);
    else {
      if (/^javascript:/i.test(targetUrl)) throw new Error('javascript: URLs are not allowed; use the javascript tool.');
      await chrome.tabs.update(tab.id, { url: targetUrl });
    }
    tabRefs.delete(tab.id);
    await sleep(150);
    const loadRes = await waitForLoad(tab.id);
    if (loadRes?.dialogOpened || sessions.get(tab.id)?.dialog) {
      const d = loadRes?.dialogOpened || sessions.get(tab.id).dialog;
      return text(`Navigation opened a ${d.type} dialog: "${d.message}". Call dialog({action:"accept"}) or dialog({action:"dismiss"}) first.`);
    }
    const t = await chrome.tabs.get(tab.id);
    if (t.url && !RESTRICTED.test(t.url)) {
      await waitForDomSettle(tab.id, { quietMs: 150, maxMs: 1000 });
      const obstacles = await detectObstacles(tab.id, ctx);
      const banner = formatHandoffBanner(obstacles);
      const routeNote = beforeUrl && t.url !== beforeUrl && ['back', 'forward'].includes(u) ? `\nRoute changed: ${beforeUrl} -> ${t.url}` : '';
      return text(`Now at: ${cleanTitle(t.title)}\n${t.url}${routeNote}${banner ? '\n\n' + banner : ''}`);
    }
    return text(`Now at: ${cleanTitle(t.title)}\n${t.url}`);
  },

  async tabs_list(_input, ctx) {
    await loadRuns();
    const myRun = ctx?.run ? runs.get(ctx.run) : null;
    const mine = myRun?.tabId;
    const myTabs = myRun ? runTabs(myRun) : [];
    const tabs = await chrome.tabs.query({ windowType: 'normal' });
    const groupMap = new Map();
    if (chrome.tabGroups) {
      const groups = await chrome.tabGroups.query({}).catch(() => []);
      for (const g of groups) groupMap.set(g.id, g);
    }
    const lines = tabs.map((t) => {
      const g = t.groupId !== -1 ? groupMap.get(t.groupId) : null;
      const flags = [
        g ? `group:"${g.title || '#' + g.id}"` : '',
        t.pinned ? 'pinned' : '',
        t.mutedInfo?.muted ? 'muted' : '',
        t.audible ? 'audible' : '',
      ].filter(Boolean);
      const extra = flags.length ? ` (${flags.join(', ')})` : '';
      const mark = t.id === mine ? '>' : myTabs.includes(t.id) ? '+' : t.active ? '*' : ' ';
      const seen = t.active && t.id !== mine && myTabs.includes(t.id) ? ' (the user is looking at it)' : t.active && t.id === mine ? ' (the user is looking at it)' : '';
      return `${mark} ${t.id}  [win ${t.windowId}]${extra}${seen}  ${String(t.title || '(untitled)').replace(/^(?:🟠|🟡|⏸)\s+/, '')} — ${t.url}`;
    });
    const legend = mine !== undefined
      ? '\n\n> = your working tab (tools act on it by default), + = your other tabs (pass their tabId to act there), * = the tab the user is looking at'
      : '';
    return text((lines.join('\n') || 'No tabs.') + legend);
  },

  async tabs_create(input, ctx) {
    await loadRuns();
    let r = ctx?.run ? runs.get(ctx.run) : null;
    const lazy = !r && !!ctx?.run && ctx.source === 'mcp';
    const background = (!!r || lazy) && (await workspacePrefs()).bg;
    const targetUrl = input.url ? (/^[a-z][a-z0-9+.-]*:/i.test(input.url) ? input.url : 'https://' + input.url) : '';
    const taskName = formatTaskName(input.task);
    const taskKey = taskKeyOf(taskName);

    // If a task name is given, switch/bind the run to that task-specific group.
    if (taskKey) {
      if (r && r.taskKey !== taskKey) {
        r.taskKey = taskKey;
        r.taskName = taskName;
        r.color = pickTaskColor(taskKey);
        r.groupId = tasks.get(taskKey)?.groupId ?? null;
        r.ownGroup = r.groupId != null ? ourGroups.has(r.groupId) : false;
      }
    }

    // Deduplication: if a tab already exists for this task or URL, reuse it instead of opening a new tab on top of it!
    if (!input.force_new) {
      let reused = null;
      let reason = '';
      if (taskKey) {
        const hit = await findExistingTaskTab(taskKey, taskName);
        if (hit) {
          reused = hit.tab;
          reason = `task "${taskName}"`;
          if (r && hit.groupId != null) {
            r.groupId = hit.groupId;
            r.ownGroup = ourGroups.has(hit.groupId) || r.ownGroup;
          }
        }
      }
      if (!reused && targetUrl) {
        const hit = await findExistingUrlTab(targetUrl, r?.groupId ?? null);
        if (hit) {
          reused = hit;
          reason = 'matching URL';
        }
      }
      if (!reused && targetUrl && r) {
        const cur = await chrome.tabs.get(r.tabId).catch(() => null);
        if (cur && isBlankTab(cur)) {
          reused = cur;
          reason = 'blank working tab';
        }
      }
      if (reused) {
        if (targetUrl && normalizeUrl(reused.url || reused.pendingUrl) !== normalizeUrl(targetUrl)) {
          await chrome.tabs.update(reused.id, { url: targetUrl });
          await waitForLoad(reused.id);
        }
        if (lazy) {
          await beginRun(ctx.run, { tabId: reused.id, mcp: true, task: taskName, agentName: ctx.agentName || '' });
          r = runs.get(ctx.run);
        } else if (r) {
          r.tabId = reused.id;
          addRunTab(r, reused.id);
          r.lastUsed = Date.now();
          await joinGroup(r, reused.id);
          await paintGroup(r);
          rememberTask(r);
          saveRuns();
          announce(ctx.run, r);
          syncOverlay(ctx.run, r, 'start', reused.id).catch(() => {});
        }
        const fresh = await chrome.tabs.get(reused.id);
        return text(`Reused existing tab ${fresh.id} (${reason}, no duplicate tab opened): ${cleanTitle(fresh.title)} ${fresh.url || ''}. It is now your working tab.`);
      }
    }

    const opts = { active: !background };
    if (targetUrl) opts.url = targetUrl;
    const cur = r ? await chrome.tabs.get(r.tabId).catch(() => null) : null;
    if (cur) {
      opts.windowId = cur.windowId;
      opts.index = cur.index + 1;
    } else if (Number.isInteger(ctx?.windowId)) opts.windowId = ctx.windowId;
    const t = await chrome.tabs.create(opts);
    if (lazy) {
      await beginRun(ctx.run, { tabId: t.id, mcp: true, task: taskName, agentName: ctx.agentName || '' });
      r = runs.get(ctx.run);
    } else if (r) {
      r.tabId = t.id;
      addRunTab(r, t.id);
      r.lastUsed = Date.now();
      await joinGroup(r, t.id);
      await paintGroup(r);
      rememberTask(r);
      saveRuns();
      announce(ctx.run, r);
    }
    if (targetUrl) await waitForLoad(t.id);
    if (r) syncOverlay(ctx.run, r, 'start', t.id).catch(() => {});
    const fresh = await chrome.tabs.get(t.id);
    const others = r ? runTabs(r).filter((x) => x !== t.id) : [];
    const note = r
      ? ` It is now your working tab${background ? ' (opened in the background, in your tab group; the user keeps their own tab)' : ''}.` +
        (others.length ? ` Your other tab(s) ${others.join(', ')} stay open and yours: pass tabId to act there, or tabs_switch back.` : '')
      : '';
    return text(`Opened tab ${t.id}: ${cleanTitle(fresh.title)} ${fresh.url || fresh.pendingUrl || ''}.${note}`);
  },

  async tabs_switch(input, ctx) {
    await loadRuns();
    let r = ctx?.run ? runs.get(ctx.run) : null;
    const taskName = formatTaskName(input.task);
    const taskKey = taskKeyOf(taskName);
    if (!r && ctx?.run && ctx.source === 'mcp') {
      await beginRun(ctx.run, { tabId: input.tabId, mcp: true, task: taskName, agentName: ctx.agentName || '' });
      r = runs.get(ctx.run);
    }
    if (r && taskKey && r.taskKey !== taskKey) {
      r.taskKey = taskKey;
      r.taskName = taskName;
      r.color = pickTaskColor(taskKey);
      r.groupId = tasks.get(taskKey)?.groupId ?? null;
      r.ownGroup = r.groupId != null ? ourGroups.has(r.groupId) : false;
    }
    if (r && (await workspacePrefs()).bg) {
      const tab = await chrome.tabs.get(input.tabId).catch(() => null);
      if (!tab) throw new Error(`Tab ${input.tabId} not found. Use tabs_list.`);
      r.tabId = tab.id;
      addRunTab(r, tab.id);
      r.lastUsed = Date.now();
      await joinGroup(r, tab.id);
      await paintGroup(r);
      rememberTask(r);
      saveRuns();
      announce(ctx.run, r);
      syncOverlay(ctx.run, r, 'start', tab.id).catch(() => {});
      const title = String(tab.title || '').replace(/^(?:🟠|🟡|⏸)\s+/, '');
      return text(`Now working in tab ${tab.id}: ${title} — ${tab.url} (in the background; the user's view is unchanged).`);
    }
    const tab = await chrome.tabs.update(input.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    if (r) {
      r.tabId = tab.id;
      addRunTab(r, tab.id);
      await joinGroup(r, tab.id);
      await paintGroup(r);
      rememberTask(r);
      saveRuns();
      announce(ctx.run, r);
      syncOverlay(ctx.run, r, 'start', tab.id).catch(() => {});
    }
    return text(`Switched to tab ${tab.id}: ${String(tab.title || '').replace(/^(?:🟠|🟡|⏸)\s+/, '')} — ${tab.url}`);
  },

  async tabs_close(input) {
    await chrome.tabs.remove(input.tabId);
    return text(`Closed tab ${input.tabId}.`);
  },

  async tab_manage(input, ctx) {
    const tab = await resolveTab(input, ctx);
    switch (input.action) {
      case 'pin':
        await chrome.tabs.update(tab.id, { pinned: true });
        return text(`Pinned tab ${tab.id}.`);
      case 'unpin':
        await chrome.tabs.update(tab.id, { pinned: false });
        return text(`Unpinned tab ${tab.id}.`);
      case 'mute':
        await chrome.tabs.update(tab.id, { muted: true });
        return text(`Muted tab ${tab.id}.`);
      case 'unmute':
        await chrome.tabs.update(tab.id, { muted: false });
        return text(`Unmuted tab ${tab.id}.`);
      case 'duplicate': {
        const dup = await chrome.tabs.duplicate(tab.id);
        return text(`Duplicated tab ${tab.id} -> new tab ${dup.id}.`);
      }
      case 'reload':
        await chrome.tabs.reload(tab.id, { bypassCache: !!input.bypassCache });
        await waitForLoad(tab.id);
        return text(`Reloaded tab ${tab.id}${input.bypassCache ? ' (bypassing cache)' : ''}.`);
      case 'move': {
        const opts = { index: Number.isInteger(input.index) ? input.index : -1 };
        if (Number.isInteger(input.windowId)) opts.windowId = input.windowId;
        const moved = await chrome.tabs.move(tab.id, opts);
        return text(`Moved tab ${tab.id} to window ${moved.windowId}, index ${moved.index}.`);
      }
      case 'zoom': {
        const z = Math.min(Math.max(Number(input.zoomFactor) || 1, 0.25), 5);
        await chrome.tabs.setZoom(tab.id, z);
        return text(`Set zoom of tab ${tab.id} to ${Math.round(z * 100)}%.`);
      }
      case 'print_pdf': {
        assertScriptable(tab);
        await attach(tab.id);
        const pdf = await cdp(tab.id, 'Page.printToPDF', { printBackground: true });
        const bytes = Math.round((pdf.data?.length || 0) * 0.75);
        return text(`Generated PDF of tab ${tab.id} (${bytes} bytes, base64 length ${pdf.data?.length || 0}).`);
      }
      default:
        throw new Error(`Unknown tab_manage action "${input.action}".`);
    }
  },

  async tab_groups(input, ctx) {
    if (!chrome.tabGroups) throw new Error('Tab groups API is not available.');
    await loadRuns();
    switch (input.action) {
      case 'list': {
        const groups = await chrome.tabGroups.query({});
        if (!groups.length) return text('No tab groups.');
        const lines = [];
        for (const g of groups) {
          const gTabs = await chrome.tabs.query({ groupId: g.id });
          lines.push(`Group ${g.id} [win ${g.windowId}] "${g.title || '(untitled)'}" color=${g.color} collapsed=${g.collapsed} tabs=[${gTabs.map((t) => t.id).join(', ')}]`);
        }
        return text(lines.join('\n'));
      }
      case 'create': {
        let tabIds = Array.isArray(input.tabIds) && input.tabIds.length ? input.tabIds : null;
        if (!tabIds) {
          const tab = await resolveTab(input, ctx);
          tabIds = [tab.id];
        }
        const firstTab = await chrome.tabs.get(tabIds[0]);
        const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId: firstTab.windowId } });
        const upd = {};
        if (input.title !== undefined) upd.title = String(input.title);
        if (input.color) upd.color = input.color;
        if (typeof input.collapsed === 'boolean') upd.collapsed = input.collapsed;
        if (Object.keys(upd).length) await chrome.tabGroups.update(groupId, upd);
        ourGroups.add(groupId);
        if (input.title) {
          const tk = taskKeyOf(input.title);
          groupTasks.set(groupId, { taskKey: tk, taskName: formatTaskName(input.title), color: input.color || pickTaskColor(tk) });
        }
        saveRuns();
        return text(`Created tab group ${groupId}${input.title ? ` "${input.title}"` : ''} with tabs [${tabIds.join(', ')}].`);
      }
      case 'update': {
        let groupId = input.groupId;
        if (!Number.isInteger(groupId) && ctx?.run) groupId = runs.get(ctx.run)?.groupId;
        if (!Number.isInteger(groupId)) throw new Error('groupId is required.');
        const upd = {};
        if (input.title !== undefined) upd.title = String(input.title);
        if (input.color) upd.color = input.color;
        if (typeof input.collapsed === 'boolean') upd.collapsed = input.collapsed;
        const g = await chrome.tabGroups.update(groupId, upd);
        return text(`Updated group ${g.id}: "${g.title}" (${g.color}, collapsed=${g.collapsed}).`);
      }
      case 'ungroup': {
        let tabIds = Array.isArray(input.tabIds) && input.tabIds.length ? input.tabIds : null;
        if (!tabIds && Number.isInteger(input.groupId)) {
          tabIds = (await chrome.tabs.query({ groupId: input.groupId })).map((t) => t.id);
        }
        if (!tabIds || !tabIds.length) throw new Error('Provide tabIds or groupId to ungroup.');
        await chrome.tabs.ungroup(tabIds);
        return text(`Ungrouped tabs [${tabIds.join(', ')}].`);
      }
      case 'set_task': {
        const taskName = formatTaskName(input.title);
        if (!taskName) throw new Error('title (task name) is required.');
        const taskKey = taskKeyOf(taskName);
        let r = ctx?.run ? runs.get(ctx.run) : null;
        if (!r && ctx?.run) {
          await beginRun(ctx.run, { windowId: ctx.windowId, mcp: ctx.source === 'mcp', task: taskName });
          r = runs.get(ctx.run);
        } else if (r) {
          r.taskName = taskName;
          r.taskKey = taskKey;
          r.color = input.color || pickTaskColor(taskKey);
          await joinGroup(r, r.tabId);
          await paintGroup(r);
          rememberTask(r);
          saveRuns();
          announce(ctx.run, r);
        }
        return text(`Task group set to "${taskName}" (group ${r?.groupId ?? 'none'}, tab ${r?.tabId ?? 'none'}).`);
      }
      default:
        throw new Error(`Unknown tab_groups action "${input.action}".`);
    }
  },

  async windows(input) {
    switch (input.action) {
      case 'list': {
        const wins = await chrome.windows.getAll({ populate: true });
        return text(
          wins
            .map((w) => `Window ${w.id} [${w.type}, ${w.state}${w.incognito ? ', incognito' : ''}${w.focused ? ', focused' : ''}] ${w.width}x${w.height} (${(w.tabs || []).length} tabs)`)
            .join('\n') || 'No windows.',
        );
      }
      case 'create': {
        const opts = { incognito: !!input.incognito };
        if (input.url) opts.url = /^[a-z][a-z0-9+.-]*:/i.test(input.url) ? input.url : 'https://' + input.url;
        if (input.state) opts.state = input.state;
        if (Number.isInteger(input.width)) opts.width = input.width;
        if (Number.isInteger(input.height)) opts.height = input.height;
        if (Number.isInteger(input.left)) opts.left = input.left;
        if (Number.isInteger(input.top)) opts.top = input.top;
        const w = await chrome.windows.create(opts);
        return text(`Created window ${w.id} (${w.state}${w.incognito ? ', incognito' : ''}).`);
      }
      case 'focus': {
        const id = Number.isInteger(input.windowId) ? input.windowId : (await chrome.windows.getLastFocused()).id;
        await chrome.windows.update(id, { focused: true });
        return text(`Focused window ${id}.`);
      }
      case 'update': {
        const id = Number.isInteger(input.windowId) ? input.windowId : (await chrome.windows.getLastFocused()).id;
        const upd = {};
        if (input.state) upd.state = input.state;
        if (Number.isInteger(input.width)) upd.width = input.width;
        if (Number.isInteger(input.height)) upd.height = input.height;
        if (Number.isInteger(input.left)) upd.left = input.left;
        if (Number.isInteger(input.top)) upd.top = input.top;
        const w = await chrome.windows.update(id, upd);
        return text(`Updated window ${w.id} (${w.state}, ${w.width}x${w.height}).`);
      }
      case 'close': {
        if (!Number.isInteger(input.windowId)) throw new Error('windowId is required.');
        await chrome.windows.remove(input.windowId);
        return text(`Closed window ${input.windowId}.`);
      }
      default:
        throw new Error(`Unknown windows action "${input.action}".`);
    }
  },

  async bookmarks(input) {
    if (!chrome.bookmarks) throw new Error('Bookmarks API is not available.');
    const limit = Math.min(Math.max(Number(input.limit) || 30, 1), 200);
    switch (input.action) {
      case 'search': {
        const items = await chrome.bookmarks.search(input.query || '');
        return text(
          items
            .slice(0, limit)
            .map((b) => `[${b.id}] ${b.title || '(untitled)'}${b.url ? ' — ' + b.url : ' (folder)'}`)
            .join('\n') || 'No matching bookmarks.',
        );
      }
      case 'recent': {
        const items = await chrome.bookmarks.getRecent(limit);
        return text(items.map((b) => `[${b.id}] ${b.title || '(untitled)'} — ${b.url || ''}`).join('\n') || 'No recent bookmarks.');
      }
      case 'tree': {
        const tree = await chrome.bookmarks.getTree();
        const out = [];
        const walk = (nodes, depth) => {
          for (const n of nodes) {
            if (out.length >= limit) return;
            if (n.title || n.url) out.push(`${'  '.repeat(depth)}[${n.id}] ${n.title || '(untitled)'}${n.url ? ' — ' + n.url : '/'}`);
            if (n.children) walk(n.children, depth + 1);
          }
        };
        walk(tree, 0);
        return text(out.join('\n') || 'No bookmarks.');
      }
      case 'create': {
        const opts = { title: input.title || input.url || 'Bookmark' };
        if (input.parentId) opts.parentId = String(input.parentId);
        if (input.url) opts.url = /^[a-z][a-z0-9+.-]*:/i.test(input.url) ? input.url : 'https://' + input.url;
        const b = await chrome.bookmarks.create(opts);
        return text(`Created bookmark [${b.id}] "${b.title}"${b.url ? ' — ' + b.url : ' (folder)'}.`);
      }
      case 'update': {
        if (!input.id) throw new Error('id is required.');
        const ch = {};
        if (input.title !== undefined) ch.title = input.title;
        if (input.url !== undefined) ch.url = input.url;
        const b = await chrome.bookmarks.update(String(input.id), ch);
        return text(`Updated bookmark [${b.id}] "${b.title}" — ${b.url || ''}.`);
      }
      case 'remove': {
        if (!input.id) throw new Error('id is required.');
        await chrome.bookmarks.removeTree(String(input.id));
        return text(`Removed bookmark [${input.id}].`);
      }
      default:
        throw new Error(`Unknown bookmarks action "${input.action}".`);
    }
  },

  async history(input) {
    switch (input.action) {
      case 'search': {
        if (!chrome.history) throw new Error('History API is not available.');
        const days = Number(input.days) > 0 ? Number(input.days) : 30;
        const items = await chrome.history.search({
          text: input.query || '',
          maxResults: Math.min(Math.max(Number(input.maxResults) || 30, 1), 200),
          startTime: Date.now() - days * 86400000,
        });
        return text(
          items
            .map((h) => `${new Date(h.lastVisitTime || 0).toLocaleString()}  (${h.visitCount || 1}x)  ${h.title || '(untitled)'} — ${h.url}`)
            .join('\n') || 'No matching history items.',
        );
      }
      case 'top_sites': {
        if (!chrome.topSites) throw new Error('TopSites API is not available.');
        const sites = await chrome.topSites.get();
        return text(sites.map((s, i) => `${i + 1}. ${s.title || '(untitled)'} — ${s.url}`).join('\n') || 'No top sites.');
      }
      case 'delete_url': {
        if (!chrome.history) throw new Error('History API is not available.');
        if (!input.url) throw new Error('url is required.');
        await chrome.history.deleteUrl({ url: input.url });
        return text(`Deleted ${input.url} from history.`);
      }
      default:
        throw new Error(`Unknown history action "${input.action}".`);
    }
  },

  async downloads(input) {
    if (!chrome.downloads) throw new Error('Downloads API is not available.');
    switch (input.action) {
      case 'list': {
        const q = { limit: Math.min(Math.max(Number(input.limit) || 20, 1), 100), orderBy: ['-startTime'] };
        if (input.query) q.query = [input.query];
        const items = await chrome.downloads.search(q);
        return text(
          items
            .map((d) => `[${d.id}] ${d.state}  ${d.filename || d.url}  (${d.bytesReceived}/${d.totalBytes || '?'} bytes)`)
            .join('\n') || 'No downloads.',
        );
      }
      case 'download': {
        if (!input.url) throw new Error('url is required.');
        const opts = { url: input.url };
        if (input.filename) opts.filename = input.filename;
        const id = await chrome.downloads.download(opts);
        return text(`Started download [${id}] from ${input.url}.`);
      }
      case 'pause':
        await chrome.downloads.pause(input.downloadId);
        return text(`Paused download [${input.downloadId}].`);
      case 'resume':
        await chrome.downloads.resume(input.downloadId);
        return text(`Resumed download [${input.downloadId}].`);
      case 'cancel':
        await chrome.downloads.cancel(input.downloadId);
        return text(`Cancelled download [${input.downloadId}].`);
      case 'open':
        await chrome.downloads.open(input.downloadId);
        return text(`Opened download [${input.downloadId}].`);
      case 'show':
        chrome.downloads.show(input.downloadId);
        return text(`Revealed download [${input.downloadId}] in folder.`);
      default:
        throw new Error(`Unknown downloads action "${input.action}".`);
    }
  },

  async sessions(input) {
    if (!chrome.sessions) throw new Error('Sessions API is not available.');
    switch (input.action) {
      case 'recent': {
        const list = await chrome.sessions.getRecentlyClosed({ maxResults: Math.min(Math.max(Number(input.limit) || 15, 1), 25) });
        return text(
          list
            .map((s) => {
              if (s.tab) return `[${s.tab.sessionId}] Tab: ${s.tab.title || '(untitled)'} — ${s.tab.url}`;
              if (s.window) return `[${s.window.sessionId}] Window (${(s.window.tabs || []).length} tabs)`;
              return '';
            })
            .filter(Boolean)
            .join('\n') || 'No recently closed sessions.',
        );
      }
      case 'restore': {
        const s = await chrome.sessions.restore(input.sessionId || undefined);
        if (s?.tab) return text(`Restored tab ${s.tab.id}: ${s.tab.title || ''} — ${s.tab.url || ''}`);
        if (s?.window) return text(`Restored window ${s.window.id} (${(s.window.tabs || []).length} tabs).`);
        return text('Restored session.');
      }
      default:
        throw new Error(`Unknown sessions action "${input.action}".`);
    }
  },

  async cookies(input, ctx) {
    if (!chrome.cookies) throw new Error('Cookies API is not available.');
    let url = input.url;
    if (!url && !input.domain) {
      const tab = await resolveTab(input, ctx).catch(() => null);
      url = tab?.url;
    }
    switch (input.action) {
      case 'list': {
        const details = {};
        if (url) details.url = url;
        else if (input.domain) details.domain = input.domain;
        const list = await chrome.cookies.getAll(details);
        return text(
          list
            .slice(0, 100)
            .map((c) => `${c.name}=${c.value.length > 60 ? c.value.slice(0, 59) + '…' : c.value}  (${c.domain}${c.path}${c.httpOnly ? ', HttpOnly' : ''}${c.secure ? ', Secure' : ''})`)
            .join('\n') || 'No cookies found.',
        );
      }
      case 'get': {
        if (!url || !input.name) throw new Error('url and name are required.');
        const c = await chrome.cookies.get({ url, name: input.name });
        return text(c ? JSON.stringify(c, null, 2) : `Cookie "${input.name}" not found.`);
      }
      case 'set': {
        if (!url || !input.name) throw new Error('url and name are required.');
        const details = { url, name: input.name, value: String(input.value ?? '') };
        if (input.domain) details.domain = input.domain;
        if (input.path) details.path = input.path;
        if (typeof input.secure === 'boolean') details.secure = input.secure;
        if (typeof input.httpOnly === 'boolean') details.httpOnly = input.httpOnly;
        if (typeof input.expirationDate === 'number') details.expirationDate = input.expirationDate;
        const c = await chrome.cookies.set(details);
        return text(`Set cookie "${c?.name || input.name}" for ${url}.`);
      }
      case 'remove': {
        if (!url || !input.name) throw new Error('url and name are required.');
        await chrome.cookies.remove({ url, name: input.name });
        return text(`Removed cookie "${input.name}" from ${url}.`);
      }
      default:
        throw new Error(`Unknown cookies action "${input.action}".`);
    }
  },

  async drag(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const from = await targetPoint(tab, { ref: input.from_ref, coordinate: input.from_coordinate });
    const to = await targetPoint(tab, { ref: input.to_ref, coordinate: input.to_coordinate });
    await attach(tab.id);
    await moveTo(tab.id, from.x, from.y, 0, { rect: from.rect, action: t('tool.drag') });
    pressVisual(tab.id, from.x, from.y);
    await mouse(tab.id, 'mousePressed', from.x, from.y, { button: 'left', clickCount: 1 });
    await sleep(80);
    try {
      // Button held down all the way, with a grabbing hand.
      await moveTo(tab.id, to.x, to.y, 0, { rect: to.rect, action: t('tool.drag'), shape: 'grab', held: true });
    } finally {
      await mouse(tab.id, 'mouseReleased', to.x, to.y, { button: 'left', clickCount: 1 });
      cursorPulse(tab.id, undefined, { shape: '' });
    }
    await sleep(200);
    return text(`Dragged from (${from.x}, ${from.y}) to (${to.x}, ${to.y}).`);
  },

  async dialog(input, ctx) {
    const tab = await resolveTab(input, ctx);
    await attach(tab.id);
    const s = sessions.get(tab.id);
    if (input.action === 'status') {
      return text(
        s?.dialog
          ? `Open ${s.dialog.type} dialog: "${s.dialog.message}"${s.dialog.defaultPrompt ? ` (defaultPrompt: "${s.dialog.defaultPrompt}")` : ''}`
          : 'No JavaScript dialog is currently open.',
      );
    }
    const accept = input.action === 'accept';
    const params = { accept };
    if (input.promptText !== undefined) params.promptText = String(input.promptText);
    await cdp(tab.id, 'Page.handleJavaScriptDialog', params);
    if (s) s.dialog = null;
    return text(`${accept ? 'Accepted' : 'Dismissed'} JavaScript dialog.`);
  },

  async dismiss_popups(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    cursorPulse(tab.id, t('tool.dismiss_popups'));
    const frames = await inPage(tab.id, pageDismissPopups, [input.prefer || 'close'], 'ISOLATED', 'all');
    const dismissed = [];
    let containersFound = 0;
    for (const f of frames || []) {
      if (f.result?.dismissed?.length) dismissed.push(...f.result.dismissed);
      containersFound += f.result?.containersFound || 0;
    }
    if (dismissed.length) {
      await sleep(250);
      const stillBlocked = await inPage(tab.id, pageCheckCenterOcclusion, [], 'ISOLATED', 0).catch(() => false);
      const note = stillBlocked ? ' Note: an overlay still appears over the viewport center; try dismiss_popups with another prefer mode or Escape.' : '';
      return text(`Dismissed ${dismissed.length} popup(s)/banner(s) by clicking: ${dismissed.map((x) => `"${x}"`).join(', ')}.${note}`);
    }
    if (containersFound > 0) {
      await attach(tab.id);
      await pressCombo(tab.id, 'Escape');
      await sleep(250);
      const stillBlocked = await inPage(tab.id, pageCheckCenterOcclusion, [], 'ISOLATED', 0).catch(() => false);
      return text(`Found ${containersFound} modal/overlay container(s) without a clear close button; pressed Escape to dismiss.${stillBlocked ? ' Center point may still be occluded.' : ''}`);
    }
    return text('No blocking popups, modals, or cookie banners detected.');
  },

  async read_network(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const had = sessions.has(tab.id);
    await attach(tab.id);
    const s = sessions.get(tab.id);
    let list = s.network;
    if (input.only_errors) list = list.filter((r) => r.error || (typeof r.status === 'number' && r.status >= 400));
    if (input.pattern) list = list.filter((r) => r.url.includes(input.pattern));
    list = list.slice(-(input.limit || 50));
    if (input.clear) {
      s.network = [];
      s.reqById.clear();
    }
    if (!had && !list.length) return text('Network capture started now. Reload or interact with the page and call read_network again.');
    return text(
      list.map((r) => `[${r.status ?? (r.error ? 'ERR' : '...')}] ${r.method} ${r.type ? '(' + r.type + ') ' : ''}${r.url}${r.error ? ' — ' + r.error : ''}`).join('\n') ||
        'No matching network requests.',
    );
  },

  async upload_file(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    if (!input.ref || !Array.isArray(input.files) || !input.files.length) throw new Error('ref and non-empty files array are required.');
    const entry = resolveRefEntry(tab.id, input.ref);
    await attach(tab.id);
    await cdp(tab.id, 'DOM.enable').catch(() => {});
    const tagged = await inPage(
      tab.id,
      (ref) => {
        const S = window.__omni;
        const el = S && S.byId.get(ref) && S.byId.get(ref).deref();
        if (!el || !el.isConnected) return { error: `Ref ${ref} not found or stale.` };
        if (el.tagName !== 'INPUT' || el.type !== 'file') return { error: `Ref ${ref} is not a file input.` };
        const token = 'omni-upload-' + Math.random().toString(36).slice(2);
        el.setAttribute('data-omni-upload', token);
        return { token };
      },
      [entry.localRef],
      'ISOLATED',
      entry.frameId,
    );
    if (tagged?.error) throw new Error(tagged.error.replace(entry.localRef, input.ref));
    let attachedCount = 0;
    try {
      const { root } = await cdp(tab.id, 'DOM.getDocument', { depth: -1, pierce: true });
      const findPiercedNode = (node) => {
        if (!node) return null;
        if (Array.isArray(node.attributes)) {
          for (let i = 0; i < node.attributes.length; i += 2) {
            if (node.attributes[i] === 'data-omni-upload' && node.attributes[i + 1] === tagged.token) return node;
          }
        }
        for (const ch of node.children || []) {
          const hit = findPiercedNode(ch);
          if (hit) return hit;
        }
        for (const sr of node.shadowRoots || []) {
          const hit = findPiercedNode(sr);
          if (hit) return hit;
        }
        if (node.contentDocument) {
          const hit = findPiercedNode(node.contentDocument);
          if (hit) return hit;
        }
        return null;
      };
      const targetNode = findPiercedNode(root);
      if (!targetNode) throw new Error('Could not locate file input in DOM.');
      if (targetNode.backendNodeId) {
        try {
          await cdp(tab.id, 'DOM.setFileInputFiles', { backendNodeId: targetNode.backendNodeId, files: input.files });
        } catch (err) {
          if (targetNode.nodeId) await cdp(tab.id, 'DOM.setFileInputFiles', { nodeId: targetNode.nodeId, files: input.files });
          else throw err;
        }
      } else if (targetNode.nodeId) {
        await cdp(tab.id, 'DOM.setFileInputFiles', { nodeId: targetNode.nodeId, files: input.files });
      } else {
        throw new Error('File input node has no backendNodeId or nodeId.');
      }
      attachedCount = await inPage(
        tab.id,
        (token) => {
          const deepFind = (r) => {
            if (!r) return null;
            const hit = r.querySelector?.(`[data-omni-upload="${token}"]`);
            if (hit) return hit;
            for (const el of r.querySelectorAll?.('*') || []) {
              if (el.shadowRoot) {
                const inner = deepFind(el.shadowRoot);
                if (inner) return inner;
              }
            }
            return null;
          };
          const el = deepFind(document);
          return el?.files ? el.files.length : 0;
        },
        [tagged.token],
        'ISOLATED',
        entry.frameId,
      ).catch(() => input.files.length);
    } finally {
      await inPage(
        tab.id,
        (token) => {
          const deepClear = (r) => {
            if (!r) return;
            r.querySelector?.(`[data-omni-upload="${token}"]`)?.removeAttribute('data-omni-upload');
            for (const el of r.querySelectorAll?.('*') || []) {
              if (el.shadowRoot) deepClear(el.shadowRoot);
            }
          };
          deepClear(document);
        },
        [tagged.token],
        'ISOLATED',
        entry.frameId,
      ).catch(() => {});
    }
    return text(`Attached ${attachedCount || input.files.length} file(s) to ${input.ref}.`);
  },

  async notify(input) {
    if (!chrome.notifications) throw new Error('Notifications API is not available.');
    const id = 'omni-' + Date.now();
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: input.title || 'Omni Browser Agent',
      message: String(input.message || ''),
    });
    return text(`Notification shown: "${input.title || 'Omni Browser Agent'}" — ${input.message}`);
  },

  async javascript(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    await attach(tab.id);
    const r = await cdp(tab.id, 'Runtime.evaluate', {
      expression: input.code,
      replMode: true,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      timeout: 20000,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      return fail(`JavaScript error: ${(d.exception && d.exception.description) || d.text}`);
    }
    const v = r.result;
    let out;
    if (v.type === 'undefined') out = 'undefined';
    else if ('value' in v) out = typeof v.value === 'string' ? v.value : JSON.stringify(v.value, null, 2);
    else out = v.description || v.type;
    if (out && out.length > 30000) out = out.slice(0, 30000) + '\n[truncated]';
    return text(out);
  },

  async read_console(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const had = sessions.has(tab.id);
    await attach(tab.id);
    const s = sessions.get(tab.id);
    let list = s.console;
    if (input.only_errors) list = list.filter((m) => m.level === 'error' || m.level === 'assert');
    if (input.pattern) list = list.filter((m) => m.text.includes(input.pattern));
    list = list.slice(-(input.limit || 50));
    if (input.clear) s.console = [];
    if (!had && !list.length) return text('Console capture started now. Reproduce the issue (or reload) and call read_console again.');
    return text(list.map((m) => `[${m.level}] ${m.text}`).join('\n') || 'No matching console messages.');
  },

  async wait(input, ctx) {
    if (!hasWaitCondition(input)) {
      const s = Math.min(Math.max(Number(input.seconds) || 1, 0), 30);
      await sleep(s * 1000);
      return text(`Waited ${s}s.`);
    }
    // Smart wait: poll until the page shows (or stops showing) a text, or the URL matches.
    const tab = await resolveTab(input, ctx);
    const max = Math.min(Math.max(Number(input.seconds) || 10, 0.5), 30);
    const want = { text: String(input.until_text || '').trim(), gone: String(input.until_text_gone || '').trim(), url: String(input.until_url || '').trim() };
    const goal = [want.text && `text "${want.text}" appears`, want.gone && `text "${want.gone}" disappears`, want.url && `URL contains "${want.url}"`].filter(Boolean).join(' and ');
    const t0 = Date.now();
    let last = null;
    for (;;) {
      last = await waitCheck(tab.id, want).catch(() => null);
      if (last?.met) return text(`Condition met after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${goal}.`);
      if (Date.now() - t0 >= max * 1000) break;
      await sleep(300);
    }
    const now = last?.url ? ` Current URL: ${last.url}.` : '';
    return text(`[TIMEOUT] Waited ${max}s but the condition was not met (${goal}).${now} Look at the screen before deciding what to do next.`);
  },
};

// ---------------------------------------------------------------- live messages & plan

const PLAN_STATUS = { done: 'done', completed: 'done', complete: 'done', doing: 'doing', in_progress: 'doing', active: 'doing', current: 'doing', todo: 'todo', pending: 'todo', next: 'todo' };

// Accepts ["step", …] or [{ step|title|text, status }, …]; returns a clean list or null.
export function normalizePlan(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const it of raw.slice(0, 20)) {
    const s = typeof it === 'string' ? it : it?.step ?? it?.title ?? it?.text ?? '';
    const step = String(s).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!step) continue;
    const status = PLAN_STATUS[String(it?.status || '').toLowerCase()] || 'todo';
    out.push({ step, status });
  }
  return out.length ? out : null;
}

export function formatPlan(plan) {
  return (plan || []).map((p) => `${p.status === 'done' ? '✓' : p.status === 'doing' ? '▶' : '○'} ${p.step}`).join('\n');
}

impl.update_user = async (input, ctx) => {
  const message = String(input.message || '').trim();
  const plan = normalizePlan(input.plan);
  if (!message && !plan) throw new Error('message is required.');
  if (plan && ctx?.run) {
    await loadRuns();
    const r = runs.get(ctx.run);
    if (r) {
      r.plan = plan;
      saveRuns();
    }
  }
  const tab = await resolveTab(input, ctx).catch(() => null);
  if (tab && message && !RESTRICTED.test(tab.url || '')) cursorPulse(tab.id, `💬 ${message.slice(0, 140)}`, { tagMs: 5000 });
  return text(`Shown to the user in Chrome.${plan ? `\nPlan saved (agent_status returns it):\n${formatPlan(plan)}` : ''}\nKeep going, and say the same in your own chat reply.`);
};

// ---------------------------------------------------------------- screen watch
// Between two tool calls the user (or the page) may scroll, click, type or navigate, and an action
// may silently do nothing. The agent only knows what it last saw. So every tab tool:
//   before: reports what changed since the agent's previous step ([SCREEN WATCH]), refuses coordinate
//           actions whose screenshot no longer matches the screen ([STALE COORDINATES]), and refuses
//           blind typing after the user moved the focus;
//   after:  compares the page before/after the action ([PAGE CHANGE] / [NO VISIBLE CHANGE]) and
//           attaches a labeled screenshot of the result, unless it is identical to the previous one.

const watchMarks = new Map(); // tabId -> { at, url, sx, sy, vw, vh, title, dialogs, alerts, focus, lastAction }
const WATCH_TOOLS = new Set([
  'read_page', 'find', 'get_page_text', 'screenshot', 'click', 'type', 'key', 'form_input', 'scroll',
  'hover', 'drag', 'dismiss_popups', 'upload_file', 'javascript', 'navigate', 'update_user', 'wait',
]);
const COORD_TOOLS = new Set(['click', 'hover', 'drag']);
const EFFECT_TOOLS = new Set(['click', 'type', 'key', 'form_input', 'drag', 'hover']);
const AUTO_SHOT_TOOLS = new Set(['click', 'type', 'key', 'form_input', 'scroll', 'drag', 'navigate', 'dismiss_popups']);
// Tools that may change the page without leaving a screenshot of the result behind.
const UNSHOT_CHANGERS = new Set(['javascript', 'upload_file', 'wait']);

// Runs in the page (ISOLATED world). Installs input listeners once; returns positions, and with
// level 1 a light fingerprint (title, dialogs, live messages, focus), with level 2 a full one
// (text, form values, ARIA states, visible layout) plus — at 'reset' — a text diff since 'drain'.
function pageWatch(op, level, ptr) {
  let w = window.__omniWatch;
  if (!w) {
    w = window.__omniWatch = { ev: [], ignoreUntil: 0, prevLines: null };
    const push = (e) => {
      if (e.t < w.ignoreUntil) return;
      w.ev.push(e);
      if (w.ev.length > 80) w.ev.shift();
    };
    const label = (el) => {
      try {
        const n = el?.closest?.('a,button,input,select,textarea,[role],label,[aria-label]') || el;
        if (!n || n.nodeType !== 1) return '';
        const s = n.getAttribute('aria-label') || n.getAttribute('placeholder') || n.getAttribute('title') || (n.tagName === 'INPUT' ? n.name || n.type : n.innerText) || n.tagName.toLowerCase();
        return String(s).replace(/\s+/g, ' ').trim().slice(0, 40);
      } catch {
        return '';
      }
    };
    const editable = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ''));
    const o = { capture: true, passive: true };
    addEventListener('wheel', (e) => e.isTrusted && push({ t: Date.now(), k: 'wheel', dx: e.deltaX, dy: e.deltaY }), o);
    addEventListener('touchmove', (e) => e.isTrusted && push({ t: Date.now(), k: 'touch' }), o);
    addEventListener('pointerdown', (e) => e.isTrusted && push({ t: Date.now(), k: 'click', l: label(e.composedPath?.()[0] || e.target) }), o);
    addEventListener('keydown', (e) => {
      if (!e.isTrusted) return;
      const tgt = e.composedPath?.()[0] || e.target;
      const ed = editable(tgt);
      // Never record what was typed, only that typing happened (and where).
      push({ t: Date.now(), k: 'key', key: ed && e.key.length === 1 ? 'text' : e.key, l: ed ? label(tgt) : '' });
    }, o);
  }
  const d = document.scrollingElement || document.documentElement;
  const out = { sx: Math.round(scrollX), sy: Math.round(scrollY), sh: d.scrollHeight, vw: innerWidth, vh: innerHeight, url: location.href, ev: [] };
  const mix = (h, s) => {
    s = String(s);
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h * 31 + 7) | 0;
  };
  const cut = (s, n) => {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };
  let a = null;
  if (level >= 1) {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 30 || r.bottom <= 0 || r.top >= innerHeight) return false;
      const cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity > 0.05;
    };
    out.title = String(document.title || '').replace(/^(?:🟠|🟡|⏸)\s+/, ''); // Omni's own working-tab mark is not a page change
    out.dialogs = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')]
      .filter(vis)
      .slice(0, 5)
      .map((el) => cut(el.getAttribute('aria-label') || el.querySelector('h1,h2,h3,[role=heading]')?.innerText || el.innerText || 'dialog', 50));
    out.alerts = [...document.querySelectorAll('[role=alert],[role=status],[aria-live=assertive],[aria-live=polite]')]
      .map((el) => cut(el.innerText, 90))
      .filter(Boolean)
      .slice(0, 5);
    a = document.activeElement;
    for (let g = 0; a && a.shadowRoot && a.shadowRoot.activeElement && g < 10; g++) a = a.shadowRoot.activeElement;
    out.focusTag = a ? a.tagName : '';
    // A field that takes typed text (not a checkbox, button or range).
    out.focusEditable = !!a && (a.isContentEditable || a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/i.test(a.type || '')));
    if (a && a !== document.body && a !== document.documentElement && a.getBoundingClientRect) {
      const fr = a.getBoundingClientRect();
      out.focusRect = { x: Math.round(fr.left), y: Math.round(fr.top), w: Math.round(fr.width), h: Math.round(fr.height) };
    }
    out.focus = a && a !== document.body && a !== document.documentElement
      ? `${a.tagName.toLowerCase()} "${cut(a.getAttribute('aria-label') || a.getAttribute('placeholder') || (/^(BUTTON|A|SUMMARY)$/.test(a.tagName) || a.getAttribute('role') ? a.innerText : '') || a.labels?.[0]?.innerText || a.name || a.id || '', 30)}"`
      : '';
    // The control under the mouse pointer (its :hover styling changes the screen, not the page).
    if (ptr && Number.isFinite(ptr.x) && Number.isFinite(ptr.y)) {
      try {
        let el = document.elementFromPoint(ptr.x, ptr.y);
        for (let g = 0; el && el.shadowRoot && g < 10; g++) {
          const inner = el.shadowRoot.elementFromPoint(ptr.x, ptr.y);
          if (!inner || inner === el) break;
          el = inner;
        }
        if (el && !/^(OMNI-AGENT-OVERLAY|HTML|BODY|CANVAS|VIDEO|IFRAME|FRAME|EMBED|OBJECT)$/.test(el.tagName)) {
          const small = (n) => {
            const r = n && n.getBoundingClientRect();
            return r && r.width > 0 && r.height > 0 && r.width * r.height < innerWidth * innerHeight * 0.08 ? r : null;
          };
          const c = el.closest('a,button,input,select,textarea,label,summary,li,tr,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch],[onclick],[tabindex]');
          const r = small(c) || small(el);
          if (r) out.hoverRect = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
        }
      } catch {}
    }
  }
  if (level >= 2) {
    const body = document.body;
    const txt = body ? body.innerText.slice(0, 60000) : '';
    let h = mix(0, txt);
    let fh = 0;
    const fields = document.querySelectorAll('input,select,textarea');
    for (let i = 0; i < fields.length && i < 800; i++) {
      const f = fields[i];
      const ty = (f.type || '').toLowerCase();
      fh = mix(fh, ty === 'checkbox' || ty === 'radio' ? `${ty}${f.checked ? 1 : 0}` : f.tagName === 'SELECT' ? `s${f.selectedIndex}` : `${ty}:${f.value}`);
    }
    let ah = 0;
    const states = document.querySelectorAll('[aria-expanded],[aria-checked],[aria-selected],[aria-pressed],[aria-current],[aria-hidden],details,dialog');
    for (let i = 0; i < states.length && i < 1500; i++) {
      const el = states[i];
      ah = mix(ah, `${el.getAttribute('aria-expanded')}${el.getAttribute('aria-checked')}${el.getAttribute('aria-selected')}${el.getAttribute('aria-pressed')}${el.getAttribute('aria-current')}${el.getAttribute('aria-hidden')}${el.open ? 1 : 0}`);
    }
    // Layout of what is on screen: classes and boxes of elements in the viewport.
    let lh = 0;
    const all = body ? body.getElementsByTagName('*') : [];
    let seen = 0;
    for (let i = 0; i < all.length && seen < 3000; i++) {
      const el = all[i];
      if (el.tagName === 'OMNI-AGENT-OVERLAY') continue;
      const r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
      seen++;
      lh = mix(lh, `${el.tagName}${el.getAttribute('class') || ''}${Math.round(r.left / 3)},${Math.round(r.top / 3)},${Math.round(r.width / 3)},${Math.round(r.height / 3)}`);
    }
    const editableFocus = a && (a.isContentEditable || /^(INPUT|TEXTAREA)$/.test(a.tagName));
    out.sig = { h, n: all.length, fh, ah, lh, fv: editableFocus ? `${(a.value ?? a.innerText ?? '').length}` : '' };
    const lines = txt.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length > 1);
    if (op === 'drain') w.prevLines = lines;
    else if (op === 'reset' && w.prevLines) {
      const before = new Set(w.prevLines);
      const now = new Set(lines);
      const added = [...new Set(lines.filter((l) => !before.has(l)))];
      const removed = [...new Set(w.prevLines.filter((l) => !now.has(l)))];
      out.diff = {
        added: added.slice(0, 6).map((l) => cut(l, 90)),
        removed: removed.slice(0, 4).map((l) => cut(l, 90)),
        moreAdded: Math.max(0, added.length - 6),
        moreRemoved: Math.max(0, removed.length - 4),
      };
      w.prevLines = null;
    }
  }
  if (op === 'drain') out.ev = w.ev.splice(0);
  else if (op === 'reset') {
    w.ev.length = 0;
    // Swallow late events from the agent's own input that are still being delivered.
    w.ignoreUntil = Date.now() + 250;
  }
  return out;
}

// Is "nothing changed in the DOM" trustworthy here? Not over canvases, iframes, videos and plugins.
function pageNoChangeRisk(x, y) {
  const W = innerWidth;
  const H = innerHeight;
  let area = 0;
  for (const el of document.querySelectorAll('canvas,video,iframe,frame,embed,object')) {
    const r = el.getBoundingClientRect();
    area += Math.max(0, Math.min(r.right, W) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, H) - Math.max(r.top, 0));
  }
  let hit = typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? document.elementFromPoint(x, y) : null;
  for (let g = 0; hit && hit.shadowRoot && g < 20; g++) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  let a = document.activeElement;
  for (let g = 0; a && a.shadowRoot && a.shadowRoot.activeElement && g < 10; g++) a = a.shadowRoot.activeElement;
  const media = /^(CANVAS|VIDEO|IFRAME|FRAME|EMBED|OBJECT)$/;
  return area / Math.max(1, W * H) > 0.3 || media.test(hit?.tagName || '') || !!hit?.closest?.('canvas,video') || media.test(a?.tagName || '');
}

function watchProbe(tabId, op, level = 0) {
  return Promise.race([inPage(tabId, pageWatch, [op, level, lastPointer.get(tabId) || null]).catch(() => null), sleep(1200).then(() => null)]);
}

// loose: ignore where the keyboard focus is (the action itself put it there, or it moved to a button).
function sameSig(a, b, loose = false) {
  if (!a || !b || !a.sig || !b.sig) return false;
  return (
    a.url === b.url && a.title === b.title && a.sx === b.sx && a.sy === b.sy && (loose || a.focus === b.focus) &&
    (a.dialogs || []).join('|') === (b.dialogs || []).join('|') &&
    a.sig.h === b.sig.h && a.sig.n === b.sig.n && a.sig.fh === b.sig.fh && a.sig.ah === b.sig.ah && a.sig.lh === b.sig.lh && (loose || a.sig.fv === b.sig.fv)
  );
}

// Did the action already do something real? (Focus moving to a button or hover styling alone does not count.)
function meaningfulChange(a, b, name = '') {
  if (!a?.sig || !b?.sig) return true;
  if (a.url !== b.url || a.title !== b.title || Math.abs(a.sy - b.sy) > 8 || Math.abs(a.sx - b.sx) > 8) return true;
  if ((a.dialogs || []).join('|') !== (b.dialogs || []).join('|')) return true;
  if (a.sig.h !== b.sig.h || a.sig.n !== b.sig.n || a.sig.fh !== b.sig.fh || a.sig.ah !== b.sig.ah) return true;
  if (name === 'type' || name === 'form_input') return false; // focusing the field is part of the action itself
  if (a.sig.fv !== b.sig.fv) return true;
  return b.focus !== a.focus && !!b.focusEditable; // clicked into a field: that is the whole effect
}

// Tabs opened by a page (target=_blank, window.open) and downloads started during an agent step.
const openedBy = new Map(); // openerTabId -> [{ id, at, url }]
chrome.tabs.onCreated.addListener((tab) => {
  if (!Number.isInteger(tab.openerTabId)) return;
  const list = openedBy.get(tab.openerTabId) || [];
  list.push({ id: tab.id, at: Date.now(), url: tab.pendingUrl || tab.url || '' });
  openedBy.set(tab.openerTabId, list.slice(-10));
});
const recentDownloads = [];
try {
  chrome.downloads?.onCreated.addListener((item) => {
    recentDownloads.push({ at: Date.now(), name: String(item.filename || item.finalUrl || item.url || '').split(/[\\/]/).pop().slice(0, 80) });
    if (recentDownloads.length > 10) recentDownloads.shift();
  });
} catch {}

let autoShotPref = { at: 0, on: true };
async function autoShotEnabled() {
  if (Date.now() - autoShotPref.at > 4000) {
    const { settings } = await chrome.storage.local.get('settings').catch(() => ({}));
    autoShotPref = { at: Date.now(), on: settings?.autoScreenshot !== false };
  }
  return autoShotPref.on;
}

function describeUserEvents(ev) {
  const parts = [];
  let dy = 0;
  let dx = 0;
  let touch = false;
  const clicks = [];
  const typedIn = new Set();
  let typed = false;
  const keys = [];
  for (const e of ev) {
    if (e.k === 'wheel') {
      dy += e.dy || 0;
      dx += e.dx || 0;
    } else if (e.k === 'touch') touch = true;
    else if (e.k === 'click') clicks.push(e.l ? `"${e.l}"` : 'the page');
    else if (e.k === 'key') {
      if (e.key === 'text') {
        typed = true;
        if (e.l) typedIn.add(`"${e.l}"`);
      } else if (!['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) keys.push(e.key);
    }
  }
  if (Math.abs(dy) >= 20) parts.push(`scrolled ${dy > 0 ? 'down' : 'up'} with the mouse wheel`);
  if (Math.abs(dx) >= 20) parts.push(`scrolled ${dx > 0 ? 'right' : 'left'}`);
  if (touch) parts.push('scrolled/swiped by touch');
  if (clicks.length) parts.push(`clicked ${[...new Set(clicks)].slice(0, 4).join(', ')}`);
  if (typed) parts.push(`typed text${typedIn.size ? ` into ${[...typedIn].slice(0, 3).join(', ')}` : ''}`);
  if (keys.length) parts.push(`pressed ${[...new Set(keys)].slice(0, 6).join(', ')}`);
  return parts;
}

function summarizeAction(name, input, result) {
  const first = (result?.content || []).find((c) => c.type === 'text' && !/^\[(SCREEN WATCH|PAGE CHANGE|NO VISIBLE CHANGE|USER FEEDBACK)/.test(c.text || ''))?.text || '';
  const line = first.split('\n').find((l) => l.trim()) || '';
  return `${name}${result?.isError ? ' (not done)' : ''}: ${line.trim().slice(0, 140)}`;
}

function inputCoords(input) {
  return [input.coordinate, input.from_coordinate, input.to_coordinate].filter((c) => Array.isArray(c) && c.length >= 2);
}

// Coarse brightness grid of a screenshot (16px cells): cheap to compare, robust to JPEG noise.
function gridOf(rgba, w, h, cell = 16) {
  const gw = Math.ceil(w / cell);
  const gh = Math.ceil(h / cell);
  const sum = new Float64Array(gw * gh);
  const cnt = new Uint32Array(gw * gh);
  for (let y = 0; y < h; y++) {
    const row = ((y / cell) | 0) * gw;
    let p = y * w * 4;
    for (let x = 0; x < w; x++, p += 4) {
      const c = row + ((x / cell) | 0);
      sum[c] += rgba[p] * 3 + rgba[p + 1] * 6 + rgba[p + 2];
      cnt[c]++;
    }
  }
  const v = new Uint8Array(gw * gh);
  for (let i = 0; i < v.length; i++) v[i] = cnt[i] ? Math.round(sum[i] / cnt[i] / 10) : 0;
  return { gw, gh, cell, v };
}

function visualDiff(a, b, skip = null) {
  if (!a || !b || a.gw !== b.gw || a.gh !== b.gh) return null;
  const boxes = (Array.isArray(skip) ? skip : [skip]).filter(Boolean);
  let changed = 0;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -1;
  let y2 = -1;
  for (let i = 0; i < a.v.length; i++) {
    if (Math.abs(a.v[i] - b.v[i]) <= 8) continue;
    const cx = i % a.gw;
    const cy = (i / a.gw) | 0;
    if (boxes.some((k) => (cx + 1) * a.cell > k.x1 && cx * a.cell < k.x2 && (cy + 1) * a.cell > k.y1 && cy * a.cell < k.y2)) continue;
    changed++;
    if (cx < x1) x1 = cx;
    if (cy < y1) y1 = cy;
    if (cx > x2) x2 = cx;
    if (cy > y2) y2 = cy;
  }
  const c = a.cell;
  return { changed, ratio: changed / a.v.length, box: changed ? { x1: x1 * c, y1: y1 * c, x2: (x2 + 1) * c, y2: (y2 + 1) * c } : null };
}


// The [SCREEN WATCH] note goes right after the result's first text block: scripts and HTTP API
// callers that read content[0].text still get the result itself, and the agent reads the note with it.
function addWatchNote(content, note) {
  const i = content.findIndex((c) => c && c.type === 'text');
  content.splice(i < 0 ? content.length : i + 1, 0, { type: 'text', text: note });
}
async function watchBefore(name, input, ctx) {
  if (ctx) delete ctx.__watch;
  const tab = await resolveTab(input, ctx).catch(() => null);
  if (!tab || !/^(https?|file):/i.test(tab.url || '') || RESTRICTED.test(tab.url || '')) return null;
  const level = EFFECT_TOOLS.has(name) ? 2 : 1;
  const cur = await watchProbe(tab.id, 'drain', level);
  const shotBefore = lastShot.get(tab.id) || null;
  const out = { tabId: tab.id, note: '', before: cur, startedAt: Date.now(), beforeShot: shotBefore, beforeShotValid: false };
  if (!cur) return out;
  if (ctx) ctx.__watch = { tabId: tab.id, sx: cur.sx, sy: cur.sy, url: cur.url };
  const mark = watchMarks.get(tab.id);
  const userParts = describeUserEvents(cur.ev || []);
  if (mark) {
    const changes = [];
    const dY = cur.sy - mark.sy;
    const dX = cur.sx - mark.sx;
    const minShift = userParts.length ? 3 : 40; // ignore tiny self-shifts of the page when the user did nothing
    if (Math.abs(dY) > minShift) changes.push(`the page is now scrolled ${dY > 0 ? 'down' : 'up'} by ${Math.abs(dY)}px (scrollY ${mark.sy} → ${cur.sy})`);
    if (Math.abs(dX) > minShift) changes.push(`horizontal scroll moved by ${dX}px`);
    const urlChanged = mark.url && cur.url !== mark.url;
    if (urlChanged) changes.push(`the URL changed: ${mark.url} → ${cur.url}`);
    else if (mark.title != null && cur.title !== mark.title) changes.push(`the title changed to "${String(cur.title).slice(0, 60)}"`);
    if (mark.vw && (Math.abs(mark.vw - cur.vw) > 2 || Math.abs(mark.vh - cur.vh) > 90)) changes.push(`the window was resized (${mark.vw}x${mark.vh} → ${cur.vw}x${cur.vh})`);
    if (!urlChanged && mark.dialogs) {
      const appeared = (cur.dialogs || []).filter((x) => !mark.dialogs.includes(x));
      const closed = mark.dialogs.filter((x) => !(cur.dialogs || []).includes(x));
      if (appeared.length) changes.push(`a dialog/popup appeared: ${appeared.map((x) => `"${x}"`).join(', ')} (it may cover your target)`);
      if (closed.length) changes.push(`a dialog closed: ${closed.map((x) => `"${x}"`).join(', ')}`);
      const msgs = (cur.alerts || []).filter((x) => !(mark.alerts || []).includes(x));
      if (msgs.length) changes.push(`a message appeared: ${msgs.slice(0, 3).map((x) => `"${x}"`).join(', ')}`);
    }
    if (userParts.length || changes.length) {
      const who = userParts.length ? `the user ${userParts.join('; ')}` : 'the screen changed (no user input was captured, so the page itself or the user did it)';
      const secs = Math.max(1, Math.round((Date.now() - mark.at) / 1000));
      out.note =
        `[SCREEN WATCH] Since your previous step on this tab (${secs}s ago) ${who}` +
        `${changes.length ? `; ${changes.join('; ')}` : ''}.` +
        `${mark.lastAction ? ` Your previous step was → ${mark.lastAction}.` : ''}` +
        ' What you saw before (screenshot, coordinates, page text) may no longer match the screen, and your previous step may have been undone or made irrelevant — re-check with screenshot or read_page before relying on it.' +
        (userParts.length ? ' The user is interacting with this tab: briefly tell them what you noticed in your chat.' : '');
    }
    // Typing "blind" (no ref) right after the user clicked somewhere else would put text in the wrong place.
    if ((name === 'type' || name === 'key') && !input.ref && userParts.length && mark.focus !== undefined && cur.focus !== mark.focus) {
      out.block = {
        content: [
          out.note ? { type: 'text', text: out.note } : null,
          {
            type: 'text',
            text: `[ACTION NOT PERFORMED] ${name} was held back: the user clicked or typed on the page since your previous step and the keyboard focus moved (${mark.focus || 'nothing'} → ${cur.focus || 'nothing'}), so ${name === 'type' ? 'the text' : 'the key'} could land in the wrong place. Click the intended field first (or pass its ref), then try again.`,
          },
        ].filter(Boolean),
        isError: true,
      };
      out.blocked = true;
      return out;
    }
  }
  const shot = shotBefore;
  if (shot && !shot.stale && shot.thumb && !out.note && shot.url === cur.url && Math.abs((shot.sy ?? -99) - cur.sy) <= 2 && Math.abs((shot.sx ?? -99) - cur.sx) <= 2 && Math.abs((shot.cssW || 0) - cur.vw) <= 2) {
    out.beforeShotValid = true;
  }
  if (COORD_TOOLS.has(name) && inputCoords(input).length && !input.ref && !input.from_ref) {
    if (shot && shot.sy != null) {
      const dY = cur.sy - shot.sy;
      const dX = cur.sx - shot.sx;
      const urlChanged = shot.url && cur.url !== shot.url;
      const resized = shot.cssW && Math.abs(shot.cssW - cur.vw) > 2;
      if (Math.abs(dY) > 8 || Math.abs(dX) > 8 || urlChanged || resized) {
        const why = urlChanged
          ? `the page changed (${shot.url} → ${cur.url})`
          : resized
            ? 'the window was resized'
            : `the page has scrolled ${dY > 0 ? 'down' : 'up'} by ${Math.abs(dY) || Math.abs(dX)}px since that screenshot (scrollY ${shot.sy} → ${cur.sy})${userParts.length ? ' — the user scrolled it' : ''}`;
        const content = [
          {
            type: 'text',
            text:
              `[STALE COORDINATES] ${name} was NOT performed: coordinate ${JSON.stringify(inputCoords(input)[0])} came from a screenshot taken ${Math.round((Date.now() - (shot.at || Date.now())) / 1000)}s ago, but ${why}, so it would hit a different element. ` +
              'A fresh screenshot is attached: pick the target again from it — preferably by its pink ref label, which keeps working after scrolling.',
          },
        ];
        try {
          const fresh = await captureTab(tab, { marks: true });
          content.push({ type: 'image', mediaType: 'image/jpeg', data: fresh.data });
          content.push({ type: 'text', text: `Fresh screenshot of tab ${tab.id} (${tab.url}), ${fresh.w}x${fresh.h}px.${fresh.legend ? '\n' + fresh.legend : ''}` });
        } catch {}
        if (out.note) addWatchNote(content, out.note);
        out.block = { content, isError: true };
        out.blocked = true;
      }
    }
  }
  return out;
}

const NO_CHANGE_TEXT = {
  click: 'Nothing on the page changed after this click',
  type: 'Nothing on the page changed after typing — the text probably went nowhere (no focused field?). Click the field first or pass its ref, then type again',
  key: 'Nothing on the page changed after pressing these keys',
  form_input: 'The field looks the same as before — it already had this value, or the page reverted it (common with React/Vue inputs: then click it and use type instead)',
  drag: 'Nothing on the page changed after this drag',
};

async function describeEffect(tabId, name, input, before, after, newTabs, downloads, vis) {
  const what = [];
  const urlChanged = after.url !== before.url;
  if (urlChanged) what.push(`URL changed to ${after.url}`);
  if (after.title !== before.title) what.push(`title is now "${String(after.title || '').slice(0, 60)}"`);
  const appeared = (after.dialogs || []).filter((d) => !(before.dialogs || []).includes(d));
  const closed = (before.dialogs || []).filter((d) => !(after.dialogs || []).includes(d));
  if (appeared.length) what.push(`a dialog/popup appeared: ${appeared.map((d) => `"${d}"`).join(', ')}`);
  if (closed.length) what.push(`dialog closed: ${closed.map((d) => `"${d}"`).join(', ')}`);
  if (newTabs.length) what.push(`it opened ${newTabs.length} new tab(s): ${newTabs.map((t) => `#${t.id} ${t.url}`.trim()).join(', ')} (use tabs_switch to work there)`);
  if (downloads.length) what.push(`a download started: ${downloads.map((d) => `"${d.name}"`).join(', ')}`);
  if (Math.abs(after.sy - before.sy) > 8) what.push(`page scrolled by ${after.sy - before.sy}px`);
  if (!urlChanged) {
    const msgs = (after.alerts || []).filter((x) => !(before.alerts || []).includes(x));
    if (msgs.length) what.push(`message shown: ${msgs.slice(0, 3).map((x) => `"${x}"`).join(', ')}`);
    const d = after.diff;
    if (d) {
      const added = d.added.filter((x) => !msgs.includes(x));
      if (added.length) what.push(`new text: ${added.map((x) => `"${x}"`).join(', ')}${d.moreAdded ? ` (+${d.moreAdded} more lines)` : ''}`);
      if (d.removed.length) what.push(`text gone: ${d.removed.map((x) => `"${x}"`).join(', ')}${d.moreRemoved ? ` (+${d.moreRemoved} more lines)` : ''}`);
    }
    if ((name === 'click' || name === 'key') && after.sig && before.sig && after.sig.fh !== before.sig.fh) what.push('a form value/checkbox/selection changed');
    if ((name === 'click' || name === 'key') && after.focus !== before.focus && after.focus && after.focusEditable) what.push(`the text cursor is now in ${after.focus}`);
  }
  if (what.length) {
    if (vis?.box && vis.changed > 2) what.push(`changed screen area ≈ x ${vis.box.x1}–${vis.box.x2}, y ${vis.box.y1}–${vis.box.y2}`);
    return { kind: 'change', text: `[PAGE CHANGE] After this ${name}: ${what.join('; ')}.` };
  }
  // Focus moving to the clicked button, or to the field form_input/type used, is not an effect by itself.
  const loose = name === 'form_input' || name === 'type' || !after.focusEditable;
  if (!sameSig(before, after, loose)) return null; // something subtle changed (classes, layout, ARIA states): not a no-op
  if (name === 'hover') return null;
  if (name === 'key' && !/enter|escape|esc|space|tab|delete|backspace/i.test(String(input.keys || ''))) return null;
  if (vis) {
    if (vis.changed > 2) return null; // the image changed (canvas, iframe, video…) even though the HTML did not
  } else {
    let p = null;
    try {
      if (Array.isArray(input.coordinate)) p = toCss(tabId, input.coordinate);
    } catch {}
    // (null, not NaN: executeScript arguments must be JSON-serializable)
    const risky = await inPage(tabId, pageNoChangeRisk, [p?.x ?? null, p?.y ?? null]).catch(() => true);
    if (risky) return null; // canvas/iframe/video: the HTML says nothing about what happened
  }
  return {
    kind: 'nochange',
    text:
      `[NO VISIBLE CHANGE] ${NO_CHANGE_TEXT[name] || `Nothing on the page changed after this ${name}`} (checked URL, text, form values, focus, dialogs, tabs, downloads${vis ? ' and the screen image' : ''} — again after 1.5s). ` +
      'If you expected a visible result, it did not happen: the target may have been missed, disabled or covered. Do not continue as if it worked — look at the screen, then retry with a ref, call dismiss_popups, or wait. (Some actions, like copy-to-clipboard, have no visible effect.)',
  };
}

async function waitCheck(tabId, want) {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || '';
  if (want.url && !url.includes(want.url)) return { met: false, url };
  if (!want.text && !want.gone) return { met: true, url };
  if (tab.status === 'loading' || RESTRICTED.test(url)) return { met: false, url };
  const frames = await inPage(tabId, (a, b) => {
    const t = (document.body?.innerText || '').toLowerCase();
    return { has: a ? t.includes(a) : true, gone: b ? !t.includes(b) : true, url: location.href };
  }, [want.text.toLowerCase(), want.gone.toLowerCase()], 'ISOLATED', 'all');
  const has = !want.text || frames.some((f) => f.result?.has);
  const gone = !want.gone || frames.every((f) => f.result?.gone !== false);
  return { met: has && gone, url };
}

function hasWaitCondition(input) {
  return !!(input?.until_text || input?.until_text_gone || input?.until_url);
}

async function watchAfter(tabId, name, input, result, watch = null) {
  const content = Array.isArray(result?.content) ? result.content : null;
  if (name === 'scroll' && !result?.isError && content && lastShot.has(tabId)) {
    const t0 = content.find((c) => c.type === 'text');
    if (t0) t0.text += ' Coordinates from screenshots taken before this scroll are no longer valid.';
  }
  if (name === 'wait' && content) {
    // The page was expected to change while waiting; still tell the agent if the user did something.
    const mid = await watchProbe(tabId, 'drain', 0);
    const parts = describeUserEvents(mid?.ev || []);
    if (parts.length) content.push({ type: 'text', text: `[SCREEN WATCH] While you waited, the user ${parts.join('; ')}. Re-check the page before acting on what you saw earlier.` });
  }
  if (UNSHOT_CHANGERS.has(name) && !(name === 'wait' && hasWaitCondition(input))) {
    const s = lastShot.get(tabId);
    if (s) s.stale = true; // the screen may have changed without a new screenshot: no visual baseline
  }
  // Let smooth scrolling / layout shifts caused by our own step finish before taking the baseline.
  let prev = await watchProbe(tabId, 'peek', 0);
  for (let i = 0; prev && i < 5; i++) {
    await sleep(110);
    const nxt = await watchProbe(tabId, 'peek', 0);
    if (!nxt || (nxt.sy === prev.sy && nxt.sx === prev.sx && nxt.url === prev.url)) break;
    prev = nxt;
  }
  const effect = !!(watch?.before?.sig && EFFECT_TOOLS.has(name) && !result?.isError && content);
  if (effect && name !== 'hover') {
    // Slow pages (fetch, then render): give the action up to 1.5s to do something real.
    const sideEffect = () => (openedBy.get(tabId) || []).some((t) => t.at >= watch.startedAt) || recentDownloads.some((d) => d.at >= watch.startedAt);
    let probe = await watchProbe(tabId, 'peek', 2);
    if (probe && !meaningfulChange(watch.before, probe, name) && !sideEffect()) {
      const until = Date.now() + 1500;
      while (Date.now() < until) {
        await sleep(250);
        probe = await watchProbe(tabId, 'peek', 2);
        if (!probe || sideEffect()) break;
        if (meaningfulChange(watch.before, probe, name)) {
          await waitForDomSettle(tabId, { quietMs: 150, maxMs: 1200 });
          break;
        }
      }
    }
  }
  const cur = await watchProbe(tabId, 'reset', effect ? 2 : 1);
  if (!cur) return;
  let shot = null;
  let vis = null;
  const wantShot =
    content && !watch?.blocked && !result?.isError &&
    (AUTO_SHOT_TOOLS.has(name) || (name === 'wait' && hasWaitCondition(input))) &&
    (await autoShotEnabled());
  if (wantShot) {
    // Like a person glancing at the screen after acting: the agent always sees the outcome.
    try {
      const tab = await chrome.tabs.get(tabId);
      if (/^(https?|file):/i.test(tab.url || '') && !RESTRICTED.test(tab.url || '') && !sessions.get(tabId)?.dialog) {
        shot = await captureTab(tab, { marks: true, max: 40 });
      }
    } catch {}
    if (shot && watch?.beforeShotValid) {
      const k = shot.w / Math.max(1, cur.vw);
      const box = (x, y, w, h, pad) => ({ x1: (x - pad) * k, y1: (y - pad) * k, x2: (x + w + pad) * k, y2: (y + h + pad) * k });
      const skip = [];
      // The focused field's ring and blinking caret are not a change: leave that box out of the comparison.
      const fr = cur.focusRect;
      if (fr && fr.w > 0 && fr.h > 0 && fr.w * fr.h < cur.vw * cur.vh * 0.25) skip.push(box(fr.x, fr.y, fr.w, fr.h, 6));
      // Nor is Omni's own pointer (where it was in the earlier screenshot and where it is now), or the hover
      // styling of the button or link under it.
      for (const c of [watch.beforeShot?.cursor, shot.cursor]) if (c) skip.push({ x1: (c.x - 16) * k, y1: (c.y - 16) * k, x2: (c.x + 22) * k, y2: (c.y + 32) * k });
      for (const hr of [watch.before?.hoverRect, cur.hoverRect]) if (hr && hr.w > 0 && hr.h > 0) skip.push(box(hr.x, hr.y, hr.w, hr.h, 4));
      vis = visualDiff(watch.beforeShot.thumb, shot.thumb, skip);
    }
  }
  let eff = null;
  if (effect) {
    const newTabs = (openedBy.get(tabId) || []).filter((t) => t.at >= watch.startedAt);
    const downloads = recentDownloads.filter((d) => d.at >= watch.startedAt);
    eff = await describeEffect(tabId, name, input, watch.before, cur, newTabs, downloads, vis).catch(() => null);
    if (eff) content.push({ type: 'text', text: eff.text });
  }
  if (!shot && (AUTO_SHOT_TOOLS.has(name) || EFFECT_TOOLS.has(name)) && !watch?.blocked) {
    const s = lastShot.get(tabId);
    if (s) s.stale = true; // the page may have changed after that screenshot: no visual baseline any more
  }
  if (shot) {
    if (vis && vis.changed === 0 && eff?.kind !== 'change') {
      content.push({ type: 'text', text: 'The screen looks exactly like your previous screenshot, so it is not attached again (its ref labels still apply).' });
    } else {
      content.push({ type: 'image', mediaType: 'image/jpeg', data: shot.data });
      content.push({ type: 'text', text: `Screenshot after this step, ${shot.w}x${shot.h}px (coordinates for the next click come from this image).${shot.cursor ? POINTER_NOTE : ''}${shot.legend ? '\n' + shot.legend : ''}` });
    }
  }
  watchMarks.set(tabId, {
    at: Date.now(),
    url: cur.url,
    sx: cur.sx,
    sy: cur.sy,
    vw: cur.vw,
    vh: cur.vh,
    title: cur.title,
    dialogs: cur.dialogs || [],
    alerts: cur.alerts || [],
    focus: cur.focus,
    lastAction: name === 'update_user' || name === 'wait' ? watchMarks.get(tabId)?.lastAction || '' : summarizeAction(name, input, result),
  });
}

// Tools that act without moving the pointer: it stays put and says what is going on.
const PULSE_TOOLS = {
  read_page: 'tool.read_page',
  find: 'tool.find',
  get_page_text: 'tool.get_page_text',
  navigate: 'tool.navigate',
  wait: 'tool.wait',
  javascript: 'tool.javascript',
  upload_file: 'tool.upload_file',
  read_console: 'tool.read_console',
  read_network: 'tool.read_network',
};

function pulseLabel(name, input) {
  let label = tr(PULSE_TOOLS[name], name);
  if (name === 'navigate' && input.url) {
    const u = String(input.url).trim();
    label += u === 'back' ? ' ←' : u === 'forward' ? ' →' : u === 'reload' ? ' ⟳' : `: ${u.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0].slice(0, 40)}`;
  } else if (name === 'find' && input.query) label += `: "${String(input.query).slice(0, 28)}"`;
  return label;
}

export async function executeTool(name, input = {}, ctx = {}) {
  const fn = impl[name];
  if (!fn) return fail(`Unknown tool "${name}".`);
  input = input || {};
  try {
    // Pause gate: if user clicked Pause on the tab HUD to take over, wait cleanly until resumed.
    if (ctx?.run) {
      await waitIfPaused(ctx.run);
      const r = runs.get(ctx.run);
      if (r && !['wait', 'tabs_list', 'tabs_close', 'agent_status', 'browsers_list', 'browser_select'].includes(name)) {
        r.step = (r.step || 0) + 1;
        const acted = Number.isInteger(input.tabId) ? input.tabId : r.tabId;
        if (Number.isInteger(input.tabId) && !['tabs_switch', 'tabs_create'].includes(name) && addRunTab(r, input.tabId)) {
          saveRuns();
          announce(ctx.run, r);
          syncOverlay(ctx.run, r, 'start', input.tabId).catch(() => {});
        } else if (isLive(r)) {
          syncOverlay(ctx.run, r, 'state', acted).catch(() => {});
        }
      }
      if (r && PULSE_TOOLS[name] && isLive(r)) cursorPulse(Number.isInteger(input.tabId) ? input.tabId : r.tabId, pulseLabel(name, input));
    }
    const watch = WATCH_TOOLS.has(name) ? await watchBefore(name, input, ctx).catch(() => null) : null;
    if (watch?.block) {
      await watchAfter(watch.tabId, name, input, watch.block, watch).catch(() => {});
      return watch.block;
    }
    let res;
    try {
      res = await fn(input, ctx);
    } catch (e) {
      if (watch?.tabId) await watchAfter(watch.tabId, name, input, fail(e?.message || e), watch).catch(() => {});
      throw e;
    }
    if (watch?.tabId) {
      await watchAfter(watch.tabId, name, input, res, watch).catch(() => {});
      if (watch.note && res && Array.isArray(res.content)) addWatchNote(res.content, watch.note);
    }
    return res;
  } catch (e) {
    let msg = e && e.message ? e.message : String(e);
    if (/Cannot access|cannot be scripted|chrome:\/\//i.test(msg)) msg += ' (This page is protected from extensions.)';
    if (/Another debugger/i.test(msg)) msg += ' (Close DevTools/other debuggers on this tab, or another extension holds it.)';
    return fail(`${name} failed: ${msg}`);
  } finally {
    if (ctx) delete ctx.__watch;
  }
}

// Human-readable description of what an action would touch (for approval prompts).
export async function describeTarget(name, input = {}, ctx = {}) {
  try {
    const tab = await resolveTab(input, ctx);
    let target = null;
    if (input.ref && !RESTRICTED.test(tab.url || '')) {
      const entry = resolveRefEntry(tab.id, input.ref);
      const r = await inPage(tab.id, pageResolveRef, [entry.localRef, false], 'ISOLATED', entry.frameId);
      if (r && !r.error) target = { tag: r.tag, name: r.name };
    } else if (input.coordinate && !RESTRICTED.test(tab.url || '')) {
      const p = toCss(tab.id, input.coordinate);
      target = await inPage(tab.id, pageDescribePoint, [p.x, p.y]);
    }
    let host = '';
    try {
      host = new URL(tab.url).host;
    } catch {}
    return { tabId: tab.id, title: tab.title, url: tab.url, host, target };
  } catch (e) {
    return { error: e.message };
  }
}
