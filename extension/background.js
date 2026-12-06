import { TOOL_DEFS } from './lib/tool-defs.js';
import { executeTool, describeTarget, beginRun, endRun, setRunState, runInfo, touchMcpRun, ensurePanelGroup } from './lib/tools.js';
import { needsApproval } from './lib/agent.js';
import { loadSettings } from './lib/storage.js';
import { t, setLang } from './lib/i18n.js';

const VERSION = chrome.runtime.getManifest().version;

// ------------------------------------------------------------------ side panel + menus

async function setup() {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  setLang((await loadSettings()).language);
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'omni-ask', title: t('ctx.ask'), contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'omni-summarize', title: t('ctx.summarize'), contexts: ['page'] });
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

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const prompt =
    info.menuItemId === 'omni-ask'
      ? t('ctx.askPrompt', { text: info.selectionText })
      : t('ctx.summarizePrompt');
  const autoSend = info.menuItemId === 'omni-summarize';
  // open() must run synchronously inside the user gesture.
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  await chrome.storage.session.set({ pendingPrompt: { text: prompt, autoSend, windowId: tab.windowId, at: Date.now() } });
});

// ------------------------------------------------------------------ messages from the side panel

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'tool') {
    executeTool(msg.name, msg.input, msg.ctx || {}).then(sendResponse);
    return true;
  }
  // Side panel runs: bind the chat to its working tab (tab group), so the user can keep using other tabs.
  if (msg.type === 'panel-group') {
    ensurePanelGroup({ tabId: msg.tabId, windowId: msg.windowId, title: msg.title }).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg.type === 'run-begin') {
    beginRun(msg.run, { tabId: msg.tabId, windowId: msg.windowId, title: msg.title }).then(sendResponse, () => sendResponse(null));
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
      const before = t('ctx.ask');
      setLang(s.language);
      if (t('ctx.ask') !== before) setup();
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
// Localhost connection attempts are cheap, so keep retrying often: the bridge usually appears when an AI tool
// (Antigravity, Claude Code…) starts it. Retrying more often than every 30 s also keeps the service worker alive,
// so reconnection does not have to wait for the 30 s alarm.
const MAX_RETRY_MS = 3000;
let pingTimer = null;
let currentUrl = '';
let targetUrlCache = '';
let selfId = '';
let browserList = [];
let agents = null;
let serverPath = '';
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
  const s = await loadSettings();
  const info = await chrome.runtime.getPlatformInfo().catch(() => ({}));
  if (sock.readyState !== WebSocket.OPEN) return;
  sock.send(
    JSON.stringify({
      type: 'hello',
      version: VERSION,
      browser: { id: s.browserId, os: info.os || '', ua: navigator.userAgent, label: (s.mcp.label || '').trim() || `Chrome · ${OS_NAMES[info.os] || info.os || 'PC'}`, model: modelLabel(s) },
      tools: TOOL_DEFS,
    }),
  );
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
    state = 'on';
    lastError = '';
    retryDelay = 1000;
    await sendHello(sock);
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
    else if (msg.type === 'welcome') {
      selfId = msg.id;
      serverPath = msg.serverPath || '';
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
}

async function handleCall(sock, msg) {
  const started = Date.now();
  const entry = { id: msg.id, name: msg.name, input: summarize(msg.input), at: started, client: msg.client || 'mcp' };
  activity.push(entry);
  if (activity.length > 100) activity.shift();
  broadcast();
  let result;
  const runId = String(msg.client || '').startsWith('local:') ? msg.client.slice(6) : null;
  const run = runId ? localRuns.get(runId) : null;
  const ctx = { source: 'mcp', windowId: run?.windowId };
  if (run) ctx.run = runId;
  else {
    // External MCP clients get their own working tab too: bound on first call, released after a quiet period.
    ctx.run = 'mcp:' + (msg.client || 'mcp');
    if (!['tabs_list', 'tabs_create', 'tabs_switch', 'tabs_close', 'wait'].includes(msg.name)) {
      await touchMcpRun(ctx.run, { tabId: msg.input?.tabId }).catch(() => {});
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
  if (a.name === 'omni-bridge' && (!ws || ws.readyState === WebSocket.CLOSED)) connectBridge();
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
      await beginRun(msg.runId, { tabId: msg.tabId, windowId: msg.windowId, title: msg.title }).catch(() => {});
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
