import { loadSettings } from './lib/storage.js';
import { t, setLang, getLang } from './lib/i18n.js';
import { installCommand, downloadInstaller, detectOS } from './lib/installer.js';

// First-run page: install the local bridge, then connect the AI apps found on this computer (same flow as the panel).
const $ = (id) => document.getElementById(id);
let lastBridge = null;
let port = null;
let asked = false;

function localPort() {
  if (port) return port;
  port = chrome.runtime.connect({ name: 'omni-local' });
  port.onDisconnect.addListener(() => (port = null));
  return port;
}

function detect(refresh = false) {
  try {
    localPort().postMessage({ type: 'detect', refresh });
  } catch {}
}

function renderStatus() {
  const on = lastBridge?.state === 'on';
  $('dot').className = 'dot ' + (lastBridge?.state || 'off');
  $('statusText').textContent = on ? t('setup.connected') : t('setup.notConnected');
  $('installBlock').classList.toggle('hidden', on);
}

function note(text) {
  const p = document.createElement('p');
  p.className = 'muted';
  p.textContent = text;
  return p;
}

function renderApps() {
  const box = $('agentsList');
  box.innerHTML = '';
  if (lastBridge?.state !== 'on') {
    box.appendChild(note(t('setup.waitingBridge')));
    return;
  }
  if (!lastBridge.agents) {
    if (!asked) {
      asked = true;
      detect(true);
    }
    box.appendChild(note(t('set.scanning')));
    return;
  }
  const list = lastBridge.agents.filter((a) => a.mode === 'mcp');
  if (!list.length) {
    box.appendChild(note(t('set.noneFound')));
    return;
  }
  for (const a of list) {
    const row = document.createElement('div');
    row.className = 'item';
    const meta = document.createElement('div');
    const title = document.createElement('b');
    title.textContent = a.name;
    const sub = document.createElement('small');
    sub.textContent = a.noteKey ? t(a.noteKey, { id: a.id }) : a.note || '';
    meta.append(title, sub);
    const connected = !!a.configured;
    const btn = document.createElement('button');
    btn.className = connected ? 'btn' : 'btn primary';
    btn.textContent = connected ? t('set.mcpConnected') : t('set.mcpConfig');
    btn.title = connected ? t('set.mcpDisconnectTitle') : t('set.mcpConfigTitle');
    btn.dataset.app = a.id;
    btn.onclick = () => {
      btn.disabled = true;
      btn.textContent = '…';
      try {
        localPort().postMessage({ type: 'configure-mcp', appId: a.id, remove: connected });
      } catch {
        btn.disabled = false;
      }
    };
    row.append(meta, btn);
    box.appendChild(row);
  }
}

async function refresh() {
  try {
    lastBridge = await chrome.runtime.sendMessage({ type: 'bridge-status' });
  } catch {}
  renderStatus();
  renderApps();
}

async function init() {
  const settings = await loadSettings();
  setLang(settings.language);
  const os = detectOS();
  const cmd = installCommand(chrome.runtime.id);
  document.documentElement.lang = getLang();
  document.title = t('setup.title');
  $('title').textContent = t('setup.title');
  $('subtitle').textContent = t('setup.subtitle');
  $('installDesc').textContent = t('setup.desc');
  $('downloadBtn').textContent = t('setup.downloadBtn');
  $('copyCmdBtn').textContent = t('setup.copyCmd');
  $('openPanelBtn').textContent = t('setup.openPanel');
  $('agentsTitle').textContent = t('hub.appsCard');
  $('scanBtn').textContent = t('set.scan');
  $('cmdBox').textContent = cmd;
  $('extIdLabel').textContent = `ID: ${chrome.runtime.id}`;
  $('apiHint').textContent = t('setup.nextHint');

  const steps = os === 'mac' ? [t('setup.step1Mac'), t('setup.step2')] : [t('setup.step1Other'), t('setup.step2')];
  $('stepsList').innerHTML = '';
  for (const s of steps) {
    const li = document.createElement('li');
    li.textContent = s;
    $('stepsList').appendChild(li);
  }

  $('downloadBtn').onclick = () => {
    const file = downloadInstaller(chrome.runtime.id);
    $('downloadBtn').textContent = t('setup.downloaded', { file });
    setTimeout(() => ($('downloadBtn').textContent = t('setup.downloadBtn')), 2500);
  };
  $('copyCmdBtn').onclick = async () => {
    await navigator.clipboard.writeText(cmd).catch(() => {});
    $('copyCmdBtn').textContent = t('set.copied');
    setTimeout(() => ($('copyCmdBtn').textContent = t('setup.copyCmd')), 1500);
  };
  $('openPanelBtn').onclick = async () => {
    try {
      const win = await chrome.windows.getCurrent();
      await chrome.sidePanel.open({ windowId: win.id });
    } catch {}
  };
  $('scanBtn').onclick = async () => {
    $('scanBtn').disabled = true;
    await refresh();
    if (lastBridge?.state === 'on') detect(true);
    setTimeout(() => ($('scanBtn').disabled = false), 800);
  };

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'bridge-update') {
      const wasOn = lastBridge?.state === 'on';
      lastBridge = msg.status;
      if (!wasOn && lastBridge?.state === 'on') asked = false;
      renderStatus();
      renderApps();
    }
    if (msg?.type === 'mcp-configured') detect(true);
  });

  await refresh();
}

init();
