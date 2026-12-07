import { loadSettings, saveSettings, newProfile, newLocalProfile } from './lib/storage.js';
import { t, setLang } from './lib/i18n.js';
import { installCommand, downloadInstaller, detectOS } from './lib/installer.js';

const $ = (id) => document.getElementById(id);
let settings;
let lastBridge = null;
let directLocal = [];

async function scanDirectLocal() {
  try {
    directLocal = (await chrome.runtime.sendMessage({ type: 'scan-local-servers' })) || [];
  } catch {
    directLocal = [];
  }
}

function renderStatus() {
  const on = lastBridge?.state === 'on';
  const dot = $('dot');
  dot.className = 'dot ' + (lastBridge?.state || 'off');
  $('statusText').textContent = on ? t('setup.connected') : t('setup.notConnected');
  $('installBlock').classList.toggle('hidden', on);
}

function renderAgents() {
  const box = $('agentsList');
  box.innerHTML = '';
  const list = lastBridge?.state === 'on' ? lastBridge.agents || [] : directLocal;
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = lastBridge?.state === 'on' ? t('set.noneFound') : t('setup.waitingBridge');
    box.appendChild(p);
    return;
  }
  for (const a of list) {
    if (a.mode === 'mcp') continue;
    const row = document.createElement('div');
    row.className = 'item';
    const meta = document.createElement('div');
    const title = document.createElement('b');
    title.textContent = a.name;
    const sub = document.createElement('small');
    sub.textContent = [a.version, a.noteKey ? t(a.noteKey, { id: a.id }) : a.note].filter(Boolean).join(' · ');
    meta.append(title, sub);
    const btn = document.createElement('button');
    btn.className = 'btn';
    const exists =
      a.mode === 'local'
        ? settings.profiles.some((p) => p.kind === 'local' && p.agent === a.id)
        : settings.profiles.some((p) => p.preset === a.preset && p.baseUrl === a.baseUrl);
    btn.textContent = exists ? t('set.added') : t('set.add');
    btn.disabled = exists;
    btn.onclick = async () => {
      let p;
      if (a.mode === 'local') {
        p = newLocalProfile(a);
      } else {
        p = newProfile(a.preset);
        p.name = a.name || p.name;
        p.baseUrl = a.baseUrl || p.baseUrl;
        p.model = a.models?.[0] || '';
      }
      settings.profiles.push(p);
      settings.activeProfileId = p.id;
      await saveSettings(settings);
      renderAgents();
    };
    row.append(meta, btn);
    box.appendChild(row);
  }
}

async function refresh() {
  try {
    lastBridge = await chrome.runtime.sendMessage({ type: 'bridge-status' });
  } catch {}
  if (lastBridge?.state !== 'on') await scanDirectLocal();
  renderStatus();
  renderAgents();
}

async function init() {
  settings = await loadSettings();
  setLang(settings.language);
  const os = detectOS();
  const cmd = installCommand(chrome.runtime.id);
  document.title = t('setup.title');
  $('title').textContent = t('setup.title');
  $('subtitle').textContent = t('setup.subtitle');
  $('installDesc').textContent = t('setup.desc');
  $('downloadBtn').textContent = t('setup.downloadBtn');
  $('copyCmdBtn').textContent = t('setup.copyCmd');
  $('openPanelBtn').textContent = t('setup.openPanel');
  $('agentsTitle').textContent = t('set.aiCard');
  $('scanBtn').textContent = t('set.scan');
  $('cmdBox').textContent = cmd;
  $('extIdLabel').textContent = `ID: ${chrome.runtime.id}`;
  $('apiHint').textContent = t('setup.apiHint');

  const steps = os === 'mac' ? [t('setup.step1Mac'), t('setup.step2')] : [t('setup.step1Other'), t('setup.step2')];
  $('stepsList').innerHTML = steps.map((s) => `<li>${s}</li>`).join('');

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
    if (lastBridge?.state === 'on') {
      try {
        const port = chrome.runtime.connect({ name: 'omni-local' });
        port.postMessage({ type: 'detect', refresh: true });
        setTimeout(() => port.disconnect(), 1000);
      } catch {}
    }
    setTimeout(() => ($('scanBtn').disabled = false), 800);
  };

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'bridge-update') {
      lastBridge = msg.status;
      renderStatus();
      renderAgents();
    }
  });

  await refresh();
}

init();
