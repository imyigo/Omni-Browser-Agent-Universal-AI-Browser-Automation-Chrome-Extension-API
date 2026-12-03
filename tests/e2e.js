// End-to-end test: isolated headless Chrome + Omni extension + mock LLMs + MCP server.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const EXT = process.argv[2] || path.join(__dirname, '..', 'extension');
const MCP = process.argv[3] || path.join(__dirname, '..', 'mcp', 'server.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, info = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
};

// Chrome binary: CHROME env var, else the usual install path for this OS.
const CHROME =
  process.env.CHROME ||
  {
    win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  }[process.platform] ||
  ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p)) ||
  'google-chrome';
// HEADFUL=1 runs a real windowed Chrome (e.g. under xvfb-run on Linux): closest to what users see.
const HEADLESS = process.env.HEADFUL !== '1';

class Chrome {
  launch() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-e2e-'));
    const flags = ['--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${this.dir}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900'];
    if (HEADLESS) flags.unshift('--headless=new');
    if (process.platform === 'linux' && process.getuid?.() === 0) flags.push('--no-sandbox');
    this.proc = spawn(
      CHROME,
      [...flags, 'about:blank'],
      { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] },
    );
    this.proc.stderr.on('data', () => {});
    this.id = 0;
    this.cbs = new Map();
    let buf = Buffer.alloc(0);
    this.proc.stdio[4].on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      let i;
      while ((i = buf.indexOf(0)) !== -1) {
        const msg = JSON.parse(buf.slice(0, i).toString());
        buf = buf.slice(i + 1);
        if (msg.id && this.cbs.has(msg.id)) {
          const cb = this.cbs.get(msg.id);
          this.cbs.delete(msg.id);
          msg.error ? cb.rej(new Error(JSON.stringify(msg.error))) : cb.res(msg.result);
        }
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.cbs.set(id, { res, rej });
      this.proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  async eval(sessionId, expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

async function attach(c, targetId) {
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  return sessionId;
}

async function waitFor(fn, timeout = 20000, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
}

(async () => {
  await fetch('http://127.0.0.1:18999/log/reset').catch(() => {});
  const c = new Chrome();
  c.launch();
  await sleep(1500);
  const { id: extId } = await c.send('Extensions.loadUnpacked', { path: EXT });
  check('extension loads', !!extId, extId);
  await sleep(1000);

  // Service worker is up?
  const { targetInfos } = await c.send('Target.getTargets');
  const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId));
  check('service worker running (no startup errors)', !!sw);

  const { targetId: pageTarget } = await c.send('Target.createTarget', { url: 'http://127.0.0.1:18999/page' });
  await sleep(1200);
  const { targetId: panelTarget } = await c.send('Target.createTarget', { url: `chrome-extension://${extId}/sidepanel.html`, background: true });
  await sleep(1500);
  const panel = await attach(c, panelTarget);
  const page = await attach(c, pageTarget);
  await c.send('Runtime.enable', {}, panel);
  await waitFor(() => c.eval(panel, "typeof chrome.tabs === 'object' && document.readyState === 'complete'"));

  // ---- tools directly
  const tabId = await c.eval(panel, `chrome.tabs.query({url:'http://127.0.0.1:18999/*'}).then(t=>t[0].id)`);
  const tool = (name, input) => c.eval(panel, `chrome.runtime.sendMessage({type:'tool', name:${JSON.stringify(name)}, input:${JSON.stringify({ ...input, tabId })}})`);
  let r = await tool('read_page', { filter: 'interactive' });
  const tree = r.content[0].text;
  check('read_page returns refs', /button "Artır".*\[ref=e\d+\]/.test(tree) && /textbox "Ad"/.test(tree), tree.split('\n').slice(4, 9).join(' | '));
  r = await tool('read_page', {});
  check('read_page all mode has heading + text', /heading "Test Formu"/.test(r.content[0].text) && /Sayaç/.test(r.content[0].text));
  r = await tool('find', { query: 'kabul' });
  check('find', /checkbox "Kabul ediyorum"/.test(r.content[0].text), r.content[0].text.split('\n')[1]);
  r = await tool('get_page_text', {});
  check('get_page_text', /Sayaç: 0/.test(r.content[0].text));
  r = await tool('screenshot', {});
  const img = r.content.find((x) => x.type === 'image');
  check('screenshot returns jpeg', !!img && img.data.length > 1000, r.content.find((x) => x.type === 'text')?.text);
  r = await tool('click', { coordinate: [5, 5] });
  check('click by coordinate', !r.isError, r.content[0].text);
  r = await tool('key', { keys: 'Tab shift+Tab' });
  check('key presses', !r.isError, r.content[0].text);
  r = await tool('scroll', { direction: 'down', amount: 2 });
  check('scroll', !r.isError, r.content[0].text);
  r = await tool('read_console', {});
  r = await c.eval(page, `console.error('boom-test'); 1`);
  r = await tool('read_console', { only_errors: true });
  check('read_console captures errors', /boom-test/.test(r.content[0].text), r.content[0].text);
  r = await tool('tabs_list', {});
  check('tabs_list', /Omni Test Page/.test(r.content[0].text));
  r = await tool('click', { ref: 'e99999' });
  check('stale ref -> clear error', r.isError && /not found/.test(r.content[0].text), r.content[0].text);
  r = await c.eval(panel, `chrome.runtime.sendMessage({type:'tool', name:'navigate', input:{url:'chrome://settings', tabId:${tabId}}})`);
  r = await tool('read_page', {});
  check('protected page -> clear error', r.isError && /protected|cannot be controlled/i.test(r.content[0].text), r.content[0].text.slice(0, 120));
  await tool('navigate', { url: 'http://127.0.0.1:18999/page' });

  // ---- full agent loop via the side panel UI with a mock OpenAI-compatible provider
  await c.eval(
    panel,
    `chrome.storage.local.set({settings:{profiles:[{id:'p1',name:'Mock OpenAI',preset:'custom',kind:'openai',baseUrl:'http://127.0.0.1:18999/v1',apiKey:'x',model:'mock-gpt',vision:true},{id:'p2',name:'Mock Claude',preset:'custom-anthropic',kind:'anthropic',baseUrl:'http://127.0.0.1:18999/anthropic',apiKey:'x',model:'claude-opus-5-5',vision:true,maxTokens:32000}],activeProfileId:'p1',permissionMode:'auto',maxSteps:20,customInstructions:'',mcp:{enabled:false,url:'ws://127.0.0.1:17399/extension',token:''}}})`,
  );
  await c.send('Page.reload', {}, panel);
  await sleep(1500);
  await waitFor(() => c.eval(panel, `document.getElementById('modelName').textContent === 'mock-gpt'`));
  await c.eval(panel, `document.getElementById('input').value='Formu doldur'; document.getElementById('sendBtn').click(); 1`);
  const done = await waitFor(() => c.eval(panel, `document.body.innerText.includes('form dolduruldu') && !document.getElementById('sendBtn').classList.contains('stop')`), 40000);
  check('OpenAI-compatible agent loop completes', !!done, done ? '' : await c.eval(panel, 'document.body.innerText.slice(0,600)'));
  const pageState = await c.eval(page, `JSON.stringify({ad: ad.value, sayac: c.textContent, sehir: sehir.value, ok: ok.checked})`);
  check('agent actions changed the page', pageState === '{"ad":"Ada","sayac":"1","sehir":"ank","ok":true}', pageState);
  const ui = await c.eval(panel, `({tools: document.querySelectorAll('.tool').length, ok: document.querySelectorAll('.tool.ok').length, err: document.querySelectorAll('.tool.err').length, table: !!document.querySelector('.md table'), errText: [...document.querySelectorAll('.tool.err .tool-body')].map(e=>e.innerText).join(' || ')})`);
  check('UI shows tool cards all ok + markdown table', ui.tools === 7 && ui.ok === 7 && ui.table, JSON.stringify(ui));
  const log1 = await (await fetch('http://127.0.0.1:18999/log')).json();
  check('screenshot forwarded as image to OpenAI-compatible API', log1.some((l) => l.api === 'openai' && l.hasImageMsg));

  // history persisted
  const hist = await c.eval(panel, `chrome.storage.local.get('convIndex').then(x=>x.convIndex.length)`);
  check('conversation saved to history', hist >= 1);

  // ---- Anthropic adapter (thinking replay, tool loop) in "ask" mode with approval
  await c.eval(panel, `chrome.storage.local.get('settings').then(({settings})=>{settings.activeProfileId='p2'; settings.permissionMode='ask'; return chrome.storage.local.set({settings})})`);
  await c.send('Page.reload', {}, panel);
  await sleep(1500);
  await waitFor(() => c.eval(panel, `document.getElementById('modelName').textContent === 'claude-opus-5-5'`));
  await c.eval(panel, `document.getElementById('input').value='Artır butonuna bas'; document.getElementById('sendBtn').click(); 1`);
  const appr = await waitFor(() => c.eval(panel, `!!document.querySelector('.approval .btn.primary')`), 20000);
  check('ask mode shows approval card', !!appr, appr ? await c.eval(panel, `document.querySelector('.approval .what').innerText`) : '');
  if (appr) await c.eval(panel, `document.querySelector('.approval .btn.primary').click(); 1`);
  const done2 = await waitFor(() => c.eval(panel, `document.body.innerText.includes('Anthropic akışı tamam')`), 20000);
  check('Anthropic agent loop completes', !!done2);
  const sayac = await c.eval(page, `c.textContent`);
  check('Anthropic click executed after approval', sayac === '2', sayac);
  const log2 = (await (await fetch('http://127.0.0.1:18999/log')).json()).filter((l) => l.api === 'anthropic');
  check('thinking blocks replayed with signature', log2.length === 3 && log2.every((l) => l.thinkingReplayed), JSON.stringify(log2.map((l) => l.thinkingReplayed)));
  check(
    'Anthropic request shape (adaptive thinking, headers, caching, no temperature)',
    log2[0].thinkingParam?.type === 'adaptive' && log2[0].headerVersion === '2023-06-01' && log2[0].browserAccess === 'true' && log2[0].cache?.type === 'ephemeral' && log2[0].temperature === undefined,
    JSON.stringify(log2[0]),
  );
  const thinkUI = await c.eval(panel, `document.querySelectorAll('details.thinking').length`);
  check('thinking shown in UI', thinkUI >= 1);

  // ---- background work: the agent keeps working in its own tab (in an "Omni" tab group) while the user uses another tab
  const { targetId: userTarget } = await c.send('Target.createTarget', { url: 'http://127.0.0.1:18999/page?user' });
  await sleep(1200);
  const userPage = await attach(c, userTarget);
  const userTabId = await c.eval(panel, `chrome.tabs.query({url:'http://127.0.0.1:18999/page?user'}).then(t=>t[0].id)`);
  const focusUser = () => c.eval(panel, `chrome.tabs.update(${userTabId}, {active:true}).then(()=>1)`);
  const userActive = () => c.eval(panel, `chrome.tabs.get(${userTabId}).then(t=>t.active)`);
  const groupOf = (id) => c.eval(panel, `chrome.tabs.get(${id}).then(t=>t.groupId===-1?null:chrome.tabGroups.get(t.groupId).then(g=>({id:g.id,title:g.title,color:g.color})))`);
  await focusUser();
  const begun = await c.eval(panel, `chrome.runtime.sendMessage({type:'run-begin', run:'bg1', tabId:${tabId}})`);
  let g = await groupOf(tabId);
  check('run puts its tab in an orange "Omni" group', begun?.tabId === tabId && g?.title === 'Omni · working' && g?.color === 'orange', JSON.stringify(g));
  const bgTool = (name, input = {}) => c.eval(panel, `chrome.runtime.sendMessage({type:'tool', name:${JSON.stringify(name)}, input:${JSON.stringify(input)}, ctx:{run:'bg1'}})`);
  r = await bgTool('find', { query: 'Artır' });
  const bgRef = (r.content[0].text.match(/button "Artır" \[ref=(e\d+)\]/) || [])[1];
  check('tools target the working tab, not the tab the user is on', !!bgRef && (await userActive()), r.content[0].text.split('\n')[0]);
  const before = +(await c.eval(page, 'c.textContent'));
  r = await bgTool('click', { ref: bgRef });
  const afterClick = +(await c.eval(page, 'c.textContent'));
  r = await bgTool('find', { query: 'Ad' });
  const adRef = (r.content[0].text.match(/textbox "Ad" \[ref=(e\d+)\]/) || [])[1];
  await c.eval(page, `ad.value=''; 1`);
  r = await bgTool('type', { ref: adRef, text: 'Arka' });
  const typed = await c.eval(page, 'ad.value');
  const userUntouched = await c.eval(userPage, `JSON.stringify([ad.value, c.textContent])`);
  check('click + type land in the background tab; user tab untouched and still in front', afterClick === before + 1 && typed === 'Arka' && userUntouched === '["","0"]' && (await userActive()), `${before}->${afterClick} typed=${typed} user=${userUntouched}`);
  r = await bgTool('screenshot');
  const bgImg = r.content.find((x) => x.type === 'image');
  check('screenshot of the background tab without switching tabs', !!bgImg && bgImg.data.length > 1000 && (await userActive()), r.content.find((x) => x.type === 'text')?.text);
  if (bgImg) fs.writeFileSync(path.join(os.tmpdir(), 'omni-bg-shot.jpg'), Buffer.from(bgImg.data, 'base64'));
  r = await bgTool('tabs_create', { url: 'http://127.0.0.1:18999/page?new' });
  const newTabId = +((r.content[0].text.match(/Opened tab (\d+)/) || [])[1] || 0);
  const gNew = newTabId ? await groupOf(newTabId) : null;
  const newActive = newTabId ? await c.eval(panel, `chrome.tabs.get(${newTabId}).then(t=>t.active)`) : null;
  check('tabs_create opens in the background inside the same group', newTabId && newActive === false && gNew?.id === g?.id && (await userActive()), r.content[0].text);
  r = await bgTool('get_page_text');
  check('new tab becomes the working tab', /page\?new/.test(r.content[0].text), r.content[0].text.split('\n')[1]);
  r = await bgTool('tabs_list');
  check('tabs_list marks working tab (>) and user tab (*)', new RegExp(`^> ${newTabId} `, 'm').test(r.content[0].text) && new RegExp(`^\\* ${userTabId} `, 'm').test(r.content[0].text), r.content[0].text.replace(/\n/g, ' | ').slice(0, 300));
  r = await bgTool('tabs_switch', { tabId });
  check('tabs_switch changes working tab without changing the user view', /in the background/.test(r.content[0].text) && (await userActive()), r.content[0].text);
  await c.eval(panel, `chrome.runtime.sendMessage({type:'run-state', run:'bg1', state:'approval'})`);
  const gAppr = await groupOf(tabId);
  await c.eval(panel, `chrome.runtime.sendMessage({type:'run-end', run:'bg1'})`);
  const gDone = await groupOf(tabId);
  check('group shows "needs you" while waiting for approval, "✓" when done', gAppr?.title === 'Omni · needs you' && gAppr?.color === 'yellow' && gDone?.title === 'Omni ✓' && gDone?.color === 'green', `${JSON.stringify(gAppr)} ${JSON.stringify(gDone)}`);
  await c.eval(panel, `chrome.tabs.remove(${newTabId}).then(()=>1)`);

  // Full agent loop from the panel: the user switches to another tab right after sending; the agent keeps
  // working in the tab it started in.
  await c.eval(panel, `chrome.storage.local.get('settings').then(({settings})=>{settings.activeProfileId='p1'; settings.permissionMode='auto'; return chrome.storage.local.set({settings})})`);
  await c.send('Page.reload', {}, panel);
  await sleep(1500);
  await waitFor(() => c.eval(panel, `document.getElementById('modelName').textContent === 'mock-gpt'`));
  await c.eval(panel, `document.getElementById('newChatBtn').click(); 1`);
  await c.eval(panel, `chrome.tabs.update(${tabId}, {url:'http://127.0.0.1:18999/page', active:true}).then(()=>1)`);
  await sleep(1200);
  await c.eval(panel, `document.getElementById('input').value='Formu doldur'; document.getElementById('sendBtn').click(); 1`);
  await sleep(150);
  await focusUser();
  const chipWorking = await waitFor(() => c.eval(panel, `document.getElementById('tabChip').classList.contains('working') && document.getElementById('tabTitle').textContent`), 5000, 100);
  const done3 = await waitFor(() => c.eval(panel, `document.body.innerText.includes('form dolduruldu') && !document.getElementById('sendBtn').classList.contains('stop')`), 40000);
  const st3 = await c.eval(page, `JSON.stringify({ad: ad.value, sayac: c.textContent, sehir: sehir.value, ok: ok.checked})`);
  const user3 = await c.eval(userPage, `JSON.stringify({ad: ad.value, sayac: c.textContent})`);
  const ui3 = await c.eval(panel, `({tools: document.querySelectorAll('.tool').length, ok: document.querySelectorAll('.tool.ok').length})`);
  check(
    'agent finishes the task in its own tab while the user is on another tab',
    !!done3 && st3 === '{"ad":"Ada","sayac":"1","sehir":"ank","ok":true}' && user3 === '{"ad":"","sayac":"0"}' && (await userActive()) && ui3.tools === ui3.ok,
    `${st3} user=${user3} ui=${JSON.stringify(ui3)}`,
  );
  check('panel tab chip shows the working tab during the run', chipWorking === 'Omni Test Page', String(chipWorking));
  const g3 = await groupOf(tabId);
  check('group marked done after the run', g3?.title === 'Omni ✓', JSON.stringify(g3));
  await c.eval(panel, `chrome.tabs.update(${tabId}, {active:true}).then(()=>1)`);

  // ---- MCP bridge: real MCP stdio client -> server.js -> extension -> page
  const token = require('child_process').execFileSync('node', [MCP, 'token']).toString().trim();
  await c.eval(panel, `chrome.storage.local.get('settings').then(({settings})=>{settings.mcp={enabled:true,url:'ws://127.0.0.1:17399/extension',token:${JSON.stringify(token)},label:'E2E Chrome'}; return chrome.storage.local.set({settings})}).then(()=>chrome.runtime.sendMessage({type:'settings-changed'}))`);
  const mcp = spawn('node', [MCP], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OMNI_PORT: '17399' } });
  let mcpErr = '';
  mcp.stderr.on('data', (d) => (mcpErr += d));
  let out = '';
  const waiters = new Map();
  mcp.stdout.on('data', (d) => {
    out += d;
    let i;
    while ((i = out.indexOf('\n')) !== -1) {
      const line = out.slice(0, i);
      out = out.slice(i + 1);
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  });
  let rpcId = 0;
  const rpc = (method, params) =>
    new Promise((res) => {
      const id = ++rpcId;
      waiters.set(id, res);
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
  check('MCP initialize', init.result?.serverInfo?.name === 'omni-browser-agent');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await rpc('tools/list', {});
  check('MCP tools/list', list.result?.tools?.length === 20, `${list.result?.tools?.length} tools`);
  const connected = await waitFor(async () => {
    const r = await rpc('tools/call', { name: 'browsers_list', arguments: {} });
    return /E2E Chrome/.test(r.result.content[0].text) && r;
  }, 20000, 700);
  check('extension connected to MCP broker', !!connected, connected ? connected.result.content[0].text : mcpErr);
  const fr = await rpc('tools/call', { name: 'find', arguments: { query: 'Artır', tabId } });
  check('MCP tools/call find', /button "Artır"/.test(fr.result?.content?.[0]?.text || ''), fr.result?.content?.[0]?.text);
  const gMcp = await groupOf(tabId);
  check('MCP client work is shown in an Omni tab group too', /^Omni/.test(gMcp?.title || ''), JSON.stringify(gMcp));
  const sr = await rpc('tools/call', { name: 'screenshot', arguments: { tabId } });
  check('MCP screenshot returns image content', sr.result?.content?.some((x) => x.type === 'image' && x.mimeType === 'image/jpeg'));
  // HTTP API
  const hr = await fetch('http://127.0.0.1:17399/call', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'get_page_text', input: { tabId } }) });
  const hj = await hr.json();
  const sayacNow = await c.eval(page, 'c.textContent');
  check('HTTP /call works', (hj.content?.[0]?.text || '').includes(`Sayaç: ${sayacNow}`), hj.content?.[0]?.text?.slice(0, 60));
  const bad = await fetch('http://127.0.0.1:17399/call', { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' });
  check('HTTP rejects bad token', bad.status === 401);
  const web = await fetch('http://127.0.0.1:17399/health', { headers: { origin: 'https://evil.example' } });
  check('HTTP rejects web origins', web.status === 403);
  // second MCP process relays through the first
  const mcp2 = spawn('node', [MCP], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OMNI_PORT: '17399' } });
  let out2 = '';
  const relayOk = await new Promise((res) => {
    mcp2.stdout.on('data', (d) => {
      out2 += d;
      if (out2.includes('"id":2')) res(/button \\"Artır\\"|button "Artır"/.test(out2));
    });
    mcp2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    setTimeout(() => mcp2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'find', arguments: { query: 'Artır', tabId } } }) + '\n'), 1500);
    setTimeout(() => res(false), 15000);
  });
  check('second MCP client relays via broker', relayOk);
  const badge = await c.eval(panel, `chrome.runtime.sendMessage({type:'bridge-status'}).then(s=>s.state+' '+s.activity.length)`);
  check('panel sees bridge status + activity', /^on [1-9]/.test(badge), badge);

  // Language: English by default in this (en-US) Chrome, Turkish when chosen, then back.
  const langOf = () => c.eval(panel, `[document.querySelector('[data-i18n="set.title"]').textContent, document.getElementById('input').placeholder.slice(0, 12), document.documentElement.lang].join('|')`);
  const setLangUi = (v) => c.eval(panel, `(async()=>{const s=document.getElementById('setLanguage'); s.value='${v}'; s.dispatchEvent(new Event('change')); await new Promise(r=>setTimeout(r,300)); return 1})()`);
  const autoUi = await langOf(); // follows this Chrome's UI language
  await setLangUi('en');
  const enUi = await langOf();
  await setLangUi('tr');
  const trUi = await langOf();
  await setLangUi('auto');
  const backUi = await langOf();
  check('UI language switch (en / tr / auto)', enUi === 'Settings|Give Omni a |en' && trUi === "Ayarlar|Omni'ye bir |tr" && backUi === autoUi, `${autoUi} / ${enUi} / ${trUi} / ${backUi}`);

  mcp.kill();
  mcp2.kill();
  // screenshot of the panel UI for review
  await c.send('Target.activateTarget', { targetId: panelTarget });
  await c.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 1, mobile: false }, panel);
  await c.eval(panel, `document.getElementById('chat').scrollTop = 0; 1`);
  const shot = await c.send('Page.captureScreenshot', { format: 'png' }, panel);
  fs.writeFileSync(path.join(os.tmpdir(), 'omni-panel.png'), Buffer.from(shot.data, 'base64'));
  await c.eval(panel, `document.getElementById('chat').scrollTop = 99999; 1`);
  const shot2 = await c.send('Page.captureScreenshot', { format: 'png' }, panel);
  fs.writeFileSync(path.join(os.tmpdir(), 'omni-panel2.png'), Buffer.from(shot2.data, 'base64'));
  await c.eval(panel, `document.getElementById('settingsBtn').click(); 1`);
  await sleep(400);
  const shot3 = await c.send('Page.captureScreenshot', { format: 'png' }, panel);
  fs.writeFileSync(path.join(os.tmpdir(), 'omni-settings.png'), Buffer.from(shot3.data, 'base64'));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  c.proc.kill();
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
