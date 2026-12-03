// Browser tool executor. Runs ONLY in the background service worker so that a
// single owner holds chrome.debugger sessions (side panel + MCP share it).

import { t } from './i18n.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (t) => ({ content: [{ type: 'text', text: String(t) }] });
const fail = (t) => ({ content: [{ type: 'text', text: String(t) }], isError: true });

// ---------------------------------------------------------------- tab helpers

const RESTRICTED = /^(chrome|edge|about|devtools|chrome-extension|view-source):|^https:\/\/chromewebstore\.google\.com|^https:\/\/chrome\.google\.com\/webstore/;

// ---------------------------------------------------------------- agent workspace
// Every run (a side panel chat, a local AI run, an MCP client) is bound to its own "working tab". Tools act on
// that tab even while the user looks at another one, so the user is never blocked: clicks, typing and
// screenshots go through the debugger to the (possibly hidden) tab. The working tab and every tab the agent
// opens are put in an orange "Omni" tab group so it is visible in the tab strip where the agent works.

const runs = new Map(); // runKey -> { tabId, groupId, ownGroup, state, lastUsed, mcp }
const ourGroups = new Set(); // tab groups created by Omni (renamed per state; user groups are never renamed)
let runsLoaded = null;

function loadRuns() {
  if (!runsLoaded) {
    runsLoaded = chrome.storage.session
      .get('omniRuns')
      .then(({ omniRuns }) => {
        for (const [k, v] of Object.entries(omniRuns?.runs || {})) if (!runs.has(k)) runs.set(k, v);
        for (const g of omniRuns?.groups || []) ourGroups.add(g);
      })
      .catch(() => {});
  }
  return runsLoaded;
}

function saveRuns() {
  chrome.storage.session.set({ omniRuns: { runs: Object.fromEntries(runs), groups: [...ourGroups] } }).catch(() => {});
}

let wsPref = { at: 0, bg: true, group: true };
async function workspacePrefs() {
  if (Date.now() - wsPref.at > 4000) {
    const { settings } = await chrome.storage.local.get('settings').catch(() => ({}));
    wsPref = { at: Date.now(), bg: settings?.workInBackground !== false, group: settings?.groupTabs !== false };
  }
  return wsPref;
}

const GROUP_LOOK = {
  running: () => ({ title: t('group.running'), color: 'orange' }),
  approval: () => ({ title: t('group.approval'), color: 'yellow' }),
  done: () => ({ title: t('group.done'), color: 'green' }),
};

async function paintGroup(r) {
  if (r.groupId == null || !r.ownGroup || !chrome.tabGroups) return;
  try {
    await chrome.tabGroups.update(r.groupId, GROUP_LOOK[r.state || 'running']());
  } catch {
    r.groupId = null;
  }
}

// Put `tabId` into the run's group (creating the group on first use).
async function joinGroup(r, tabId = r.tabId) {
  if (!chrome.tabGroups || !(await workspacePrefs()).group) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (r.groupId != null && tab.groupId === r.groupId) return;
    if (r.groupId != null) {
      try {
        await chrome.tabGroups.get(r.groupId);
        await chrome.tabs.group({ groupId: r.groupId, tabIds: [tabId] });
        return;
      } catch {
        r.groupId = null;
      }
    }
    if (tab.groupId !== -1 && tab.groupId != null) {
      // Already grouped: reuse an earlier Omni group, but never rename a group the user made.
      r.groupId = tab.groupId;
      r.ownGroup = ourGroups.has(tab.groupId);
    } else {
      r.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
      r.ownGroup = true;
      ourGroups.add(r.groupId);
    }
    await paintGroup(r);
  } catch {}
}

let runTabListener = null;
export function setRunTabListener(fn) {
  runTabListener = fn;
}

function announce(key, r) {
  try {
    runTabListener?.(key, r.tabId, r.state);
  } catch {}
  chrome.runtime.sendMessage({ type: 'run-tab', run: key, tabId: r.tabId, state: r.state }).catch(() => {});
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

// Start a run bound to `tabId` (or the active tab of `windowId`).
export async function beginRun(key, { tabId, windowId, mcp = false } = {}) {
  await loadRuns();
  if (!Number.isInteger(tabId)) tabId = (await activeTabOf(windowId))?.id;
  if (!Number.isInteger(tabId)) return null;
  const prev = runs.get(key);
  const r = { tabId, groupId: prev?.groupId ?? null, ownGroup: prev?.ownGroup ?? false, state: 'running', lastUsed: Date.now(), mcp };
  runs.set(key, r);
  await joinGroup(r);
  await paintGroup(r);
  saveRuns();
  announce(key, r);
  return { tabId: r.tabId, groupId: r.groupId };
}

export async function endRun(key) {
  await loadRuns();
  const r = runs.get(key);
  if (!r) return;
  runs.delete(key);
  r.state = 'done';
  // Another run may still be working in the same group.
  const busy = [...runs.values()].some((o) => o.groupId != null && o.groupId === r.groupId);
  if (!busy) await paintGroup(r);
  saveRuns();
  announce(key, r);
}

export async function setRunState(key, state) {
  await loadRuns();
  const r = runs.get(key);
  if (!r || r.state === state) return;
  r.state = state;
  await paintGroup(r);
  saveRuns();
  announce(key, r);
}

export async function isOmniGroup(groupId) {
  await loadRuns();
  return ourGroups.has(groupId);
}

export async function runInfo(key) {
  await loadRuns();
  const r = runs.get(key);
  return r ? { tabId: r.tabId, groupId: r.groupId, state: r.state } : null;
}

// MCP clients have no explicit start/end: bind on first use, release after a quiet period.
export async function touchMcpRun(key, { tabId, windowId } = {}) {
  await loadRuns();
  const r = runs.get(key);
  if (r) {
    r.lastUsed = Date.now();
    if (r.state !== 'running') await setRunState(key, 'running');
    return;
  }
  await beginRun(key, { tabId: Number.isInteger(tabId) ? tabId : undefined, windowId, mcp: true });
}

setInterval(async () => {
  await loadRuns();
  const now = Date.now();
  for (const [key, r] of runs) {
    // MCP clients: 3 min without calls. Panel runs end explicitly; 30 min is only a safety net.
    if (now - r.lastUsed > (r.mcp ? 180000 : 1800000)) endRun(key);
  }
}, 30000);

chrome.tabs.onReplaced.addListener((added, removed) => {
  for (const r of runs.values()) if (r.tabId === removed) r.tabId = added;
  saveRuns();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await loadRuns();
  for (const [key, r] of runs) {
    if (r.tabId !== tabId || r.groupId == null) continue;
    // Keep working in another tab of the same group, if there is one.
    const rest = await chrome.tabs.query({ groupId: r.groupId }).catch(() => []);
    if (rest.length) {
      r.tabId = rest[rest.length - 1].id;
      announce(key, r);
    }
  }
  saveRuns();
});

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

async function inPage(tabId, func, args = [], world = 'ISOLATED') {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args, world });
  if (res && res.error) throw new Error(res.error.message || String(res.error));
  return res?.result;
}

function waitForLoad(tabId, timeout = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeout);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === 'complete') setTimeout(finish, 50);
    }).catch(finish);
  });
}

// ---------------------------------------------------------------- debugger

const sessions = new Map(); // tabId -> { console: [], lastUsed }
const lastShot = new Map(); // tabId -> { imgW, imgH, cssW, cssH }

chrome.debugger.onDetach.addListener((src) => sessions.delete(src.tabId));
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
  sessions.set(tabId, { console: [], lastUsed: Date.now() });
  await cdp(tabId, 'Runtime.enable').catch(() => {});
  await cdp(tabId, 'Log.enable').catch(() => {});
  // The working tab is often in the background: make the page behave as if focused (menus that close on blur,
  // focus-dependent widgets) and keep Chrome from freezing it while the agent works.
  await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await cdp(tabId, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
}

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

// Detach idle sessions so the "debugging" bar disappears when the agent is idle.
setInterval(() => {
  const now = Date.now();
  for (const [tabId, s] of sessions) {
    if (now - s.lastUsed > 120000) {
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

async function moveTo(tabId, x, y, modifiers = 0) {
  if (!(await humanPace())) {
    await mouse(tabId, 'mouseMoved', x, y, { modifiers });
    lastPointer.set(tabId, { x, y });
    return;
  }
  const from = lastPointer.get(tabId) || { x: x + rand(-160, 160), y: y + rand(-120, 120) };
  const dist = Math.hypot(x - from.x, y - from.y);
  const steps = Math.max(6, Math.min(28, Math.round(dist / 28)));
  // Quadratic Bezier with a perpendicular bend, eased in/out.
  const mx = (from.x + x) / 2 + rand(-0.25, 0.25) * (y - from.y);
  const my = (from.y + y) / 2 + rand(-0.25, 0.25) * (x - from.x);
  for (let i = 1; i <= steps; i++) {
    const t0 = i / steps;
    const t = t0 < 0.5 ? 2 * t0 * t0 : 1 - Math.pow(-2 * t0 + 2, 2) / 2;
    const px = (1 - t) * (1 - t) * from.x + 2 * (1 - t) * t * mx + t * t * x;
    const py = (1 - t) * (1 - t) * from.y + 2 * (1 - t) * t * my + t * t * y;
    await mouse(tabId, 'mouseMoved', Math.round(px), Math.round(py), { modifiers });
    await sleep(rand(8, 18));
  }
  lastPointer.set(tabId, { x, y });
}

// A debugger mouse press focuses the tab's window: if that window is minimized or is not the one the user is
// in, Chrome would bring it to the front. Then a "quiet" click is used instead: the pointer still moves through
// the debugger (hover works, nothing is focused) and the press/release/click sequence is dispatched in the page
// with user activation, so links, buttons, checkboxes, popups and file pickers keep working.
async function pressStealsFocus(tab) {
  try {
    const w = await chrome.windows.get(tab.windowId);
    return w.state === 'minimized' || !w.focused;
  } catch {
    return false;
  }
}

async function pointerClick(tab, x, y, opts = {}) {
  if (!(await pressStealsFocus(tab))) return trustedClick(tab.id, x, y, opts);
  await attach(tab.id);
  await moveTo(tab.id, x, y, opts.modifiers || 0);
  if (await humanPace()) await sleep(rand(60, 140));
  const r = await cdp(tab.id, 'Runtime.evaluate', {
    expression: `(${pageQuietClick})(${JSON.stringify([x, y, opts.button || 'left', opts.clickCount || 1, opts.modifiers || 0])})`,
    userGesture: true,
    returnByValue: true,
    awaitPromise: false,
  });
  if (r.exceptionDetails || !r.result?.value) throw new Error('Nothing to click at that point.');
}

function pageQuietClick([x, y, button, clickCount, mods]) {
  let el = document.elementFromPoint(x, y);
  while (el && el.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  if (!el) return false;
  const btn = { left: 0, middle: 1, right: 2 }[button] ?? 0;
  const buttons = [1, 4, 2][btn];
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: x,
    clientY: y,
    screenX: x + (window.screenX || 0),
    screenY: y + (window.screenY || 0),
    button: btn,
    altKey: !!(mods & 1),
    ctrlKey: !!(mods & 2),
    metaKey: !!(mods & 4),
    shiftKey: !!(mods & 8),
  };
  const ptr = (type, extra = {}) => el.dispatchEvent(new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...extra }));
  const mouse = (type, extra = {}) => el.dispatchEvent(new MouseEvent(type, { ...base, ...extra }));
  ptr('pointerover');
  ptr('pointerenter', { bubbles: false });
  mouse('mouseover');
  mouse('mouseenter', { bubbles: false });
  ptr('pointermove');
  mouse('mousemove');
  for (let i = 1; i <= clickCount; i++) {
    const down = ptr('pointerdown', { buttons });
    const md = down && mouse('mousedown', { buttons, detail: i });
    if (md) {
      const f = el.closest('input,textarea,select,button,a[href],summary,[tabindex],[contenteditable=""],[contenteditable="true"]');
      if (f && typeof f.focus === 'function') f.focus({ preventScroll: true });
      else if (document.activeElement && document.activeElement !== document.body && !document.activeElement.contains(el)) document.activeElement.blur();
    }
    ptr('pointerup');
    mouse('mouseup', { detail: i });
    if (btn === 0) mouse('click', { detail: i });
    else if (btn === 1) mouse('auxclick', { detail: i });
  }
  if (btn === 0 && clickCount === 2) mouse('dblclick', { detail: 2 });
  if (btn === 2) mouse('contextmenu');
  return true;
}

async function trustedClick(tabId, x, y, { button = 'left', clickCount = 1, modifiers = 0 } = {}) {
  await attach(tabId);
  await moveTo(tabId, x, y, modifiers);
  const human = await humanPace();
  if (human) await sleep(rand(60, 140));
  for (let i = 1; i <= clickCount; i++) {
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
  const refFor = (el) => {
    let id = S.byEl.get(el);
    if (!id) {
      id = 'e' + S.next++;
      S.byEl.set(el, id);
    }
    S.byId.set(id, new WeakRef(el));
    return id;
  };
  const maxChars = opts.maxChars || 30000;
  const mode = opts.mode || 'all';
  const query = (opts.query || '').toLowerCase().trim();
  const qWords = query.split(/\s+/).filter(Boolean);
  const out = [];
  let size = 0;
  let truncated = false;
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
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
      if (t.trim()) return clean(t);
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      if (el.id) {
        const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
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
    const cs = getComputedStyle(el);
    if (cs.display === 'contents') return true;
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0 && cs.overflow !== 'visible') return false;
    return true;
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
  function describe(el, role, name) {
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
    if (role === 'checkbox' || role === 'radio' || role === 'switch') {
      extras.push(el.checked || el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') extras.push('disabled');
    if (el.getAttribute('aria-expanded')) extras.push('expanded=' + el.getAttribute('aria-expanded'));
    if (role === 'iframe') extras.push('src=' + clean(el.src, 80));
    if (extras.length) line += ' ' + extras.join(' ');
    return line;
  }
  function walk(node, depth, quiet) {
    if (truncated) return;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (truncated) return;
      if (child.nodeType === 3) {
        if (mode === 'all') {
          const t = clean(child.textContent, 200);
          if (t && !quiet) emit(depth, `- text "${t.replace(/"/g, "'")}"`);
        }
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child;
      if (SKIP.has(el.tagName)) continue;
      if (el.tagName === 'svg' || el.tagName === 'SVG') {
        const n = el.getAttribute('aria-label');
        if (n && mode !== 'interactive') emit(depth, `- img "${clean(n)}"`);
        continue;
      }
      if (!visible(el)) continue;
      const role = (el.getAttribute('role') || '').split(' ')[0] || implicitRole(el);
      const interactive = isInteractive(el, role);
      const name = accName(el, role);
      let shown = false;
      if (interactive) {
        emit(depth, `${describe(el, role || 'generic', name)} [ref=${refFor(el)}]`);
        shown = true;
      } else if (mode !== 'interactive' && STRUCT_ROLES.has(role) && (name || !['img', 'cell', 'row', 'listitem'].includes(role))) {
        emit(depth, `${describe(el, role, name)} [ref=${refFor(el)}]`);
        shown = true;
      }
      // Elements whose name already contains their text don't repeat text children.
      const namedLeaf = shown && name && (interactive || role === 'heading');
      if (namedLeaf && el.children.length === 0) continue;
      const q = quiet || namedLeaf;
      if (el.shadowRoot) walk(el.shadowRoot, depth + (shown ? 1 : 0), q);
      walk(el, depth + (shown ? 1 : 0), q);
    }
  }
  walk(document.body || document.documentElement, 0, false);
  return {
    url: location.href,
    title: document.title,
    tree: out.join('\n'),
    truncated,
    found,
    viewport: {
      width: innerWidth,
      height: innerHeight,
      scrollY: Math.round(scrollY),
      scrollHeight: document.documentElement.scrollHeight,
    },
  };
}

function pageResolveRef(ref, doScroll) {
  const S = window.__omni;
  const el = S && S.byId.get(ref) && S.byId.get(ref).deref();
  if (!el || !el.isConnected) return { error: `Ref ${ref} not found or stale. Call read_page or find again.` };
  if (doScroll) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const labelled = el.labels && el.labels[0] ? el.labels[0].innerText : '';
  const own = /^(checkbox|radio)$/i.test(el.type || '') ? '' : el.value;
  const name = (el.getAttribute('aria-label') || labelled || el.innerText || own || el.title || el.alt || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    w: r.width,
    h: r.height,
    tag: el.tagName.toLowerCase(),
    name,
    inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
  };
}

function pageDescribePoint(x, y) {
  const el = document.elementFromPoint(x, y);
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
  } else el = document.elementFromPoint(x, y);
  if (!el) return false;
  el.focus && el.focus();
  el.click();
  return true;
}

function pageFocusRef(ref, clear) {
  const S = window.__omni;
  const el = S && S.byId.get(ref) && S.byId.get(ref).deref();
  if (!el) return { error: `Ref ${ref} not found or stale.` };
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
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
  const el = document.activeElement;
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
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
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
  let t = (root.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (root !== document.body && t.length < 400) t = (document.body.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return { title: document.title, url: location.href, text: t.slice(0, maxChars), truncated: t.length > maxChars, total: t.length };
}

function pageViewport() {
  return { w: innerWidth, h: innerHeight };
}

function pageScrollPos() {
  const d = document.scrollingElement || document.documentElement;
  return { x: Math.round(scrollX), y: Math.round(scrollY), canScroll: d.scrollHeight > innerHeight + 2 || d.scrollWidth > innerWidth + 2 };
}

function pageScrollFallback(dx, dy) {
  scrollBy(dx, dy);
  return { scrollY: Math.round(scrollY), scrollHeight: document.documentElement.scrollHeight };
}

// ---------------------------------------------------------------- visible agent cursor + "controlled" glow
// Runs in the extension's isolated world; drawn in a closed shadow root with pointer-events:none,
// so it never intercepts the real (trusted) input events or the page's own scripts.

function pageOverlay(cmd) {
  let o = window.__omniOverlay;
  if (!o || !o.host.isConnected) {
    const host = document.createElement('omni-agent-overlay');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      :host{all:initial}
      .glow{position:fixed;inset:0;pointer-events:none;opacity:0;transition:opacity .35s;
        box-shadow:inset 0 0 0 2px rgba(217,119,87,.95),inset 0 0 28px rgba(217,119,87,.45)}
      .glow.on{opacity:1}
      .cur{position:fixed;left:0;top:0;width:26px;height:26px;pointer-events:none;opacity:0;
        transition:transform .42s cubic-bezier(.22,.9,.3,1),opacity .25s;will-change:transform;filter:drop-shadow(0 2px 4px rgba(0,0,0,.35))}
      .cur.on{opacity:1}
      .tag{position:absolute;left:20px;top:20px;font:600 11px/1 system-ui,sans-serif;color:#fff;background:#d97757;
        padding:3px 6px;border-radius:6px;white-space:nowrap}
      .rip{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;pointer-events:none;
        border:2px solid #d97757;background:rgba(217,119,87,.25);animation:rip .55s ease-out forwards}
      @keyframes rip{from{transform:scale(.3);opacity:1}to{transform:scale(1.6);opacity:0}}
    </style><div class="glow"></div><div class="cur"><svg viewBox="0 0 24 24" width="26" height="26">
      <path d="M3 2l7.5 19 2.6-7.4L20.5 11z" fill="#d97757" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><span class="tag">Omni</span></div>`;
    document.documentElement.appendChild(host);
    o = window.__omniOverlay = { host, root, glow: root.querySelector('.glow'), cur: root.querySelector('.cur'), timer: 0, x: innerWidth / 2, y: innerHeight / 2 };
    o.cur.style.transform = `translate(${o.x}px,${o.y}px)`;
  }
  if (cmd.op === 'hide') {
    o.host.style.visibility = 'hidden';
    return true;
  }
  o.host.style.visibility = 'visible';
  if (cmd.op === 'show') return true;
  o.glow.classList.add('on');
  if (cmd.label) o.root.querySelector('.tag').textContent = cmd.label;
  if (cmd.op === 'move' || cmd.op === 'click') {
    o.cur.classList.add('on');
    o.cur.style.transform = `translate(${cmd.x}px,${cmd.y}px)`;
    o.x = cmd.x;
    o.y = cmd.y;
    if (cmd.op === 'click') {
      setTimeout(() => {
        const r = document.createElement('div');
        r.className = 'rip';
        r.style.left = cmd.x + 'px';
        r.style.top = cmd.y + 'px';
        o.root.appendChild(r);
        setTimeout(() => r.remove(), 600);
      }, 380);
    }
  }
  clearTimeout(o.timer);
  o.timer = setTimeout(() => {
    o.glow.classList.remove('on');
    o.cur.classList.remove('on');
  }, 6000);
  return true;
}

let cursorPref = { at: 0, on: true };
async function cursorEnabled() {
  if (Date.now() - cursorPref.at > 4000) {
    const { settings } = await chrome.storage.local.get('settings').catch(() => ({}));
    cursorPref = { at: Date.now(), on: settings?.showCursor !== false };
  }
  return cursorPref.on;
}

// Animate the visible cursor to (x, y) before a real input event lands there.
async function showCursor(tabId, op, x, y) {
  if (!(await cursorEnabled())) return;
  try {
    await inPage(tabId, pageOverlay, [{ op, x, y }]);
    if (op === 'move' || op === 'click') await sleep(430);
  } catch {}
}

// ---------------------------------------------------------------- coordinates

function toCss(tabId, coord) {
  if (!Array.isArray(coord) || coord.length < 2) throw new Error('coordinate must be [x, y].');
  const s = lastShot.get(tabId);
  const k = s ? s.cssW / s.imgW : 1;
  return { x: Math.round(coord[0] * k), y: Math.round(coord[1] * k) };
}

async function targetPoint(tab, input) {
  if (input.ref) {
    const r = await inPage(tab.id, pageResolveRef, [input.ref, true]);
    if (r.error) throw new Error(r.error);
    await sleep(60);
    return r;
  }
  if (input.coordinate) return toCss(tab.id, input.coordinate);
  throw new Error('Provide "ref" or "coordinate".');
}

// ---------------------------------------------------------------- screenshot

const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => null)]);

// A hidden page may have no fresh frame to copy. If the plain capture does not answer, retry with a capture that
// re-lays out the page at its own viewport size, which makes Chrome produce a new frame for it.
async function hiddenScreenshot(tabId) {
  const plain = await withTimeout(cdp(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 72 }), 4000).catch(() => null);
  if (plain?.data) return plain.data;
  const m = await cdp(tabId, 'Page.getLayoutMetrics').catch(() => null);
  const vp = m?.cssLayoutViewport || m?.layoutViewport;
  const forced = await withTimeout(
    cdp(tabId, 'Page.captureScreenshot', {
      format: 'jpeg',
      quality: 72,
      captureBeyondViewport: true,
      ...(vp ? { clip: { x: vp.pageX, y: vp.pageY, width: vp.clientWidth, height: vp.clientHeight, scale: 1 } } : {}),
    }),
    8000,
  ).catch(() => null);
  if (forced?.data) return forced.data;
  throw new Error('Could not capture this tab while it is hidden. Use read_page / get_page_text instead.');
}

let lastCapture = 0;
async function captureTab(tab) {
  const { bg } = await workspacePrefs();
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  let dataUrl;
  if (bg && (!tab.active || win?.state === 'minimized')) {
    // Hidden tab or minimized window: capture through the debugger, without switching tabs or restoring windows.
    await attach(tab.id);
    const hid = await inPage(tab.id, pageOverlay, [{ op: 'hide' }]).catch(() => false);
    try {
      dataUrl = 'data:image/jpeg;base64,' + (await hiddenScreenshot(tab.id));
    } finally {
      if (hid) inPage(tab.id, pageOverlay, [{ op: 'show' }]).catch(() => {});
    }
  } else {
    if (!tab.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(250);
    }
    const wait = 550 - (Date.now() - lastCapture); // Chrome limits captureVisibleTab to ~2/s
    if (wait > 0) await sleep(wait);
    lastCapture = Date.now();
    // Keep the agent cursor/glow out of what the model sees.
    const hid = await inPage(tab.id, pageOverlay, [{ op: 'hide' }]).catch(() => false);
    try {
      dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 72 });
    } finally {
      if (hid) inPage(tab.id, pageOverlay, [{ op: 'show' }]).catch(() => {});
    }
  }
  let css = null;
  try {
    const v = await inPage(tab.id, pageViewport);
    css = { w: v.w, h: v.h };
  } catch {}
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  const targetW = Math.min(css ? css.w : bmp.width, 1280);
  const scale = targetW / bmp.width;
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.72 });
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  const cssW = css ? css.w : bmp.width;
  const cssH = css ? css.h : bmp.height;
  lastShot.set(tab.id, { imgW: w, imgH: h, cssW, cssH });
  return { data: btoa(bin), w, h };
}

// ---------------------------------------------------------------- tool impls

const impl = {
  async read_page(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const r = await inPage(tab.id, pageReadTree, [{ mode: input.filter === 'interactive' ? 'interactive' : 'all', maxChars: input.max_chars || 30000 }]);
    const head = `Tab ${tab.id} · ${r.title}\n${r.url}\nViewport ${r.viewport.width}x${r.viewport.height}, scrollY ${r.viewport.scrollY}/${r.viewport.scrollHeight}`;
    return text(`${head}\n\n${r.tree || '(no elements found)'}${r.truncated ? '\n\n[truncated — use find or filter "interactive"]' : ''}`);
  },

  async find(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const r = await inPage(tab.id, pageReadTree, [{ mode: 'find', query: input.query, maxChars: 20000 }]);
    return text(r.tree ? `${r.found} match(es) for "${input.query}":\n${r.tree}` : `No elements match "${input.query}". Try read_page or a screenshot.`);
  },

  async get_page_text(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const r = await inPage(tab.id, pageText, [input.max_chars || 40000]);
    return text(`${r.title}\n${r.url}\n\n${r.text}${r.truncated ? `\n\n[truncated: ${r.total} chars total]` : ''}`);
  },

  async screenshot(input, ctx) {
    const tab = await resolveTab(input, ctx);
    const shot = await captureTab(tab);
    return {
      content: [
        { type: 'image', mediaType: 'image/jpeg', data: shot.data },
        { type: 'text', text: `Screenshot of tab ${tab.id} (${tab.title || ''} — ${tab.url}), ${shot.w}x${shot.h}px. Use these pixel coordinates for click/hover/scroll.` },
      ],
    };
  },

  async click(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const p = await targetPoint(tab, input);
    const button = input.button || 'left';
    const clickCount = Math.min(Math.max(input.click_count || 1, 1), 3);
    await showCursor(tab.id, 'click', p.x, p.y);
    try {
      await pointerClick(tab, p.x, p.y, { button, clickCount, modifiers: parseModifiers(input.modifiers) });
    } catch (e) {
      const ok = await inPage(tab.id, pageFallbackClick, [input.ref || null, p.x, p.y]);
      if (!ok) throw e;
    }
    await sleep(300);
    const label = p.name ? ` "${p.name}"` : '';
    return text(`Clicked${label} at (${p.x}, ${p.y})${clickCount > 1 ? ` x${clickCount}` : ''}.`);
  },

  async hover(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const p = await targetPoint(tab, input);
    await showCursor(tab.id, 'move', p.x, p.y);
    await attach(tab.id);
    await moveTo(tab.id, p.x, p.y);
    await sleep(250);
    return text(`Hovering at (${p.x}, ${p.y}).`);
  },

  async type(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    if (input.ref) {
      const p = await targetPoint(tab, input);
      await showCursor(tab.id, 'click', p.x, p.y);
      try {
        await pointerClick(tab, p.x, p.y);
      } catch {}
      const f = await inPage(tab.id, pageFocusRef, [input.ref, !!input.clear]);
      if (f.error) throw new Error(f.error);
    } else if (input.clear) {
      await attach(tab.id);
      await pressCombo(tab.id, 'ctrl+a');
    }
    try {
      await attach(tab.id);
      await typeText(tab.id, input.text);
    } catch (e) {
      const ok = await inPage(tab.id, pageInsertTextFallback, [input.text]);
      if (!ok) throw e;
    }
    return text(`Typed ${input.text.length} character(s).`);
  },

  async key(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    await showCursor(tab.id, 'pulse');
    await attach(tab.id);
    const seq = String(input.keys).trim().split(/\s+/).filter(Boolean);
    const times = Math.min(Math.max(input.repeat || 1, 1), 50);
    for (let i = 0; i < times; i++) {
      for (const combo of seq) {
        await pressCombo(tab.id, combo);
        await sleep(40);
      }
    }
    await sleep(150);
    return text(`Pressed ${seq.join(' ')}${times > 1 ? ` x${times}` : ''}.`);
  },

  async form_input(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    const at = await inPage(tab.id, pageResolveRef, [input.ref, true]).catch(() => null);
    if (at && !at.error) await showCursor(tab.id, 'click', at.x, at.y);
    const r = await inPage(tab.id, pageSetValue, [input.ref, input.value]);
    if (r.error) throw new Error(r.error);
    return text(`Set ${input.ref}${r.set !== undefined ? ` to "${r.set}"` : ''}.`);
  },

  async scroll(input, ctx) {
    const tab = await resolveTab(input, ctx);
    assertScriptable(tab);
    if (input.ref && !input.direction) {
      const r = await inPage(tab.id, pageResolveRef, [input.ref, true]);
      if (r.error) throw new Error(r.error);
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
      p = { x: Math.round(v.w / 2), y: Math.round(v.h / 2) };
    }
    await showCursor(tab.id, 'move', p.x, p.y);
    const before = await inPage(tab.id, pageScrollPos).catch(() => null);
    try {
      await attach(tab.id);
      await moveTo(tab.id, p.x, p.y);
      const wheel = (ddx, ddy) => Promise.race([mouse(tab.id, 'mouseWheel', p.x, p.y, { deltaX: ddx, deltaY: ddy }).catch(() => {}), sleep(400)]);
      if (await humanPace()) {
        // Several wheel notches instead of one jump.
        const n = Math.min(ticks, 10);
        for (let i = 0; i < n; i++) {
          wheel(dx / n, dy / n);
          await sleep(rand(45, 90));
        }
      } else wheel(dx, dy);
      await sleep(350);
      const after = await inPage(tab.id, pageScrollPos).catch(() => null);
      if (before && after && before.x === after.x && before.y === after.y && before.canScroll) await inPage(tab.id, pageScrollFallback, [dx, dy]);
    } catch {
      await inPage(tab.id, pageScrollFallback, [dx, dy]);
    }
    return text(`Scrolled ${dir} by ${ticks}.`);
  },

  async navigate(input, ctx) {
    const tab = await resolveTab(input, ctx);
    const u = String(input.url || '').trim();
    if (u === 'back') await chrome.tabs.goBack(tab.id);
    else if (u === 'forward') await chrome.tabs.goForward(tab.id);
    else if (u === 'reload') await chrome.tabs.reload(tab.id);
    else {
      const url = /^[a-z][a-z0-9+.-]*:/i.test(u) ? u : 'https://' + u;
      if (/^javascript:/i.test(url)) throw new Error('javascript: URLs are not allowed; use the javascript tool.');
      await chrome.tabs.update(tab.id, { url });
    }
    await sleep(200);
    await waitForLoad(tab.id);
    const t = await chrome.tabs.get(tab.id);
    return text(`Now at: ${t.title || ''}\n${t.url}`);
  },

  async tabs_list(_input, ctx) {
    await loadRuns();
    const mine = ctx?.run ? runs.get(ctx.run)?.tabId : undefined;
    const tabs = await chrome.tabs.query({ windowType: 'normal' });
    const lines = tabs.map((t) => `${t.id === mine ? '>' : t.active ? '*' : ' '} ${t.id}  [win ${t.windowId}]  ${t.title || '(untitled)'} — ${t.url}`);
    const legend = mine !== undefined ? '\n\n> = your working tab (tools act on it by default), * = tab the user is looking at' : '';
    return text((lines.join('\n') || 'No tabs.') + legend);
  },

  async tabs_create(input, ctx) {
    await loadRuns();
    let r = ctx?.run ? runs.get(ctx.run) : null;
    const lazy = !r && !!ctx?.run && ctx.source === 'mcp';
    const background = (!!r || lazy) && (await workspacePrefs()).bg;
    const opts = { active: !background };
    if (input.url) opts.url = /^[a-z][a-z0-9+.-]*:/i.test(input.url) ? input.url : 'https://' + input.url;
    const cur = r ? await chrome.tabs.get(r.tabId).catch(() => null) : null;
    if (cur) {
      opts.windowId = cur.windowId;
      opts.index = cur.index + 1;
    } else if (Number.isInteger(ctx?.windowId)) opts.windowId = ctx.windowId;
    const t = await chrome.tabs.create(opts);
    if (lazy) {
      await beginRun(ctx.run, { tabId: t.id, mcp: true });
      r = runs.get(ctx.run);
    } else if (r) {
      r.tabId = t.id;
      r.lastUsed = Date.now();
      await joinGroup(r, t.id);
      saveRuns();
      announce(ctx.run, r);
    }
    if (input.url) await waitForLoad(t.id);
    const fresh = await chrome.tabs.get(t.id);
    const note = r ? ` It is now your working tab${background ? ' (opened in the background, in your tab group; the user keeps their own tab)' : ''}.` : '';
    return text(`Opened tab ${t.id}: ${fresh.title || ''} ${fresh.url || fresh.pendingUrl || ''}.${note}`);
  },

  async tabs_switch(input, ctx) {
    await loadRuns();
    let r = ctx?.run ? runs.get(ctx.run) : null;
    if (!r && ctx?.run && ctx.source === 'mcp') {
      await beginRun(ctx.run, { tabId: input.tabId, mcp: true });
      r = runs.get(ctx.run);
    }
    if (r && (await workspacePrefs()).bg) {
      const tab = await chrome.tabs.get(input.tabId).catch(() => null);
      if (!tab) throw new Error(`Tab ${input.tabId} not found. Use tabs_list.`);
      r.tabId = tab.id;
      r.lastUsed = Date.now();
      await joinGroup(r, tab.id);
      saveRuns();
      announce(ctx.run, r);
      return text(`Now working in tab ${tab.id}: ${tab.title} — ${tab.url} (in the background; the user's view is unchanged).`);
    }
    const tab = await chrome.tabs.update(input.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    if (r) {
      r.tabId = tab.id;
      saveRuns();
      announce(ctx.run, r);
    }
    return text(`Switched to tab ${tab.id}: ${tab.title} — ${tab.url}`);
  },

  async tabs_close(input) {
    await chrome.tabs.remove(input.tabId);
    return text(`Closed tab ${input.tabId}.`);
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

  async wait(input) {
    const s = Math.min(Math.max(Number(input.seconds) || 1, 0), 30);
    await sleep(s * 1000);
    return text(`Waited ${s}s.`);
  },
};

export async function executeTool(name, input = {}, ctx = {}) {
  const fn = impl[name];
  if (!fn) return fail(`Unknown tool "${name}".`);
  try {
    return await fn(input || {}, ctx);
  } catch (e) {
    let msg = e && e.message ? e.message : String(e);
    if (/Cannot access|cannot be scripted|chrome:\/\//i.test(msg)) msg += ' (This page is protected from extensions.)';
    if (/Another debugger/i.test(msg)) msg += ' (Close DevTools/other debuggers on this tab, or another extension holds it.)';
    return fail(`${name} failed: ${msg}`);
  }
}

// Human-readable description of what an action would touch (for approval prompts).
export async function describeTarget(name, input = {}, ctx = {}) {
  try {
    const tab = await resolveTab(input, ctx);
    let target = null;
    if (input.ref && !RESTRICTED.test(tab.url || '')) {
      const r = await inPage(tab.id, pageResolveRef, [input.ref, false]);
      if (!r.error) target = { tag: r.tag, name: r.name };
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
