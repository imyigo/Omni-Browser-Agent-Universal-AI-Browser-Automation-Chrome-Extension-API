import { runAgent } from './lib/agent.js';
import { PRESETS, listModels, streamChat, kindOf } from './lib/providers.js';
import { renderMarkdown } from './lib/markdown.js';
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
    case 'read_page': return ['Sayfayı okuyor', i.filter === 'interactive' ? 'etkileşimli öğeler' : ''];
    case 'find': return ['Arıyor', `“${short(i.query, 40)}”`];
    case 'get_page_text': return ['Sayfa metnini okuyor', ''];
    case 'screenshot': return ['Ekran görüntüsü', ''];
    case 'click': return [i.click_count === 2 ? 'Çift tıklıyor' : 'Tıklıyor', target];
    case 'type': return ['Yazıyor', `“${short(i.text, 40)}”`];
    case 'key': return ['Tuşa basıyor', i.keys];
    case 'form_input': return ['Form alanını dolduruyor', `${i.ref} = “${short(i.value, 30)}”`];
    case 'scroll': return ['Kaydırıyor', i.direction || i.ref || ''];
    case 'hover': return ['Üzerine geliyor', target];
    case 'navigate': return ['Gidiyor', ['back', 'forward', 'reload'].includes(i.url) ? i.url : host(i.url || '')];
    case 'tabs_list': return ['Sekmeleri listeliyor', ''];
    case 'tabs_create': return ['Yeni sekme açıyor', i.url ? host(i.url) : ''];
    case 'tabs_switch': return ['Sekme değiştiriyor', `#${i.tabId}`];
    case 'tabs_close': return ['Sekme kapatıyor', `#${i.tabId}`];
    case 'javascript': return ['JavaScript çalıştırıyor', short(i.code, 40)];
    case 'read_console': return ['Konsolu okuyor', ''];
    case 'wait': return ['Bekliyor', `${i.seconds}s`];
    default: return [call.name, ''];
  }
}

// ------------------------------------------------------------------ init

async function init() {
  settings = await loadSettings();
  const win = await chrome.windows.getCurrent();
  windowId = win.id;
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
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (!tab) return;
    $('tabTitle').textContent = tab.title || tab.url || '';
    $('tabFavicon').src = tab.favIconUrl || 'icons/icon16.png';
    $('tabFavicon').onerror = () => ($('tabFavicon').src = 'icons/icon16.png');
  } catch {}
}
chrome.tabs.onActivated.addListener((i) => i.windowId === windowId && refreshTab());
chrome.tabs.onUpdated.addListener((_id, info, tab) => tab.active && tab.windowId === windowId && (info.title || info.status === 'complete') && refreshTab());

// ------------------------------------------------------------------ bridge status

function applyBridge(st) {
  const hadAgents = !!lastBridge?.agents;
  lastBridge = st;
  if (st?.state === 'on' && !st.agents && !hadAgents) detectAgents(false);
  renderBrowserList();
  renderAgentList();
  if (settings && !settings.profiles.length && !conv.messages.length && st?.agents) renderConversation();
  const dot = $('bridgeDot');
  dot.className = 'bridge-dot ' + (st?.state || 'off');
  const labels = { off: 'Köprü kapalı', connecting: 'Köprüye bağlanıyor…', on: 'Köprü bağlı: harici AI araçları ve yerel AI modu kullanılabilir', error: 'Köprü: ' + (st?.error || 'bağlantı yok') };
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
    settings = await loadSettings();
    renderModelButton();
    $('modeSelect').value = settings.permissionMode;
  }
});

// ------------------------------------------------------------------ model menu

const isLocal = (p) => !!p && p.kind === 'local';
const profileTitle = (p) => (isLocal(p) ? `${p.name}${p.model && p.model !== 'default' ? ' · ' + p.model : ''}` : p.model || p.name);

function renderModelButton() {
  const p = activeProfile();
  $('modelName').textContent = p ? profileTitle(p) + (isLocal(p) ? ' (yerel)' : '') : 'Model ekle';
  $('modelBtn').title = p ? `${p.name} · ${p.model}${isLocal(p) ? ' · Yerel AI modu, API anahtarı yok' : ' · API modu'}` : 'Model ekle';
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
    b.innerHTML = `<b>${escapeHtml(profileTitle(p) || '(model yok)')}</b><small>${escapeHtml(isLocal(p) ? 'kendi girişinle, API anahtarı yok' : p.name)}</small>`;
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
    m.appendChild(el('div', 'menu-group', 'Yerel AI · API\'siz'));
    local.forEach((p) => m.appendChild(item(p)));
    for (const a of detected) {
      const b = el('button', 'menu-item ghost', `<b>+ ${escapeHtml(a.name)}</b><small>Bilgisayarında bulundu · tek tıkla ekle</small>`);
      b.onclick = async () => {
        await addDetected(a);
        m.classList.add('hidden');
      };
      m.appendChild(b);
    }
  }
  if (api.length) {
    m.appendChild(el('div', 'menu-group', 'API modelleri'));
    api.forEach((p) => m.appendChild(item(p)));
  }
  m.appendChild(el('div', 'menu-sep'));
  const add = el('button', 'menu-item', '<b>+ Model / AI ekle</b><small>API anahtarıyla ya da bilgisayarındaki AI ile</small>');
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

const SUGGESTIONS = [
  ['get_page_text', 'Bu sayfayı özetle', 'Bu sayfayı kısaca özetle; önemli noktaları madde madde yaz.'],
  ['find', 'Sayfadaki önemli bilgileri tablo yap', 'Bu sayfadaki önemli verileri (fiyat, tarih, isim vb.) bir Markdown tablosuna çıkar.'],
  ['form_input', 'Formu doldurmama yardım et', 'Bu sayfadaki formu incele, hangi alanların gerektiğini söyle ve bilgilerimle doldurmama yardım et.'],
  ['navigate', 'Web\'de araştır', 'Yeni bir sekmede şunu araştır ve en iyi 3 kaynağı özetle: '],
];

function renderEmpty() {
  const box = el('div', 'empty');
  box.innerHTML = `<div class="logo"><span></span></div><h1>Ne yapmamı istersin?</h1><p>Sayfaları okuyabilir, tıklayabilir, form doldurabilir ve sekmeler arasında çalışabilirim — hangi modeli seçersen onunla.</p>`;
  if (!settings.profiles.length) {
    const found = (lastBridge?.agents || []).filter((a) => a.mode === 'local');
    if (found.length) {
      box.appendChild(el('p', '', '<b>Bilgisayarında bulunan AI\'lar (API anahtarı gerekmez):</b>'));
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
    const p = el('p', '', `<b>${found.length ? 'ya da bir API sağlayıcısı ekle' : 'Başlamak için bir model sağlayıcısı ekle'}:</b>`);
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
    for (const [ico, title, prompt] of SUGGESTIONS) {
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
    body.appendChild(el('div', 'cap', 'Girdi'));
    body.appendChild(el('pre', '', escapeHtml(JSON.stringify(call.input, null, 2))));
  }
  if (result) {
    body.appendChild(el('div', 'cap', result.isError ? 'Hata' : 'Sonuç'));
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
      d.innerHTML = `<summary>Düşünce</summary><div class="md">${escapeHtml(c.text)}</div>`;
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
    const b = el('button', 'btn sm', 'Tekrar dene');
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
  b.title = on ? 'Durdur (Esc)' : 'Gönder';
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
  if (!im) return notice((r.content?.[0]?.text) || 'Ekran görüntüsü alınamadı.', 'err');
  pendingShot = { type: 'image', mediaType: im.mediaType, data: im.data };
  renderAttachments();
}

async function send() {
  if (running) return stop();
  const textVal = $('input').value.trim();
  if (!textVal && !pendingShot) return;
  const profile = activeProfile();
  if (!profile) {
    openSettings();
    return;
  }
  if (!profile.model && !isLocal(profile)) {
    openProfileEditor(profile);
    return;
  }
  let tabInfo = '';
  try {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (tab) tabInfo = `[Context: active tab id ${tab.id} · "${tab.title || ''}" · ${tab.url || ''} · ${new Date().toLocaleString('tr-TR')}]`;
  } catch {}
  const content = [];
  if (tabInfo) content.push({ type: 'text', text: tabInfo, meta: true });
  if (pendingShot) content.push(pendingShot);
  if (textVal) content.push({ type: 'text', text: textVal });
  if (!conv.messages.length) {
    $('messages').innerHTML = '';
    conv.title = short(textVal || 'Ekran görüntüsü', 60);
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
  startRun();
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

async function startRun() {
  const profile = activeProfile();
  if (!profile) return;
  conv.profileId = profile.id;
  if (isLocal(profile)) return startLocalRun(profile);
  const controller = new AbortController();
  running = { controller };
  setRunning(true);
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
            thinkEl.innerHTML = '<summary>Düşünüyor…</summary><div class="md"></div>';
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
            const u = el('div', 'usage', `${(ev.usage.input || 0).toLocaleString('tr-TR')} girdi · ${(ev.usage.output || 0).toLocaleString('tr-TR')} çıktı token`);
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
        return await chrome.runtime.sendMessage({ type: 'describe', name: call.name, input: call.input, ctx: { windowId } });
      } catch {
        return null;
      }
    },
    approve(call, preview) {
      return approvalCard(turn, call, preview);
    },
    execTool(call) {
      return chrome.runtime.sendMessage({ type: 'tool', name: call.name, input: call.input, ctx: { windowId } });
    },
    save: () => saveConversation(conv),
  };

  try {
    await runAgent({ profile, settings, conv, signal: controller.signal, hooks });
  } catch (e) {
    typing.remove();
    textEl?.classList.remove('cursor');
    repairConversation();
    if (e?.name === 'AbortError') notice('Durduruldu.');
    else notice(e?.message || String(e), 'err', true);
  } finally {
    if (textEl) textEl.classList.remove('cursor');
    running = null;
    pendingApproval = null;
    setRunning(false);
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
        if (call.name === 'type') extra = `<div class="where">Metin: “${escapeHtml(short(call.input.text, 140))}”</div>`;
        if (call.name === 'javascript') extra = `<pre class="where">${escapeHtml(short(call.input.code, 400))}</pre>`;
        card.innerHTML = `<div class="what">Omni şunu yapmak istiyor: ${escapeHtml(verb)}${escapeHtml(target)}</div>${extra}<div class="where">${escapeHtml(preview?.host || preview?.url || '')}</div>`;
        const btns = el('div', 'btns');
        const mk = (label, cls, val) => {
          const b = el('button', 'btn sm ' + cls, label);
          b.onclick = () => {
            card.classList.add('done');
            btns.innerHTML = `<span class="muted small">${val === 'deny' ? 'Reddedildi' : 'İzin verildi'}</span>`;
            pendingApproval = null;
            resolve(val);
          };
          return b;
        };
        btns.append(mk('İzin ver', 'primary', 'allow'), mk('Bu sohbette hep izin ver', '', 'always'), mk('Reddet', 'danger', 'deny'));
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

async function startLocalRun(profile) {
  const runId = 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const controller = new AbortController();
  running = { controller, runId };
  setRunning(true);
  settings.permissionMode = $('modeSelect').value;
  if (!(conv.alwaysAllowed instanceof Set)) conv.alwaysAllowed = new Set(conv.alwaysAllowed || []);

  const lastUser = conv.messages[conv.messages.length - 1];
  if (lastUser?.content?.some((c) => c.type === 'image')) notice('Yerel AI modunda ekli görsel modele gönderilmez; ajan gerekirse screenshot aracını kendisi kullanır.');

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
          resolve({ kind: 'done', error: 'Durduruldu.' });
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
    turn.appendChild(el('div', 'usage', `${escapeHtml(profile.name)} · ${(done.usage.input || 0).toLocaleString('tr-TR')} girdi · ${(done.usage.output || 0).toLocaleString('tr-TR')} çıktı token · aboneliğinden`));
  }
  if (done.error) notice(done.error, done.error === 'Durduruldu.' ? '' : 'err', done.error !== 'Durduruldu.');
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
    list.appendChild(el('div', 'muted center small', '<br>Henüz sohbet yok.'));
    return;
  }
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let group = '';
  for (const c of items) {
    const g = c.updatedAt >= dayStart ? 'Bugün' : c.updatedAt >= dayStart - 86400000 ? 'Dün' : c.updatedAt >= dayStart - 7 * 86400000 ? 'Bu hafta' : 'Daha eski';
    if (g !== group) {
      group = g;
      list.appendChild(el('div', 'h-group', g));
    }
    const row = el('div', 'h-item' + (c.id === conv.id ? ' active' : ''));
    const d = new Date(c.updatedAt);
    const prof = settings.profiles.find((x) => x.id === c.profileId);
    row.innerHTML = `<span class="t">${escapeHtml(c.title || 'Yeni sohbet')}</span>${prof ? `<span class="m">${escapeHtml(short(profileTitle(prof), 18))}</span>` : ''}<span class="d">${d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}</span>`;
    const del = el('button', 'del', '✕');
    del.title = 'Sil';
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
      }
      $('historyPanel').classList.add('hidden');
    };
    list.appendChild(row);
  }
}

function newChat() {
  if (running) stop();
  conv = newConversation();
  pendingShot = null;
  renderAttachments();
  renderConversation();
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
  $('setHumanPace').checked = settings.humanPace !== false;
  renderDefaultProfileSelect();
  renderProfiles();
  refreshBridge();
  detectAgents(false);
}

function renderDefaultProfileSelect() {
  const sel = $('setDefaultProfile');
  sel.innerHTML =
    '<option value="">Panelde seçili olan model</option>' +
    settings.profiles.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(profileTitle(p))}${isLocal(p) ? ' (yerel)' : ` (${escapeHtml(p.name)})`}</option>`).join('');
  sel.value = settings.browserDefaultProfileId || '';
}

function renderBrowserList() {
  const box = $('browserList');
  if (!box) return;
  box.innerHTML = '';
  if (lastBridge?.state !== 'on') {
    box.appendChild(el('div', 'muted small', 'Köprü bağlı değil.'));
    return;
  }
  for (const b of lastBridge.browsers || []) {
    const self = b.id === lastBridge.selfId;
    const row = el('div', 'b-item' + (self ? ' self' : ''));
    row.innerHTML = `<div class="meta"><b>${escapeHtml(b.label)}${self ? ' · bu tarayıcı' : ''}</b><small>${escapeHtml(b.model || 'model seçilmedi')} · ${escapeHtml(b.id)}</small></div>`;
    box.appendChild(row);
  }
}

function renderAgentList() {
  const box = $('agentList');
  if (!box) return;
  box.innerHTML = '';
  if (lastBridge?.state !== 'on') {
    box.appendChild(el('div', 'muted small', 'Tarama için köprünün çalışıyor olması gerekir (node mcp/server.js broker).'));
    return;
  }
  const list = lastBridge.agents;
  if (!list) {
    box.appendChild(el('div', 'muted small', 'Taranıyor…'));
    return;
  }
  if (!list.length) box.appendChild(el('div', 'muted small', 'Kurulu bir AI aracı bulunamadı.'));
  for (const a of list) {
    const row = el('div', 'a-item');
    const tag = a.mode === 'local' ? '<span class="mode-tag local">Yerel AI</span>' : a.mode === 'api-local' ? '<span class="mode-tag api">Yerel model</span>' : '<span class="mode-tag">MCP</span>';
    row.innerHTML = `<div class="meta"><b>${escapeHtml(a.name)}</b><small>${escapeHtml([a.version, a.note].filter(Boolean).join(' · '))}</small></div>${tag}`;
    const btn = el('button', 'btn sm');
    if (a.mode === 'mcp') {
      btn.textContent = 'MCP ayarı';
      btn.title = 'Bu uygulamanın MCP ayarına eklenecek JSON\'u kopyalar';
      btn.onclick = () => {
        const cfg = { mcpServers: { 'omni-browser': { command: 'node', args: [mcpServerPath()] } } };
        navigator.clipboard.writeText(JSON.stringify(cfg, null, 2));
        btn.textContent = 'Kopyalandı ✓';
        setTimeout(() => (btn.textContent = 'MCP ayarı'), 1500);
      };
    } else {
      const has = a.mode === 'local' && settings.profiles.some((p) => p.kind === 'local' && p.agent === a.id);
      btn.textContent = has ? 'Eklendi' : 'Ekle';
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
}

// Where the MCP server lives on this computer (reported by the broker; used by "copy MCP config").
const mcpServerPath = () => lastBridge?.serverPath || '/path/to/omni-agent/mcp/server.js';

function renderProfiles() {
  const list = $('profileList');
  list.innerHTML = '';
  if (!settings.profiles.length) list.appendChild(el('p', 'muted', 'Henüz sağlayıcı yok. Yukarıdan seçip “Ekle”ye bas.'));
  for (const p of settings.profiles) {
    const row = el('div', 'p-item' + (p.id === settings.activeProfileId ? ' active' : ''));
    row.innerHTML = isLocal(p)
      ? `<div class="meta"><b>${escapeHtml(p.name)}</b><small>${escapeHtml(p.model || 'default')} · bilgisayarındaki AI, API anahtarı yok</small></div><span class="mode-tag local">Yerel AI</span>`
      : `<div class="meta"><b>${escapeHtml(p.name)}</b><small>${escapeHtml(p.model || 'model seçilmedi')} · ${escapeHtml(host(p.baseUrl || ''))}</small></div><span class="badge">${escapeHtml(kindOf(p))}</span>`;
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
  $('modeSelect').value = settings.permissionMode;
  await saveSettings(settings);
  setTimeout(refreshBridge, 400);
}

function openProfileEditor(p, isNew = false) {
  editingProfile = { ...p, __new: isNew || !settings.profiles.some((x) => x.id === p.id) };
  $('profilePanel').classList.remove('hidden');
  $('profileTitle').textContent = editingProfile.__new ? 'Yeni sağlayıcı' : p.name;
  $('pfName').value = p.name;
  $('pfPreset').value = p.preset;
  $('pfBaseUrl').value = p.baseUrl || '';
  $('pfKey').value = p.apiKey || '';
  $('pfKey').placeholder = PRESETS[p.preset]?.keyHint || '';
  $('pfKey').type = 'password';
  $('pfKeyToggle').textContent = 'Göster';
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
    $('pfLocalInfo').innerHTML = `<b>Yerel AI modu.</b> ${escapeHtml(p.name)} bu bilgisayarda kendi girişinle çalışır, API anahtarı gerekmez. Yalnızca tarayıcı araçlarını kullanır; dosya veya komut çalıştıramaz. Model: <code>default</code> ya da ${escapeHtml((p.models || []).filter((m) => m !== 'default').join(', '))}.`;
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
    name: $('pfName').value.trim() || PRESETS[preset]?.label || 'Sağlayıcı',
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
    if (!silent) showTest(`${models.length} model bulundu. Model alanına tıklayıp listeden seç.`, 'ok');
  } catch (e) {
    if (!silent) showTest(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Listele';
  }
}

function showTest(msg, kind) {
  const t = $('pfTestResult');
  t.textContent = msg;
  t.className = 'test-result ' + kind;
}

async function testProfile() {
  const p = readProfileForm();
  if (!p.model) return showTest('Önce bir model seç.', 'err');
  const btn = $('pfTest');
  btn.disabled = true;
  showTest('Test ediliyor…', '');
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
    showTest(`Bağlantı çalışıyor (${Math.round(performance.now() - t0)} ms): “${short(txt, 80)}”`, 'ok');
  } catch (e) {
    showTest(e.name === 'AbortError' ? 'Zaman aşımı.' : e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function saveProfile() {
  const p = readProfileForm();
  if (!p.baseUrl && !isLocal(p)) return showTest('Base URL gerekli.', 'err');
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
  if (!confirm(`“${editingProfile.name}” silinsin mi?`)) return;
  settings.profiles = settings.profiles.filter((x) => x.id !== editingProfile.id);
  if (settings.activeProfileId === editingProfile.id) settings.activeProfileId = settings.profiles[0]?.id || null;
  await saveSettings(settings);
  $('profilePanel').classList.add('hidden');
  renderProfiles();
  renderModelButton();
}

// ------------------------------------------------------------------ bindings

function bindUI() {
  const presetOpts = Object.entries(PRESETS)
    .map(([k, v]) => `<option value="${k}">${escapeHtml(v.label)}</option>`)
    .join('');
  $('addPreset').innerHTML = presetOpts;
  $('pfPreset').innerHTML = presetOpts;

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
  $('historySearch').oninput = (e) => renderHistory(e.target.value);
  $('settingsBtn').onclick = openSettings;
  document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => $(b.dataset.close).classList.add('hidden')));

  $('detectBtn').onclick = () => {
    if (lastBridge) lastBridge.agents = null;
    renderAgentList();
    detectAgents(true);
  };
  for (const id of ['setMode', 'setMaxSteps', 'setInstructions', 'mcpEnabled', 'mcpUrl', 'mcpToken', 'mcpLabel', 'setDefaultProfile', 'setShowCursor', 'setHumanPace']) {
    $(id).addEventListener('change', saveGeneral);
  }
  $('addProfileBtn').onclick = () => openProfileEditor(newProfile($('addPreset').value), true);
  $('pfPreset').onchange = () => {
    const pr = PRESETS[$('pfPreset').value];
    $('pfBaseUrl').value = pr.baseUrl;
    $('pfKey').placeholder = pr.keyHint || '';
    if (!$('pfName').value || Object.values(PRESETS).some((x) => x.label === $('pfName').value)) $('pfName').value = pr.label;
    $('pfModel').value = pr.model || '';
    $('pfModelList').innerHTML = '';
  };
  $('pfKeyToggle').onclick = () => {
    const k = $('pfKey');
    k.type = k.type === 'password' ? 'text' : 'password';
    $('pfKeyToggle').textContent = k.type === 'password' ? 'Göster' : 'Gizle';
  };
  $('pfFetchModels').onclick = () => fetchModels(false);
  $('pfTest').onclick = testProfile;
  $('pfSave').onclick = saveProfile;
  $('pfDelete').onclick = deleteProfile;
  $('clearHistoryBtn').onclick = async () => {
    if (!confirm('Tüm sohbet geçmişi kalıcı olarak silinsin mi? Bu geri alınamaz.')) return;
    const items = await listConversations();
    await chrome.storage.local.remove(['convIndex', ...items.map((c) => 'conv:' + c.id)]);
    newChat();
  };
}

init();
