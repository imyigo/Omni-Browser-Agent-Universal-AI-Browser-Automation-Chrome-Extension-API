// Settings + conversation persistence (chrome.storage.local, device-local, never synced).
import { PRESETS } from './providers.js';

export const DEFAULT_SETTINGS = {
  profiles: [],
  activeProfileId: null,
  permissionMode: 'risky', // 'ask' | 'risky' | 'auto'
  maxSteps: 40,
  customInstructions: '',
  // Token is optional: the broker on this computer recognises this extension by its id.
  mcp: { enabled: true, url: 'ws://127.0.0.1:17333/extension', token: '', label: '' },
  browserId: '', // stable id of this browser profile for the broker / MCP routing
  browserDefaultProfileId: null, // the model this browser "feeds from" (shown to MCP clients)
  showCursor: true,
  humanPace: true, // natural mouse paths and per-character typing
  workInBackground: true, // the agent keeps working in its own tab while the user uses other tabs
  groupTabs: true, // put the agent's tabs in an "Omni" tab group
  language: 'auto', // 'auto' follows Chrome's UI language
  schema: 2,
};

export function newProfile(preset = 'anthropic') {
  const p = PRESETS[preset] || PRESETS.custom;
  return {
    id: 'p_' + Math.random().toString(36).slice(2, 10),
    name: p.label,
    preset,
    kind: p.kind,
    baseUrl: p.baseUrl,
    apiKey: '',
    model: p.model,
    vision: true,
    maxTokens: p.kind === 'anthropic' ? 32000 : '',
    effort: '',
    thinking: 'auto',
  };
}

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  s.mcp = { ...DEFAULT_SETTINGS.mcp, ...(s.mcp || {}) };
  let dirty = false;
  if (!settings || (settings.schema || 1) < 2) {
    // v1 -> v2: the bridge is on by default and no longer needs a pasted token locally.
    s.mcp.enabled = true;
    if (s.mcp.token && !/^[A-Za-z0-9_-]{20,}$/.test(s.mcp.token)) s.mcp.token = '';
    s.schema = 2;
    dirty = true;
  }
  if (!s.browserId) {
    s.browserId = 'br-' + Math.random().toString(36).slice(2, 10);
    dirty = true;
  }
  if (!s.activeProfileId && s.profiles.length) s.activeProfileId = s.profiles[0].id;
  if (dirty) await chrome.storage.local.set({ settings: s });
  return s;
}

// Profile for a locally installed CLI agent (Claude Code, Codex, Gemini CLI): no API key, runs through the broker.
export function newLocalProfile(agent) {
  return {
    id: 'p_' + Math.random().toString(36).slice(2, 10),
    name: agent.name,
    preset: 'local',
    kind: 'local',
    agent: agent.id,
    baseUrl: '',
    apiKey: '',
    model: (agent.models && agent.models[0]) || 'default',
    models: agent.models || ['default'],
    vision: true,
    thinking: 'auto',
  };
}

export async function saveSettings(s) {
  await chrome.storage.local.set({ settings: s });
  chrome.runtime.sendMessage({ type: 'settings-changed' }).catch(() => {});
}

const MAX_CONVS = 100;

export async function listConversations() {
  const { convIndex } = await chrome.storage.local.get('convIndex');
  return (convIndex || []).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function loadConversation(id) {
  const key = 'conv:' + id;
  const data = await chrome.storage.local.get(key);
  const c = data[key];
  if (c) c.alwaysAllowed = new Set(c.alwaysAllowed || []);
  return c || null;
}

// Several chats can run at once (in the service worker); writes to the shared index are queued so that one
// save never overwrites another's index entry.
let writeQueue = Promise.resolve();
const queued = (fn) => (writeQueue = writeQueue.then(fn, fn));

export function saveConversation(conv) {
  return queued(() => writeConversation(conv));
}

async function writeConversation(conv) {
  conv.updatedAt = Date.now();
  const stored = { ...conv, alwaysAllowed: [...(conv.alwaysAllowed || [])] };
  for (const k of Object.keys(stored)) if (k.startsWith('__')) delete stored[k];
  const index = await listConversations();
  const entry = { id: conv.id, title: conv.title || '', updatedAt: conv.updatedAt };
  const next = [entry, ...index.filter((e) => e.id !== conv.id)];
  const drop = next.slice(MAX_CONVS);
  await chrome.storage.local.set({ ['conv:' + conv.id]: stored, convIndex: next.slice(0, MAX_CONVS) });
  if (drop.length) await chrome.storage.local.remove(drop.map((e) => 'conv:' + e.id));
}

export function deleteConversation(id) {
  return queued(() => removeConversation(id));
}

async function removeConversation(id) {
  const index = await listConversations();
  await chrome.storage.local.set({ convIndex: index.filter((e) => e.id !== id) });
  await chrome.storage.local.remove('conv:' + id);
}

export function newConversation() {
  return { id: 'c_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: '', messages: [], alwaysAllowed: new Set(), createdAt: Date.now() };
}
