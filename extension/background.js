import { TOOL_DEFS } from './lib/tool-defs.js';
import * as toolsMod from './lib/tools.js';
import {
  executeTool,
  describeTarget,
  beginRun,
  endRun,
  setRunState,
  runInfo,
  touchMcpRun,
  ensurePanelGroup,
  activeRuns,
  togglePauseRun,
  pauseRun,
  resumeRun,
  tabForNotification,
  inspectTabObstacles,
  normalizePlan,
  markRunOrphaned,
  sweepRuns,
  debugAgeRun,
} from './lib/tools.js';
import { needsApproval } from './lib/agent.js';
import { loadSettings } from './lib/storage.js';
import { t, setLang } from './lib/i18n.js';

const VERSION = chrome.runtime.getManifest().version;
const RESTRICTED_URL = /^(chrome|edge|about|devtools|chrome-extension|view-source):|^https:\/\/chromewebstore\.google\.com|^https:\/\/chrome\.google\.com\/webstore/;
const MAX_FEEDBACK_BUFFER = 50;
const MAX_FEEDBACK_HISTORY = 50;
const MAX_EXT_STEPS = 30;

// ------------------------------------------------------------------ external / MCP run state & feedback buffers

const extRuns = new Map(); // runKey -> { run, tabId, groupId, taskName, agentName, client, clientProfile, state, obstacles, mcp, updatedAt }
const handoffWatches = new Map(); // waitId -> { waitId, runKey, tabId, timer, notifId }
const handoffNotifTabs = new Map(); // notifId -> tabId
const pendingFeedbackBuffer = []; // buffered WS user-feedback payloads when bridge is disconnected (max 50)
const extState = {
  run: '',
  client: '',
  clientId: '',
  clientProfile: '',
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
  plan: null,
  tabs: [],
};

function obstacleLabel(kind) {
  const k = String(kind || '').toLowerCase();
  if (k === 'captcha') return t('obstacle.captcha');
  if (k === '2fa' || k === 'otp') return t('obstacle.2fa');
  if (k === 'login') return t('obstacle.login');
  if (k === 'dialog') return t('obstacle.dialog');
  if (k === 'modal') return t('obstacle.modal');
  return kind || 'handoff';
}

function clientOfRun(runKey) {
  const r = runKey ? extRuns.get(runKey) : null;
  if (r?.client) return r.client;
  if (runKey && String(runKey).startsWith('mcp:')) return String(runKey).slice(4);
  if (runKey && localRuns.has(runKey)) return 'local:' + runKey;
  return extState.clientId || undefined;
}

function recordFeedbackEntry(entry) {
  const idx = extState.feedback.findIndex((x) => x.id === entry.id);
  if (idx >= 0) extState.feedback[idx] = { ...extState.feedback[idx], ...entry };
  else if (entry.text) {
    // A status update for a message this panel never saw (sent from elsewhere) has no text: skip it.
    extState.feedback.push(entry);
    if (extState.feedback.length > MAX_FEEDBACK_HISTORY) extState.feedback.shift();
  }
}

function sendWs(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function broadcastExtState() {
  chrome.runtime.sendMessage({ type: 'ext-state-update', state: getExtStateSnapshotSync() }).catch(() => {});
}

function getExtStateSnapshotSync() {
  return {
    run: extState.run,
    client: extState.client,
    clientId: extState.clientId,
    clientProfile: extState.clientProfile,
    tabId: extState.tabId,
    groupId: extState.groupId,
    taskName: extState.taskName,
    state: extState.state,
    active: extState.active,
    paused: extState.paused,
    handoff: extState.handoff,
    obstacles: extState.obstacles.slice(),
    steps: extState.steps.slice(-MAX_EXT_STEPS),
    feedback: extState.feedback.slice(-20),
    plan: extState.plan,
    tabs: Array.isArray(extState.tabs) ? extState.tabs.slice() : [],
  };
}

async function buildExtStateSnapshot() {
  const runs = await activeRuns().catch(() => []);
  const enrichedRuns = runs.map((r) => {
    const meta = extRuns.get(r.run);
    return {
      ...r,
      client: meta?.client || (String(r.run).startsWith('mcp:') ? String(r.run).slice(4) : ''),
      clientProfile: meta?.clientProfile || '',
      obstacles: meta?.obstacles || r.obstacles || [],
    };
  });
  // Hydrate extState if an MCP run was restored in tools.js before extState saw an event.
  const activeMcp = enrichedRuns.find((r) => r.mcp || String(r.run).startsWith('mcp:'));
  if (activeMcp && (!extState.run || extState.run === activeMcp.run)) {
    extState.run = activeMcp.run;
    if (activeMcp.agentName && !extState.client) extState.client = activeMcp.agentName;
    if (activeMcp.client && !extState.clientId) extState.clientId = activeMcp.client;
    if (activeMcp.clientProfile && !extState.clientProfile) extState.clientProfile = activeMcp.clientProfile;
    if (Number.isInteger(activeMcp.tabId)) extState.tabId = activeMcp.tabId;
    if (activeMcp.groupId != null) extState.groupId = activeMcp.groupId;
    if (activeMcp.taskName) extState.taskName = activeMcp.taskName;
    extState.state = activeMcp.state || 'running';
    extState.paused = extState.state === 'paused';
    extState.handoff = extState.state === 'handoff' || (activeMcp.obstacles?.length > 0);
    extState.active = !['done', 'stopped', 'idle'].includes(extState.state);
    if (Array.isArray(activeMcp.tabs)) extState.tabs = activeMcp.tabs;
    if (Array.isArray(activeMcp.obstacles) && activeMcp.obstacles.length) extState.obstacles = activeMcp.obstacles;
  }
  return { ...getExtStateSnapshotSync(), activeRuns: enrichedRuns };
}

async function syncNotchOverlay(tabId, opts = {}) {
  if (!Number.isInteger(tabId)) return;
  try {
    const s = await loadSettings();
    if (s.showCursor === false) return;
    setLang(s.language);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.url || RESTRICTED_URL.test(tab.url)) return;
    const obstacles = Array.isArray(opts.obstacles) ? opts.obstacles : [];
    const firstObs = obstacles[0];
    const obsKind = firstObs?.kind ? obstacleLabel(firstObs.kind) : '';
    const cmd = {
      op: opts.op || 'sync',
      ...(opts.run ? { run: opts.run } : {}),
      ...(opts.state ? { state: opts.state } : {}),
      obstacles,
      feedbackPlaceholder: t('hud.feedbackPh'),
      feedbackSendLabel: t('hud.feedbackSend'),
      handoffLabel: obsKind ? t('handoff.label', { kind: obsKind }) : t('hud.handoff'),
      resumeLabel: t('hud.doneResume'),
      ...(opts.feedbackNotice ? { feedbackNotice: opts.feedbackNotice } : {}),
    };
    if (typeof toolsMod.pageOverlay === 'function') {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: toolsMod.pageOverlay,
        args: [cmd],
        world: 'ISOLATED',
      });
      return;
    }
    // Fallback when pageOverlay is not exported from tools.js: safely sync localized labels/notices if overlay is mounted.
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (c) => {
        const o = window.__omniOverlay;
        if (!o) return false;
        if (c.run) o.run = c.run;
        const inp = o.fbIn || o.fbInput;
        if (inp && c.feedbackPlaceholder) inp.placeholder = c.feedbackPlaceholder;
        if (o.fbSend && c.feedbackSendLabel) o.fbSend.textContent = c.feedbackSendLabel;
        if (o.handoffBtn && c.resumeLabel) o.handoffBtn.textContent = c.resumeLabel;
        if (o.handoffTxt && c.handoffLabel) o.handoffTxt.textContent = c.handoffLabel;
        const hasObs = Array.isArray(c.obstacles) && c.obstacles.length > 0;
        if (o.title && c.handoffLabel && (c.state === 'handoff' || hasObs)) {
          o.title.textContent = c.handoffLabel;
        }
        if (c.feedbackNotice?.text) {
          if (typeof o.showNotice === 'function') {
            o.showNotice(c.feedbackNotice.text, c.feedbackNotice.kind || '');
          } else if (o.fbNotice) {
            o.fbNotice.textContent = c.feedbackNotice.text;
            o.fbNotice.dataset.kind = c.feedbackNotice.kind || '';
            o.fbNotice.classList.add('on');
          }
        }
        return true;
      },
      args: [cmd],
      world: 'ISOLATED',
    });
  } catch {}
}

function handleRunStatusChange(ev) {
  if (!ev || typeof ev !== 'object') return;
  const runKey = String(ev.run || '');
  if (ev.replacedBy) {
    // A quiet run handed its tab to a new run of the same agent: nothing ended from the user's point of view.
    extRuns.delete(runKey);
    sendWs({ type: 'run-status-update', run: runKey, client: runKey.startsWith('mcp:') ? runKey.slice(4) : '', state: 'done', tabId: ev.tabId ?? null, obstacles: [] });
    return;
  }
  const isMcp = !!ev.mcp || runKey.startsWith('mcp:');
  const obstacles = Array.isArray(ev.obstacles) ? ev.obstacles : [];
  const stateVal = ev.state || 'running';
  const prev = runKey ? extRuns.get(runKey) : null;
  const clientId = ev.client || prev?.client || (runKey.startsWith('mcp:') ? runKey.slice(4) : '');
  const clientProfile = ev.clientProfile || prev?.clientProfile || '';

  if (runKey) {
    if (stateVal === 'done' || stateVal === 'stopped') {
      extRuns.delete(runKey);
    } else {
      extRuns.set(runKey, {
        run: runKey,
        tabId: ev.tabId ?? prev?.tabId ?? null,
        groupId: ev.groupId ?? prev?.groupId ?? null,
        taskName: ev.taskName ?? prev?.taskName ?? '',
        agentName: ev.agentName ?? prev?.agentName ?? '',
        client: clientId,
        clientProfile,
        state: stateVal,
        obstacles,
        mcp: isMcp,
        updatedAt: Date.now(),
      });
    }
  }

  if (isMcp) {
    if (runKey) extState.run = runKey;
    if (ev.agentName) extState.client = ev.agentName;
    if (clientId) extState.clientId = clientId;
    if (clientProfile) extState.clientProfile = clientProfile;
    if (Number.isInteger(ev.tabId)) extState.tabId = ev.tabId;
    if (ev.groupId !== undefined) extState.groupId = ev.groupId;
    if (ev.taskName !== undefined) extState.taskName = ev.taskName || '';
    extState.state = stateVal;
    extState.paused = stateVal === 'paused';
    extState.handoff = stateVal === 'handoff' || obstacles.length > 0;
    extState.active = !['done', 'stopped', 'idle'].includes(stateVal);
    extState.obstacles = ['done', 'stopped', 'idle'].includes(stateVal) ? [] : obstacles;
    // Run events carry tab ids only; the tab list with titles comes from the runs list (broadcast with every event).
    if (Array.isArray(ev.tabs) && ev.tabs.every((x) => x && typeof x === 'object')) extState.tabs = ev.tabs;

    sendWs({
      type: 'run-status-update',
      run: runKey,
      client: clientId,
      state: stateVal,
      tabId: ev.tabId ?? null,
      groupId: ev.groupId ?? null,
      taskName: ev.taskName || '',
      obstacles,
    });

    if (Number.isInteger(ev.tabId) && !['done', 'stopped', 'idle'].includes(stateVal)) {
      syncNotchOverlay(ev.tabId, { run: runKey, state: stateVal, obstacles }).catch(() => {});
    }
  }

  broadcastExtState();
}

if (typeof toolsMod.onRunStatusChange === 'function') {
  toolsMod.onRunStatusChange(handleRunStatusChange);
}

async function dispatchWsFeedback(payload, tabIdForNotice) {
  const entry = {
    id: payload.id,
    text: payload.text,
    source: payload.source || 'sidepanel',
    run: payload.run || '',
    client: payload.client || '',
    status: 'queued',
    ts: payload.ts || Date.now(),
  };
  if (sendWs(payload)) {
    recordFeedbackEntry(entry);
    broadcastExtState();
    if (Number.isInteger(tabIdForNotice)) {
      syncNotchOverlay(tabIdForNotice, {
        run: payload.run,
        obstacles: extState.obstacles,
        feedbackNotice: { text: t('fb.notchQueued'), kind: 'queued' },
      }).catch(() => {});
    }
    return { ok: true, id: entry.id, status: 'queued' };
  }
  entry.status = 'buffered';
  if (pendingFeedbackBuffer.length >= MAX_FEEDBACK_BUFFER) pendingFeedbackBuffer.shift();
  pendingFeedbackBuffer.push(payload);
  recordFeedbackEntry(entry);
  broadcastExtState();
  if (Number.isInteger(tabIdForNotice)) {
    syncNotchOverlay(tabIdForNotice, {
      run: payload.run,
      obstacles: extState.obstacles,
      feedbackNotice: { text: t('fb.notchBuffered'), kind: 'buffered' },
    }).catch(() => {});
  }
  return { ok: true, id: entry.id, status: 'buffered' };
}

function flushPendingFeedback(sock) {
  if (!sock || sock.readyState !== WebSocket.OPEN || !pendingFeedbackBuffer.length) return;
  const items = pendingFeedbackBuffer.splice(0);
  for (const item of items) {
    try {
      sock.send(JSON.stringify(item));
      recordFeedbackEntry({ id: item.id, status: 'queued' });
    } catch {
      if (pendingFeedbackBuffer.length < MAX_FEEDBACK_BUFFER) pendingFeedbackBuffer.push(item);
    }
  }
  broadcastExtState();
}

function isBrokerControlledRun(runKey) {
  if (!runKey) return false;
  const k = String(runKey);
  return k.startsWith('mcp:') || k.startsWith('local:') || localRuns.has(k);
}

function isApiRunKey(runKey) {
  if (!runKey) return false;
  const k = String(runKey);
  return !k.startsWith('mcp:') && !k.startsWith('local:') && !localRuns.has(k);
}

// ------------------------------------------------------------------ side panel + menus

async function setup() {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  setLang((await loadSettings()).language);
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'omni-send', title: t('ctx.send'), contexts: ['selection'] });
  });
  chrome.alarms.create('omni-bridge', { periodInMinutes: 0.5 });
}
chrome.runtime.onInstalled.addListener((details) => {
  setup();
  if (details?.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('setup.html') }).catch(() => {});
  }
});
chrome.runtime.onStartup.addListener(setup);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'omni-send') return;
  // open() must run synchronously inside the user gesture; the panel then shows the message being delivered.
  if (Number.isInteger(tab?.windowId)) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  sendSelectionToAgent(info.selectionText, tab).catch(() => {});
});

// Right-click → "Send to the agent": the selected text goes, as a message from the user, to the agent
// working in that tab (or else the one the side panel follows), the same way as the panel's message box.
async function sendSelectionToAgent(selection, tab) {
  const text = String(selection || '').replace(/\s+/g, ' ').trim().slice(0, 3000);
  if (!text) return { ok: false, status: 'empty' };
  const agents = (await activeRuns().catch(() => [])).filter((r) => r.mcp && r.state !== 'done');
  const inTab = (r) => r.tabId === tab?.id || (Array.isArray(r.tabs) && r.tabs.some((x) => x.id === tab?.id));
  const target = agents.find(inTab) || agents.find((r) => r.run === extState.run) || agents.find((r) => r.state !== 'idle') || agents[0];
  if (!target) {
    if (chrome.notifications) {
      chrome.notifications
        .create(`omni-noagent-${Date.now()}`, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: 'Omni Browser Agent', message: t('ctx.noAgent') })
        .catch(() => {});
    }
    return { ok: false, status: 'no-agent' };
  }
  const page = String(tab?.title || tab?.url || '').replace(/^(?:🟠|🟡|⏸)\s+/, '');
  const client = clientOfRun(target.run);
  const payload = {
    type: 'user-feedback',
    id: `fb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    text: t('ctx.sendPrompt', { title: page, text }),
    source: 'notch',
    run: target.run,
    ...(client ? { client } : {}),
    ...(Number.isInteger(tab?.id) ? { tabId: tab.id } : {}),
    ...(target.taskName ? { taskName: target.taskName } : {}),
    ts: Date.now(),
  };
  return await dispatchWsFeedback(payload, inTab(target) ? tab.id : target.tabId);
}

chrome.notifications?.onClicked?.addListener(async (notifId) => {
  let tabId = tabForNotification(notifId);
  if (!Number.isInteger(tabId) && handoffNotifTabs.has(notifId)) {
    tabId = handoffNotifTabs.get(notifId);
    handoffNotifTabs.delete(notifId);
  }
  chrome.notifications.clear(notifId).catch(() => {});
  if (!Number.isInteger(tabId)) return;
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
  if (tab?.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
});

// ------------------------------------------------------------------ messages from the side panel & page notch

async function handleStopRun(msg, sender) {
  const runKey = msg.run ? String(msg.run) : '';
  stopHandoffWatchesForRun(runKey);
  const run = runKey ? localRuns.get(runKey) : null;
  if (run) {
    for (const r of run.approvals.values()) r('deny');
    sendWs({ type: 'agent-stop', runId: runKey });
  }
  chrome.runtime.sendMessage({ type: 'stop-run', run: runKey }).catch(() => {});
  if (runKey && runKey.startsWith('mcp:')) {
    await endRun(runKey).catch(() => {});
    sendWs({
      type: 'run-control',
      action: 'stop',
      run: runKey,
      client: runKey.slice(4),
      tabId: msg.tabId ?? sender?.tab?.id ?? extState.tabId ?? undefined,
      reason: 'user',
      ts: Date.now(),
    });
  }
  if (!runKey || extState.run === runKey) {
    extRuns.delete(runKey);
    extState.active = false;
    extState.paused = false;
    extState.handoff = false;
    extState.state = 'stopped';
    extState.obstacles = [];
    broadcastExtState();
  }
  return true;
}

async function handleHandoffDone(msg, sender) {
  const runKey = String(msg.run || extState.run || '').trim();
  stopHandoffWatchesForRun(runKey);
  if (runKey) await resumeRun(runKey).catch(() => false);
  const meta = runKey ? extRuns.get(runKey) : null;
  if (meta) {
    meta.state = 'running';
    meta.obstacles = [];
  }
  if (!runKey || extState.run === runKey) {
    extState.paused = false;
    extState.handoff = false;
    extState.state = 'running';
    extState.obstacles = [];
    if (extState.run) extState.active = true;
  }
  const tabId = msg.tabId ?? sender?.tab?.id ?? meta?.tabId ?? extState.tabId ?? undefined;
  const text = String(msg.text || 'Completed manual handoff, please continue.').trim().slice(0, 4000);
  if (!runKey || runKey.startsWith('mcp:') || localRuns.has(runKey) || runKey.startsWith('local:')) {
    sendWs({
      type: 'run-control',
      action: 'handoff_done',
      source: msg.type === 'handoff-done-from-panel' ? 'sidepanel' : 'notch',
      run: runKey || undefined,
      client: clientOfRun(runKey),
      tabId,
      text,
      reason: 'handoff_done',
      ts: Date.now(),
    });
  }
  if (Number.isInteger(tabId)) {
    syncNotchOverlay(tabId, {
      run: runKey,
      state: 'running',
      obstacles: [],
      feedbackNotice: { text: t('hud.resume'), kind: 'delivered' },
    }).catch(() => {});
  }
  broadcastExtState();
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'tool') {
    executeTool(msg.name, msg.input, msg.ctx || {}).then(sendResponse);
    return true;
  }
  // Side panel runs: bind the chat to its task-specific working tab and tab group, so the user can keep using other tabs.
  if (msg.type === 'panel-group') {
    ensurePanelGroup({ tabId: msg.tabId, windowId: msg.windowId, title: msg.title }).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg.type === 'run-begin') {
    beginRun(msg.run, { tabId: msg.tabId, windowId: msg.windowId, title: msg.title, task: msg.task ?? msg.title, url: msg.url }).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg.type === 'run-end') {
    endRun(msg.run).then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }
  if (msg.type === 'run-state') {
    setRunState(msg.run, msg.state).then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }
  if (msg.type === 'run-info') {
    runInfo(msg.run).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg.type === 'runs-list') {
    activeRuns().then(sendResponse, () => sendResponse([]));
    return true;
  }
  if (msg.type === 'debug-age-run') {
    // Test hook: only the extension's own pages (not scripts injected into web pages) may age a run.
    if (sender?.id !== chrome.runtime.id || !String(sender?.url || '').startsWith(chrome.runtime.getURL(''))) return;
    debugAgeRun(String(msg.run || ''), msg.ms).then(sendResponse, () => sendResponse('error'));
    return true;
  }
  if (msg.type === 'debug-ctx-send') {
    // Test hook for the right-click menu, which tests cannot click.
    if (sender?.id !== chrome.runtime.id || !String(sender?.url || '').startsWith(chrome.runtime.getURL(''))) return;
    chrome.tabs
      .get(msg.tabId)
      .catch(() => null)
      .then((tab) => sendSelectionToAgent(msg.text, tab))
      .then(sendResponse, (e) => sendResponse({ ok: false, error: e?.message || 'error' }));
    return true;
  }
  if (msg.type === 'debug-client-gone') {
    if (sender?.id !== chrome.runtime.id || !String(sender?.url || '').startsWith(chrome.runtime.getURL(''))) return;
    markRunOrphaned(String(msg.run || '')).then(sendResponse, () => sendResponse(false));
    return true;
  }
  if (msg.type === 'runs-idle') {
    chrome.action.setBadgeText({ text: state === 'on' ? 'MCP' : '' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#16a34a' }).catch(() => {});
    return;
  }
  if (msg.type === 'get-ext-state' || msg.type === 'ext-state-get') {
    buildExtStateSnapshot().then(sendResponse, () => sendResponse(getExtStateSnapshotSync()));
    return true;
  }
  if (msg.type === 'ext-state-clear') {
    extState.steps = [];
    extState.feedback = [];
    extState.obstacles = [];
    extState.plan = null;
    extState.active = false;
    broadcastExtState();
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'toggle-pause-from-page') {
    (async () => {
      const res = await togglePauseRun(msg.run).catch(() => ({ paused: false, ok: false }));
      const runKey = msg.run ? String(msg.run) : '';
      if (res?.ok && isBrokerControlledRun(runKey)) {
        sendWs({
          type: 'run-control',
          action: res.paused ? 'pause' : 'resume',
          run: runKey,
          client: clientOfRun(runKey),
          tabId: sender?.tab?.id ?? extState.tabId ?? undefined,
          reason: 'user',
          ts: Date.now(),
        });
      }
      if (res?.ok && (!runKey || extState.run === runKey)) {
        extState.paused = !!res.paused;
        extState.state = res.paused ? 'paused' : 'running';
        broadcastExtState();
      }
      return res;
    })().then(sendResponse);
    return true;
  }
  if (msg.type === 'run-pause' || msg.type === 'pause-run') {
    (async () => {
      const runKey = String(msg.run || extState.run || '').trim();
      const ok = runKey ? await pauseRun(runKey).catch(() => false) : false;
      if (isBrokerControlledRun(runKey)) {
        sendWs({
          type: 'run-control',
          action: 'pause',
          run: runKey,
          client: clientOfRun(runKey),
          tabId: msg.tabId ?? extState.tabId ?? undefined,
          reason: 'user',
          ts: Date.now(),
        });
      }
      if (!runKey || extState.run === runKey) {
        extState.paused = true;
        extState.state = 'paused';
        broadcastExtState();
      }
      return ok;
    })().then(sendResponse);
    return true;
  }
  if (msg.type === 'run-resume' || msg.type === 'resume-run') {
    (async () => {
      const runKey = String(msg.run || extState.run || '').trim();
      const ok = runKey ? await resumeRun(runKey).catch(() => false) : false;
      if (isBrokerControlledRun(runKey)) {
        sendWs({
          type: 'run-control',
          action: 'resume',
          run: runKey,
          client: clientOfRun(runKey),
          tabId: msg.tabId ?? extState.tabId ?? undefined,
          reason: 'user',
          ts: Date.now(),
        });
      }
      if (!runKey || extState.run === runKey) {
        extState.paused = false;
        extState.handoff = false;
        extState.state = 'running';
        if (extState.run) extState.active = true;
        broadcastExtState();
      }
      return ok;
    })().then(sendResponse);
    return true;
  }
  if (msg.type === 'stop-from-page' || msg.type === 'stop-ext-run') {
    handleStopRun(msg, sender).then(sendResponse, () => sendResponse(false));
    return true;
  }
  if (msg.type === 'feedback-from-page') {
    (async () => {
      const text = String(msg.text || '').trim().slice(0, 4000);
      if (!text) return { ok: false, status: 'error', error: 'Empty feedback' };
      const id = msg.id || `fb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const ts = Number(msg.ts) || Date.now();
      let runKey = String(msg.run || '').trim();
      if (!runKey) {
        const list = await activeRuns().catch(() => []);
        const apiRun = list.find((r) => isApiRunKey(r.run));
        if (apiRun) runKey = apiRun.run;
      }
      // Dual routing (§3.2 #1): side-panel API runs receive guidance directly without requiring WS bridge.
      if (isApiRunKey(runKey)) {
        chrome.runtime.sendMessage({ type: 'run-guidance', run: runKey, text, source: 'notch', id, ts }).catch(() => {});
        if (Number.isInteger(sender?.tab?.id)) {
          syncNotchOverlay(sender.tab.id, {
            run: runKey,
            feedbackNotice: { text: t('fb.notchDelivered'), kind: 'delivered' },
          }).catch(() => {});
        }
        return { ok: true, id, status: 'delivered' };
      }
      const targetRun = runKey || extState.run || '';
      const payload = {
        type: 'user-feedback',
        id,
        text,
        source: 'notch',
        ...(targetRun ? { run: targetRun } : {}),
        ...(clientOfRun(targetRun) ? { client: clientOfRun(targetRun) } : {}),
        ...(Number.isInteger(sender?.tab?.id) ? { tabId: sender.tab.id } : Number.isInteger(extState.tabId) ? { tabId: extState.tabId } : {}),
        ...(extState.taskName ? { taskName: extState.taskName } : {}),
        ts,
      };
      return await dispatchWsFeedback(payload, sender?.tab?.id ?? extState.tabId);
    })().then(sendResponse, (e) => sendResponse({ ok: false, status: 'error', error: e?.message || 'Error' }));
    return true;
  }
  if (msg.type === 'feedback-from-panel' || msg.type === 'send-feedback') {
    (async () => {
      const text = String(msg.text || '').trim().slice(0, 4000);
      if (!text) return { ok: false, status: 'error', error: 'Empty feedback' };
      const id = msg.id || `fb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const ts = Number(msg.ts) || Date.now();
      const targetRun = String(msg.run || extState.run || '').trim();
      if (isApiRunKey(targetRun)) {
        chrome.runtime.sendMessage({ type: 'run-guidance', run: targetRun, text, source: msg.source || 'sidepanel', id, ts }).catch(() => {});
        return { ok: true, id, status: 'delivered' };
      }
      const client = msg.client || clientOfRun(targetRun);
      const tabId = Number.isInteger(msg.tabId) ? msg.tabId : Number.isInteger(extState.tabId) ? extState.tabId : undefined;
      const payload = {
        type: 'user-feedback',
        id,
        text,
        source: msg.source === 'notch' ? 'notch' : 'sidepanel',
        ...(targetRun ? { run: targetRun } : {}),
        ...(client ? { client } : {}),
        ...(Number.isInteger(tabId) ? { tabId } : {}),
        ...(msg.taskName || extState.taskName ? { taskName: msg.taskName || extState.taskName } : {}),
        ts,
      };
      return await dispatchWsFeedback(payload, tabId);
    })().then(sendResponse, (e) => sendResponse({ ok: false, status: 'error', error: e?.message || 'Error' }));
    return true;
  }
  if (msg.type === 'handoff-done-from-page' || msg.type === 'handoff-done-from-panel') {
    handleHandoffDone(msg, sender).then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'describe') {
    describeTarget(msg.name, msg.input, msg.ctx || {}).then(sendResponse);
    return true;
  }
  if (msg.type === 'bridge-status') {
    sendResponse(bridgeStatus());
    // The panel was just opened: if the bridge is down, try again right away instead of waiting for the backoff.
    if (state !== 'on' && state !== 'connecting') {
      retryDelay = 1000;
      reconnectSoon(0);
    }
    return;
  }
  if (msg.type === 'scan-local-servers') {
    scanLocalServers().then(sendResponse, () => sendResponse([]));
    return true;
  }
  if (msg.type === 'settings-changed') {
    loadSettings().then((s) => {
      const before = t('ctx.send');
      setLang(s.language);
      if (t('ctx.send') !== before) setup();
    });
    if (ws && ws.readyState === WebSocket.OPEN && currentUrl === targetUrlCache) sendHello(ws);
    reconnectSoon(100);
    return;
  }
});

// Direct local model server scan (works even without the bridge running).
async function probeJson(url, ms = 1200) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function scanLocalServers() {
  const [ollama, lm] = await Promise.all([
    probeJson('http://127.0.0.1:11434/api/tags'),
    probeJson('http://127.0.0.1:1234/v1/models'),
  ]);
  const out = [];
  if (ollama && Array.isArray(ollama.models)) {
    const models = ollama.models.map((m) => m.name).filter(Boolean);
    out.push({
      id: 'ollama',
      name: 'Ollama',
      mode: 'api-local',
      preset: 'ollama',
      baseUrl: 'http://localhost:11434/v1',
      models,
      note: models.length ? `${models.length} model` : 'http://localhost:11434',
    });
  }
  if (lm && Array.isArray(lm.data)) {
    const models = lm.data.map((m) => m.id).filter(Boolean);
    out.push({
      id: 'lmstudio',
      name: 'LM Studio',
      mode: 'api-local',
      preset: 'lmstudio',
      baseUrl: 'http://localhost:1234/v1',
      models,
      note: models.length ? `${models.length} model` : 'http://localhost:1234',
    });
  }
  return out;
}

// ------------------------------------------------------------------ MCP bridge (WebSocket client)
// The local mcp/server.js broker accepts this connection and forwards tool calls from any MCP client
// (Claude Code, Codex, Cursor, Antigravity, Claude Desktop…) or HTTP. It also runs "local AI" agents
// (CLI tools installed on this computer) on behalf of the side panel.

let ws = null;
let state = 'off'; // off | connecting | on | error
let lastError = '';
let retryTimer = null;
let retryDelay = 1000;
const MAX_RETRY_MS = 3000;
let pingTimer = null;
let currentUrl = '';
let targetUrlCache = '';
let selfId = '';
let browserList = [];
let agents = null;
let serverPath = '';
let connectInFlight = null;
let connectAgain = false;
const OS_NAMES = { win: 'Windows', mac: 'macOS', linux: 'Linux', cros: 'ChromeOS', android: 'Android' };
const activity = []; // recent external calls

function bridgeStatus() {
  return { state, error: lastError, url: currentUrl.replace(/token=[^&]*/, 'token=…'), activity: activity.slice(-30), selfId, browsers: browserList, agents, serverPath, extensionId: chrome.runtime.id };
}

function broadcast() {
  chrome.runtime.sendMessage({ type: 'bridge-update', status: bridgeStatus() }).catch(() => {});
  chrome.action.setBadgeText({ text: state === 'on' ? 'MCP' : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#16a34a' }).catch(() => {});
}

function closeSocket() {
  clearInterval(pingTimer);
  pingTimer = null;
  if (ws) {
    ws.onclose = ws.onerror = ws.onmessage = ws.onopen = null;
    try {
      ws.close();
    } catch {}
  }
  ws = null;
}

function reconnectSoon(ms) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connectBridge, ms);
}

function modelLabel(s) {
  const p = s.profiles.find((x) => x.id === (s.browserDefaultProfileId || s.activeProfileId)) || s.profiles[0];
  if (!p) return '';
  return p.kind === 'local' ? `${p.name}${p.model && p.model !== 'default' ? ' · ' + p.model : ''} (local)` : `${p.model || p.name} (${p.name})`;
}

async function sendHello(sock) {
  if (!sock || sock.readyState !== WebSocket.OPEN) return;
  if (sock.__helloInFlight) {
    sock.__helloAgain = true;
    return sock.__helloInFlight;
  }
  sock.__helloInFlight = (async () => {
    do {
      sock.__helloAgain = false;
      const [s, info] = await Promise.all([loadSettings(), chrome.runtime.getPlatformInfo().catch(() => ({}))]);
      if (sock.readyState !== WebSocket.OPEN || ws !== sock) return;
      sock.send(
        JSON.stringify({
          type: 'hello',
          version: VERSION,
          browser: {
            id: s.browserId,
            os: info.os || '',
            ua: navigator.userAgent,
            label: (s.mcp.label || '').trim() || `Chrome · ${OS_NAMES[info.os] || info.os || 'PC'}`,
            model: modelLabel(s),
          },
          tools: TOOL_DEFS,
        }),
      );
    } while (sock.__helloAgain && sock.readyState === WebSocket.OPEN && ws === sock);
  })().finally(() => {
    sock.__helloInFlight = null;
  });
  return sock.__helloInFlight;
}

function healthUrlFor(wsUrl) {
  try {
    const u = new URL(wsUrl);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '/health';
    u.search = '';
    return u.toString();
  } catch {
    return null;
  }
}

async function connectBridge() {
  if (connectInFlight) {
    connectAgain = true;
    return connectInFlight;
  }
  connectInFlight = (async () => {
    clearTimeout(retryTimer);
    const s = await loadSettings();
    setLang(s.language);
    const mcp = s.mcp;
    const target = mcp.enabled && mcp.url ? (mcp.token ? `${mcp.url}${mcp.url.includes('?') ? '&' : '?'}token=${encodeURIComponent(mcp.token)}` : mcp.url) : '';
    targetUrlCache = target;
    if (!target) {
      closeSocket();
      state = 'off';
      lastError = '';
      currentUrl = '';
      browserList = [];
      broadcast();
      return;
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) && target === currentUrl) return;
    closeSocket();
    currentUrl = target;
    // Probe /health before opening a WebSocket so Chrome's chrome://extensions Errors list stays clean when the bridge is not running.
    const healthUrl = healthUrlFor(target);
    if (healthUrl) {
      const ok = await probeJson(healthUrl, 1200);
      if (!ok) {
        state = 'error';
        lastError = 'unreachable';
        broadcast();
        retryDelay = Math.min(Math.round(retryDelay * 1.5), MAX_RETRY_MS);
        return reconnectSoon(retryDelay);
      }
    }
    state = 'connecting';
    broadcast();
    let sock;
    try {
      sock = new WebSocket(target);
    } catch (e) {
      state = 'error';
      lastError = e.message;
      broadcast();
      retryDelay = Math.min(Math.round(retryDelay * 1.5), MAX_RETRY_MS);
      return reconnectSoon(retryDelay);
    }
    ws = sock;
    sock.onopen = async () => {
      if (ws !== sock) return;
      state = 'on';
      lastError = '';
      retryDelay = 1000;
      await sendHello(sock);
      if (ws !== sock || sock.readyState !== WebSocket.OPEN) return;
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (sock.readyState === WebSocket.OPEN) sock.send('{"type":"ping"}'); // also keeps the service worker alive
      }, 20000);
      broadcast();
    };
    sock.onmessage = async (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'call') handleCall(sock, msg);
      else if (msg.type === 'status-query') {
        handleStatusQuery(sock, msg);
      } else if (msg.type === 'handoff-wait-start') {
        handleHandoffWaitStart(sock, msg);
      } else if (msg.type === 'handoff-wait-stop') {
        stopHandoffWatch(msg.waitId);
      } else if (msg.type === 'welcome') {
        selfId = msg.id;
        serverPath = msg.serverPath || '';
        flushPendingFeedback(sock);
        broadcast();
      } else if (msg.type === 'browsers') {
        browserList = msg.browsers || [];
        selfId = msg.self || selfId;
        broadcast();
      } else if (msg.type === 'agents') {
        agents = msg.agents || [];
        broadcast();
      } else if (msg.type === 'mcp-configured') {
        chrome.runtime.sendMessage({ type: 'mcp-configured', ...msg }).catch(() => {});
      } else if (msg.type === 'desktop-event') {
        if (msg.client) extState.client = msg.client;
        if (msg.phase === 'start' && msg.call) {
          extState.active = true;
          extState.state = 'running';
          extState.steps.push({ id: msg.call.id, call: msg.call, ok: undefined, ms: null, at: Date.now() });
          if (extState.steps.length > 30) extState.steps.shift();
          activity.push({ id: msg.call.id, name: msg.call.name, input: summarize(msg.call.input), at: Date.now(), client: msg.client || 'mcp' });
          if (activity.length > 100) activity.shift();
        } else if (msg.phase === 'done' && msg.call) {
          const hit = extState.steps.find((x) => x.id === msg.call.id);
          if (hit) {
            hit.ok = !!msg.ok;
            hit.ms = msg.ms;
          } else {
            extState.steps.push({ id: msg.call.id, call: msg.call, ok: !!msg.ok, ms: msg.ms, at: Date.now() });
          }
          const aHit = activity.find((x) => x.id === msg.call.id);
          if (aHit) {
            aHit.ok = !!msg.ok;
            aHit.ms = msg.ms;
          }
          extState.active = extState.steps.some((x) => x.ok === undefined);
        }
        chrome.runtime.sendMessage({ type: 'mcp-event', ...msg }).catch(() => {});
        broadcastExtState();
        broadcast();
      } else if (msg.type === 'feedback-ack') {
        if (msg.id) recordFeedbackEntry({ id: msg.id, status: 'queued' });
        chrome.runtime.sendMessage({ type: 'feedback-status', id: msg.id, status: 'queued', queued: msg.queued }).catch(() => {});
        broadcastExtState();
      } else if (msg.type === 'feedback-delivered') {
        const ids = Array.isArray(msg.ids) ? msg.ids : [];
        const deliveredAt = msg.deliveredAt || Date.now();
        for (const id of ids) recordFeedbackEntry({ id, status: 'delivered', deliveredAt });
        if (msg.held?.name) {
          // The bridge held the agent's next action back so it reads the message first: show that step too.
          const hid = 'held_' + deliveredAt;
          extState.steps.push({ id: hid, call: { id: hid, name: String(msg.held.name), input: msg.held.input || {} }, ok: false, ms: 0, watch: 'held' });
          if (extState.steps.length > MAX_EXT_STEPS) extState.steps.shift();
        }
        chrome.runtime
          .sendMessage({
            type: 'feedback-status',
            ids,
            status: 'delivered',
            client: msg.client || '',
            clientName: msg.clientName || '',
            deliveredAt,
          })
          .catch(() => {});
        broadcastExtState();
        const noticeTabId = extState.tabId;
        if (Number.isInteger(noticeTabId)) {
          syncNotchOverlay(noticeTabId, {
            run: extState.run,
            obstacles: extState.obstacles,
            feedbackNotice: { text: t('fb.notchDelivered'), kind: 'delivered' },
          }).catch(() => {});
        }
      } else if (msg.type === 'agent-event') {
        const run = localRuns.get(msg.runId);
        if (run) {
          try {
            run.port.postMessage({ type: 'event', runId: msg.runId, event: msg.event });
          } catch {}
          if (msg.event?.kind === 'done') {
            localRuns.delete(msg.runId);
            endRun(msg.runId).catch(() => {});
          }
        }
      } else if (msg.type === 'client-gone') {
        // That agent's MCP process exited: its run goes quiet now, so its next process takes the same tab back.
        if (msg.client) markRunOrphaned('mcp:' + String(msg.client)).catch(() => {});
      } else if (msg.type === 'reload') {
        chrome.runtime.reload();
      } else if (msg.type === 'error') {
        lastError = msg.message || 'Broker error';
        broadcast();
      }
    };
    sock.onerror = () => {
      lastError = 'unreachable'; // translated by the panel
    };
    sock.onclose = (ev) => {
      clearInterval(pingTimer);
      clearAllHandoffWatches();
      if (ws !== sock) return;
      ws = null;
      state = 'error';
      if (ev.code === 4001) lastError = 'untrusted';
      for (const [runId, run] of localRuns) {
        try {
          run.port.postMessage({ type: 'event', runId, event: { kind: 'done', error: t('bridge.lost') } });
        } catch {}
        endRun(runId).catch(() => {});
      }
      localRuns.clear();
      broadcast();
      reconnectSoon(retryDelay);
      retryDelay = Math.min(Math.round(retryDelay * 1.5), MAX_RETRY_MS);
    };
  })().finally(() => {
    connectInFlight = null;
    if (connectAgain) {
      connectAgain = false;
      connectBridge();
    }
  });
  return connectInFlight;
}

function isAuthLikeUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const pathAndQuery = `${u.pathname}${u.search}`.toLowerCase();
    if (/^(accounts|signin|login|auth|sso|id)\./.test(host)) return true;
    if (/\/(signin|sign-in|login|log-in|auth|oauth|sso|challenge|verify|verification|2fa|otp|mfa|captcha|checkpoint|cdn-cgi\/challenge)(\/|\?|$)/i.test(pathAndQuery)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function stopHandoffWatch(waitId) {
  if (!waitId) return;
  const w = handoffWatches.get(waitId);
  if (!w) return;
  handoffWatches.delete(waitId);
  if (w.timer) clearInterval(w.timer);
  if (w.notifId) {
    handoffNotifTabs.delete(w.notifId);
    chrome.notifications?.clear?.(w.notifId).catch(() => {});
  }
}

function stopHandoffWatchesForRun(runKey) {
  for (const [waitId, w] of [...handoffWatches.entries()]) {
    if (!runKey || !w.runKey || w.runKey === runKey) stopHandoffWatch(waitId);
  }
}

function clearAllHandoffWatches() {
  for (const waitId of [...handoffWatches.keys()]) stopHandoffWatch(waitId);
}

async function handleHandoffWaitStart(sock, msg) {
  const waitId = String(msg.waitId || '');
  if (!waitId) return;
  stopHandoffWatch(waitId);

  const runKey = String(msg.run || (msg.client ? `mcp:${msg.client}` : extState.run || '')).trim();
  const info = runKey ? await runInfo(runKey).catch(() => null) : null;
  const meta = runKey ? extRuns.get(runKey) : null;
  let tabId = Number.isInteger(msg.tabId) ? msg.tabId : info?.tabId ?? meta?.tabId ?? extState.tabId ?? null;
  if (!Number.isInteger(tabId)) {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    if (activeTab?.id != null) tabId = activeTab.id;
  }

  const reason = String(msg.reason || '').trim();
  const existingObs = Array.isArray(meta?.obstacles) && meta.obstacles.length
    ? meta.obstacles
    : Array.isArray(info?.obstacles) && info.obstacles.length
      ? info.obstacles
      : Array.isArray(extState.obstacles) && extState.obstacles.length
        ? extState.obstacles
        : [];
  const obstacles = existingObs.length ? existingObs : [{ kind: 'handoff', detail: reason || t('handoff.detail') }];

  if (runKey) {
    if (meta) {
      meta.state = 'handoff';
      meta.obstacles = obstacles;
      if (Number.isInteger(tabId)) meta.tabId = tabId;
    }
    setRunState(runKey, 'handoff').catch(() => {});
  }
  if (!runKey || !extState.run || extState.run === runKey) {
    if (runKey) extState.run = runKey;
    if (msg.clientName) extState.client = msg.clientName;
    if (msg.client) extState.clientId = msg.client;
    if (Number.isInteger(tabId)) extState.tabId = tabId;
    extState.active = true;
    extState.paused = false;
    extState.handoff = true;
    extState.state = 'handoff';
    extState.obstacles = obstacles;
  }
  if (Number.isInteger(tabId)) {
    syncNotchOverlay(tabId, { run: runKey, state: 'handoff', obstacles }).catch(() => {});
  }
  broadcastExtState();

  if (msg.focus !== false && Number.isInteger(tabId)) {
    const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
    if (tab?.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }

  let notifId = '';
  if (msg.notify !== false && chrome.notifications) {
    try {
      notifId = `omni-handoff-${waitId}`;
      if (Number.isInteger(tabId)) handoffNotifTabs.set(notifId, tabId);
      const who = msg.clientName || extState.client || 'Omni Browser Agent';
      await chrome.notifications.create(notifId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: `${who} · ${t('hud.handoff')}`,
        message: reason || t('handoff.detail'),
      });
    } catch {
      notifId = '';
    }
  }

  const entry = { waitId, runKey, tabId, timer: null, notifId };
  handoffWatches.set(waitId, entry);

  if (msg.autoDetect === false || !Number.isInteger(tabId)) return;

  const expectUrl = String(msg.expectUrl || '').trim().toLowerCase();
  const initial = await inspectTabObstacles(tabId).catch(() => ({ ok: false, restricted: false, closed: false, url: '', obstacles: [] }));
  if (!handoffWatches.has(waitId)) return;
  const initialUrl = initial.url || '';
  const initialObstaclesCount = Array.isArray(initial.obstacles) ? initial.obstacles.length : 0;
  let clearStreak = 0;
  let checking = false;

  const finishWatch = (event, payload = {}) => {
    if (!handoffWatches.has(waitId)) return;
    stopHandoffWatch(waitId);
    if (event !== 'tab_closed') {
      if (runKey) {
        const m = extRuns.get(runKey);
        if (m) {
          m.state = 'running';
          m.obstacles = [];
        }
        setRunState(runKey, 'running').catch(() => {});
      }
      if (!runKey || extState.run === runKey) {
        extState.handoff = false;
        extState.state = 'running';
        extState.obstacles = [];
      }
      if (Number.isInteger(tabId)) {
        syncNotchOverlay(tabId, { run: runKey, state: 'running', obstacles: [] }).catch(() => {});
      }
      broadcastExtState();
    }
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(
        JSON.stringify({
          type: 'handoff-wait-event',
          waitId,
          event,
          run: runKey || undefined,
          client: msg.client || undefined,
          tabId,
          ...payload,
        }),
      );
    }
  };

  entry.timer = setInterval(async () => {
    if (checking || !handoffWatches.has(waitId)) return;
    checking = true;
    try {
      const snap = await inspectTabObstacles(tabId);
      if (!handoffWatches.has(waitId)) return;
      if (snap.closed) {
        finishWatch('tab_closed', { detail: 'Watched tab was closed.' });
        return;
      }
      if (snap.status && snap.status !== 'complete') {
        clearStreak = 0;
        return;
      }
      const curUrl = snap.url || '';
      const obsCount = Array.isArray(snap.obstacles) ? snap.obstacles.length : 0;
      if (expectUrl) {
        if (curUrl.toLowerCase().includes(expectUrl) && obsCount === 0) {
          finishWatch('url_matched', { url: curUrl, title: snap.title || '', detail: `Tab reached expected URL matching "${msg.expectUrl}".` });
        }
        return;
      }
      if (curUrl && initialUrl && curUrl !== initialUrl && !isAuthLikeUrl(curUrl) && obsCount === 0) {
        finishWatch('auto_resolved', { url: curUrl, title: snap.title || '', detail: 'Tab navigated past login/obstacle screen and finished loading.' });
        return;
      }
      if (!snap.restricted && initialObstaclesCount > 0 && obsCount === 0 && !isAuthLikeUrl(curUrl)) {
        clearStreak++;
        if (clearStreak >= 2) {
          finishWatch('auto_resolved', { url: curUrl, title: snap.title || '', detail: 'Page obstacle cleared.' });
        }
      } else {
        clearStreak = 0;
      }
    } catch {
      // ignore transient inspection failures while tab navigates
    } finally {
      checking = false;
    }
  }, 2000);
}

async function handleStatusQuery(sock, msg) {
  try {
    const [runsList, [activeTab]] = await Promise.all([
      activeRuns().catch(() => []),
      chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []),
    ]);
    const runs = runsList.map((r) => {
      const meta = extRuns.get(r.run);
      return {
        ...r,
        client: meta?.client || (String(r.run).startsWith('mcp:') ? String(r.run).slice(4) : ''),
        obstacles: meta?.obstacles || r.obstacles || [],
      };
    });
    const obstacles = [];
    for (const r of runs) {
      if (msg.client && r.client && r.client !== msg.client) continue;
      for (const obs of r.obstacles || []) obstacles.push({ ...obs, run: r.run, tabId: r.tabId });
    }
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(
        JSON.stringify({
          type: 'status-result',
          reqId: msg.reqId,
          activeTabId: activeTab?.id ?? null,
          runs,
          obstacles,
        }),
      );
    }
  } catch {
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(JSON.stringify({ type: 'status-result', reqId: msg.reqId, activeTabId: null, runs: [], obstacles: [] }));
    }
  }
}

function detectObstaclesFromResult(result) {
  const txt = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const m = /HUMAN HANDOFF DETECTED\s*\(([^)]+)\)(?::\s*([^\n]+))?/i.exec(txt);
  if (!m) return null;
  return [{ kind: m[1].trim().toLowerCase(), detail: (m[2] || '').trim() }];
}

async function handleCall(sock, msg) {
  const started = Date.now();
  const entry = { id: msg.id, name: msg.name, input: summarize(msg.input), at: started, client: msg.client || 'mcp' };
  activity.push(entry);
  if (activity.length > 100) activity.shift();
  broadcast();
  let result;
  let trackInDock = false;
  const runId = String(msg.client || '').startsWith('local:') ? msg.client.slice(6) : null;
  const run = runId ? localRuns.get(runId) : null;
  const ctx = { source: 'mcp', windowId: run?.windowId };
  if (run) ctx.run = runId;
  else {
    // External MCP clients (Antigravity, Cursor, Claude Desktop…) get their own branded working tab & live sync!
    ctx.run = 'mcp:' + (msg.client || 'mcp');
    ctx.agentName = msg.clientName || 'MCP';
    const noBind = [
      'agent_status',
      'browsers_list',
      'browser_select',
      'tabs_list',
      'tabs_create',
      'tabs_switch',
      'tabs_close',
      'tab_groups',
      'windows',
      'bookmarks',
      'history',
      'downloads',
      'sessions',
      'notify',
      'wait',
    ];
    const isNoBind = noBind.includes(msg.name);
    if (!isNoBind) {
      await touchMcpRun(ctx.run, { tabId: msg.input?.tabId, task: msg.input?.task, agentName: ctx.agentName, profile: msg.clientProfile || '' }).catch(() => {});
    }
    const info = await runInfo(ctx.run).catch(() => null);
    trackInDock =
      !['agent_status', 'browsers_list', 'browser_select'].includes(msg.name) &&
      (!isNoBind || !!info || extRuns.has(ctx.run));
    if (trackInDock) {
      const tabId = info?.tabId ?? msg.input?.tabId ?? null;
      extState.run = ctx.run;
      extState.client = ctx.agentName;
      extState.clientId = msg.client || 'mcp';
      extState.clientProfile = msg.clientProfile || '';
      if (Number.isInteger(tabId)) extState.tabId = tabId;
      if (info?.groupId != null) extState.groupId = info.groupId;
      if (msg.input?.task) extState.taskName = String(msg.input.task);
      extState.active = true;
      extState.state = info?.state || 'running';
      extState.paused = extState.state === 'paused';
      const stepCall = { id: msg.id, name: msg.name, input: msg.input || {} };
      extState.steps.push({ id: msg.id, call: stepCall, ok: undefined, ms: null });
      if (extState.steps.length > MAX_EXT_STEPS) extState.steps.shift();
      if (msg.name === 'update_user') {
        const plan = normalizePlan(msg.input?.plan);
        if (plan) extState.plan = plan;
      }
      if (!extRuns.has(ctx.run) && Number.isInteger(tabId)) {
        extRuns.set(ctx.run, {
          run: ctx.run,
          tabId,
          groupId: info?.groupId ?? null,
          taskName: extState.taskName,
          agentName: ctx.agentName,
          client: extState.clientId,
          clientProfile: extState.clientProfile,
          state: extState.state,
          obstacles: extState.obstacles,
          mcp: true,
          updatedAt: Date.now(),
        });
      } else if (extRuns.has(ctx.run)) {
        const meta = extRuns.get(ctx.run);
        meta.client = extState.clientId;
        meta.clientProfile = extState.clientProfile || meta.clientProfile;
        meta.agentName = ctx.agentName;
        if (Number.isInteger(tabId)) meta.tabId = tabId;
      }

      if (Number.isInteger(tabId) && !isNoBind) {
        syncNotchOverlay(tabId, { run: ctx.run, state: extState.state, obstacles: extState.obstacles }).catch(() => {});
      }

      chrome.runtime
        .sendMessage({
          type: 'mcp-event',
          phase: 'start',
          client: ctx.agentName,
          clientId: msg.client || 'mcp',
          clientProfile: msg.clientProfile || '',
          run: ctx.run,
          tabId,
          call: stepCall,
        })
        .catch(() => {});
      broadcastExtState();
    }
  }
  if (run) {
    // Local-AI runs started from the side panel follow the panel's permission mode.
    const call = { id: msg.id, name: msg.name, input: msg.input || {} };
    const preview = await describeTarget(msg.name, msg.input || {}, ctx).catch(() => null);
    if (needsApproval(run.mode, call, preview, run.alwaysAllowed)) {
      setRunState(runId, 'approval').catch(() => {});
      const decision = await askPanel(run, call, preview);
      setRunState(runId, 'running').catch(() => {});
      if (decision === 'always') run.alwaysAllowed.add(call.name);
      if (decision !== 'allow' && decision !== 'always') {
        result = { content: [{ type: 'text', text: 'The user declined this action. Do not retry it; ask the user how to proceed or choose another approach.' }], isError: true };
      }
    }
  }
  if (!result) result = await executeTool(msg.name, msg.input || {}, ctx);
  entry.ok = !result.isError;
  entry.ms = Date.now() - started;
  if (!run && trackInDock) {
    const info = await runInfo(ctx.run).catch(() => null);
    const tabId = info?.tabId ?? msg.input?.tabId ?? null;
    const hit = extState.steps.find((x) => x.id === msg.id);
    if (hit) {
      hit.ok = !result.isError;
      hit.ms = entry.ms;
      // Screen-watch findings (user scrolled/clicked, stale screenshot) are shown on the step in the panel.
      const resText = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      if (/\[STALE COORDINATES\]/.test(resText)) hit.watch = 'stale';
      else if (/\[ACTION NOT PERFORMED/.test(resText)) hit.watch = 'held';
      else if (/\[NO VISIBLE CHANGE\]/.test(resText)) hit.watch = 'nochange';
      else if (/\[SCREEN WATCH\]/.test(resText)) hit.watch = 'changed';
    }
    const detectedObs = detectObstaclesFromResult(result);
    if (detectedObs) {
      extState.obstacles = detectedObs;
      extState.handoff = true;
      extState.state = 'handoff';
      const meta = extRuns.get(ctx.run);
      if (meta) {
        meta.obstacles = detectedObs;
        meta.state = 'handoff';
      }
      if (Number.isInteger(tabId)) {
        syncNotchOverlay(tabId, { run: ctx.run, state: 'handoff', obstacles: detectedObs }).catch(() => {});
      }
      sendWs({
        type: 'run-status-update',
        run: ctx.run,
        client: msg.client || 'mcp',
        state: 'handoff',
        tabId,
        groupId: info?.groupId ?? null,
        taskName: extState.taskName || '',
        obstacles: detectedObs,
      });
    }
    chrome.runtime
      .sendMessage({
        type: 'mcp-event',
        phase: 'done',
        client: ctx.agentName || 'MCP',
        clientId: msg.client || 'mcp',
        clientProfile: msg.clientProfile || '',
        run: ctx.run,
        tabId,
        call: { id: msg.id, name: msg.name, input: msg.input || {} },
        ok: !result.isError,
        ms: entry.ms,
        obstacles: detectedObs || extState.obstacles,
      })
      .catch(() => {});
    broadcastExtState();
  }
  if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: 'result', id: msg.id, result }));
  broadcast();
}

function summarize(input) {
  try {
    const s = JSON.stringify(input || {});
    return s.length > 160 ? s.slice(0, 159) + '…' : s;
  } catch {
    return '';
  }
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'omni-bridge') return;
  if (!ws || ws.readyState === WebSocket.CLOSED) connectBridge();
  sweepRuns().catch(() => {});
});

// ------------------------------------------------------------------ local AI runs (side panel <-> broker)

const localRuns = new Map(); // runId -> { port, mode, alwaysAllowed:Set, windowId, approvals: Map }

function askPanel(run, call, preview) {
  return new Promise((resolve) => {
    const key = call.id;
    run.approvals.set(key, resolve);
    try {
      run.port.postMessage({ type: 'approve', key, call, preview });
    } catch {
      run.approvals.delete(key);
      resolve('deny');
    }
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'omni-local') return;
  const mine = new Set();
  port.onMessage.addListener(async (msg) => {
    if (msg.type === 'run') {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        port.postMessage({ type: 'event', runId: msg.runId, event: { kind: 'done', error: t('bridge.neededLocal') } });
        return;
      }
      localRuns.set(msg.runId, { port, mode: msg.mode || 'risky', alwaysAllowed: new Set(msg.alwaysAllowed || []), windowId: msg.windowId, approvals: new Map() });
      mine.add(msg.runId);
      await beginRun(msg.runId, { tabId: msg.tabId, windowId: msg.windowId, title: msg.title, task: msg.task ?? msg.title }).catch(() => {});
      ws.send(JSON.stringify({ type: 'agent-run', runId: msg.runId, agent: msg.agent, model: msg.model, prompt: msg.prompt, sessionId: msg.sessionId, system: msg.system, history: msg.history }));
    } else if (msg.type === 'stop') {
      const run = localRuns.get(msg.runId);
      if (run) for (const r of run.approvals.values()) r('deny');
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'agent-stop', runId: msg.runId }));
    } else if (msg.type === 'approval') {
      for (const run of localRuns.values()) {
        const r = run.approvals.get(msg.key);
        if (r) {
          run.approvals.delete(msg.key);
          r(msg.decision);
        }
      }
    } else if (msg.type === 'detect') {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'agents-detect', refresh: !!msg.refresh }));
      else port.postMessage({ type: 'detect-failed' });
    } else if (msg.type === 'configure-mcp') {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'configure-mcp', appId: msg.appId, remove: !!msg.remove }));
    } else if (msg.type === 'agent-login') {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'agent-login', agent: msg.agent }));
    }
  });
  port.onDisconnect.addListener(() => {
    for (const runId of mine) {
      const run = localRuns.get(runId);
      if (run) for (const r of run.approvals.values()) r('deny');
      localRuns.delete(runId);
      endRun(runId).catch(() => {});
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'agent-stop', runId }));
    }
  });
});

connectBridge();
