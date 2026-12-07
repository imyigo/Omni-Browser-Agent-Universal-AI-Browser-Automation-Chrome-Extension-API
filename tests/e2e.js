// End-to-end test: isolated headless Chrome + Omni extension + mock LLMs + MCP server.
const { spawn } = require('child_process');
const http = require('http');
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
  let mockProc = null;
  let chromeProc = null;
  const mcpProcs = [];
  const cleanup = () => {
    for (const p of mcpProcs) {
      try { p.kill(); } catch {}
    }
    try { chromeProc?.kill(); } catch {}
    if (mockProc && !mockProc.killed) {
      try { mockProc.kill(); } catch {}
      mockProc = null;
    }
  };
  process.on('exit', cleanup);
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  process.on('SIGTERM', () => { cleanup(); process.exit(143); });

  const mockUp = await fetch('http://127.0.0.1:18999/log/reset').then((r) => r.ok).catch(() => false);
  if (!mockUp) {
    mockProc = spawn('node', [path.join(__dirname, 'mockserver.js')], { stdio: ['ignore', 'pipe', 'pipe'] });
    const ready = await waitFor(async () => {
      const r1 = await fetch('http://127.0.0.1:18999/log/reset').catch(() => null);
      const r2 = await fetch('http://127.0.0.1:18998/iframe-xorigin').catch(() => null);
      return r1?.ok && r2?.ok;
    }, 10000, 100);
    if (!ready) throw new Error('mockserver.js failed to become ready on 18999/18998');
  }
  try {
  const c = new Chrome();
  c.launch();
  chromeProc = c.proc;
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
  const ui = await c.eval(panel, `({tools: document.querySelectorAll('.tool').length, groups: document.querySelectorAll('.tool-group').length, ok: document.querySelectorAll('.tool.ok').length, err: document.querySelectorAll('.tool.err').length, table: !!document.querySelector('.md table'), errText: [...document.querySelectorAll('.tool.err .tool-body')].map(e=>e.innerText).join(' || ')})`);
  check('UI shows collapsible tool groups + tool cards all ok + markdown table', ui.tools === 7 && ui.ok === 7 && ui.groups >= 1 && ui.table, JSON.stringify(ui));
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
  check('run puts its tab in an orange "Omni" group', begun?.tabId === tabId && /^Omni · (working|çalışıyor)$/.test(g?.title || '') && g?.color === 'orange', JSON.stringify(g));
  const hudPresent = await waitFor(() => c.eval(page, `!!document.querySelector('omni-agent-overlay')`), 3000, 100);
  check('Claude-style HUD overlay automatically appears on working tab', !!hudPresent);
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
  check('group shows "needs you" while waiting for approval, "✓" when done', /^Omni · (needs you|onay bekliyor)$/.test(gAppr?.title || '') && gAppr?.color === 'yellow' && gDone?.title === 'Omni ✓' && gDone?.color === 'green', `${JSON.stringify(gAppr)} ${JSON.stringify(gDone)}`);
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
  check('group marked done after the run (task-specific title)', g3?.title === 'Formu doldur ✓' && g3?.color === 'green', JSON.stringify(g3));

  // ---- Task-specific tab groups & no duplicate tab for existing task/URL
  const tRun1 = await c.eval(panel, `chrome.runtime.sendMessage({type:'run-begin', run:'taskA1', task:'Fiyat Araştırma', url:'http://127.0.0.1:18999/page?taskA'})`);
  const gTaskA = await groupOf(tRun1.tabId);
  check('task-specific tab group created with task name', !!tRun1?.tabId && gTaskA?.title === 'Fiyat Araştırma · …', JSON.stringify({ tRun1, gTaskA }));
  const tRun2 = await c.eval(panel, `chrome.runtime.sendMessage({type:'run-begin', run:'taskA2', task:'Fiyat Araştırma'})`);
  check('same task reuses existing tab without opening a duplicate', tRun2?.tabId === tRun1?.tabId && tRun2?.groupId === tRun1?.groupId, JSON.stringify({ tRun1, tRun2 }));
  const dupUrl = await c.eval(panel, `chrome.runtime.sendMessage({type:'tool', name:'tabs_create', input:{url:'http://127.0.0.1:18999/page?taskA', task:'Fiyat Araştırma'}, ctx:{run:'taskA2'}})`);
  check('tabs_create reuses existing tab for same task/URL', /Reused existing tab/.test(dupUrl.content[0].text), dupUrl.content[0].text);
  await c.eval(panel, `chrome.runtime.sendMessage({type:'run-end', run:'taskA1'})`);
  await c.eval(panel, `chrome.runtime.sendMessage({type:'run-end', run:'taskA2'})`);
  const gTaskADone = await groupOf(tRun1.tabId);
  check('task-specific group marked done with task name', gTaskADone?.title === 'Fiyat Araştırma ✓' && gTaskADone?.color === 'green', JSON.stringify(gTaskADone));

  // ---- UX edge case 1: User closes the task's tab, then runs the same task again -> automatically reopens lastUrl!
  await c.eval(panel, `chrome.tabs.remove(${tRun1.tabId}).then(()=>1)`);
  await sleep(300);
  const tRunReopen = await c.eval(panel, `chrome.runtime.sendMessage({type:'run-begin', run:'taskA3', task:'Fiyat Araştırma'})`);
  const reopenedTab = tRunReopen?.tabId ? await c.eval(panel, `chrome.tabs.get(${tRunReopen.tabId}).then(t=>({id:t.id,url:t.url}))`) : null;
  const gReopen = tRunReopen?.tabId ? await groupOf(tRunReopen.tabId) : null;
  check(
    'repeated task automatically reopens closed tab with its last URL & task group',
    !!tRunReopen?.reopened && reopenedTab?.url === 'http://127.0.0.1:18999/page?taskA' && gReopen?.title === 'Fiyat Araştırma · …',
    JSON.stringify({ tRunReopen, reopenedTab, gReopen }),
  );

  // ---- UX edge case 2: User closes the working tab MID-RUN -> tool seamlessly reopens it and succeeds!
  await c.eval(panel, `chrome.tabs.remove(${tRunReopen.tabId}).then(()=>1)`);
  await sleep(300);
  const midRecover = await c.eval(panel, `chrome.runtime.sendMessage({type:'tool', name:'get_page_text', input:{}, ctx:{run:'taskA3'}})`);
  const midInfo = await c.eval(panel, `chrome.runtime.sendMessage({type:'run-info', run:'taskA3'})`);
  check(
    'mid-run closed tab automatically recovers and completes tool call',
    !midRecover.isError && /page\?taskA/.test(midRecover.content[0].text) && !!midInfo?.tabId && midInfo.tabId !== tRunReopen.tabId,
    midRecover.content[0].text.split('\n').slice(0, 2).join(' | '),
  );

  // ---- UX edge case 3: Multi-tab / concurrent multi-mode (2 tasks running in parallel in separate tabs & groups)
  const tRunB = await c.eval(panel, `chrome.runtime.sendMessage({type:'run-begin', run:'taskB1', task:'Haber Takibi', url:'http://127.0.0.1:18999/page?taskB'})`);
  const gTaskB = await groupOf(tRunB.tabId);
  const activeList = await c.eval(panel, `chrome.runtime.sendMessage({type:'runs-list'})`);
  await sleep(300);
  const pillsCount = await c.eval(panel, `document.querySelectorAll('#activeRunsBar .run-pill').length`);
  check(
    'concurrent multi-tab/multi-mode runs in separate task groups and shows live pills in panel',
    tRunB?.tabId !== midInfo?.tabId && tRunB?.groupId !== midInfo?.groupId && gTaskB?.title === 'Haber Takibi · …' && activeList.length >= 2 && pillsCount >= 2,
    JSON.stringify({ a: midInfo, b: tRunB, gTaskB, activeCount: activeList.length, pillsCount }),
  );
  await c.eval(panel, `chrome.runtime.sendMessage({type:'run-end', run:'taskB1'})`);
  // ---- UX edge case 4: Pause & Resume (user takeover) + persistent task storage in local storage
  await c.eval(panel, `chrome.runtime.sendMessage({type:'run-pause', run:'taskA3'})`);
  const gPaused = midInfo?.tabId ? await groupOf(midInfo.tabId) : null;
  let resumedBeforeCall = false;
  const pausedCall = c.eval(panel, `chrome.runtime.sendMessage({type:'tool', name:'get_page_text', input:{}, ctx:{run:'taskA3'}})`).then((res) => ({ res, resumedBeforeCall }));
  await sleep(300);
  resumedBeforeCall = true;
  await c.eval(panel, `chrome.runtime.sendMessage({type:'run-resume', run:'taskA3'})`);
  const pauseRes = await pausedCall;
  const persisted = await c.eval(panel, `chrome.storage.local.get('omniTasks').then(x=>x.omniTasks?.['fiyat araştırma']?.lastUrl||'')`);
  check(
    'pause/resume holds tool execution until resumed and persists task memory locally',
    gPaused?.color === 'blue' && /⏸/.test(gPaused?.title || '') && pauseRes.resumedBeforeCall && !pauseRes.res.isError && /page\?taskA/.test(persisted),
    JSON.stringify({ gPaused, resumedBeforeCall: pauseRes.resumedBeforeCall, persisted }),
  );
  await c.eval(panel, `chrome.runtime.sendMessage({type:'run-end', run:'taskA3'})`);
  if (midInfo?.tabId) await c.eval(panel, `chrome.tabs.remove(${midInfo.tabId}).catch(()=>1)`);
  if (tRunB?.tabId) await c.eval(panel, `chrome.tabs.remove(${tRunB.tabId}).catch(()=>1)`);

  // ---- Full Chrome browser tools (tab_manage, tab_groups, windows, bookmarks, history, downloads, sessions, read_network)
  r = await tool('tab_manage', { action: 'mute' });
  check('tab_manage mute works', !r.isError && /Muted/.test(r.content[0].text), r.content[0].text);
  await tool('tab_manage', { action: 'unmute' });
  r = await tool('tab_groups', { action: 'list' });
  check('tab_groups list works', !r.isError && /Formu doldur/.test(r.content[0].text), r.content[0].text.slice(0, 120));
  r = await tool('windows', { action: 'list' });
  check('windows list works', !r.isError && /Window \d+/.test(r.content[0].text), r.content[0].text.slice(0, 120));
  r = await tool('bookmarks', { action: 'create', title: 'Omni E2E Bookmark', url: 'http://127.0.0.1:18999/page' });
  const bmId = (r.content[0].text.match(/\[(\d+)\]/) || [])[1];
  const bmSearch = await tool('bookmarks', { action: 'search', query: 'Omni E2E' });
  if (bmId) await tool('bookmarks', { action: 'remove', id: bmId });
  check('bookmarks create/search/remove works', !r.isError && /Omni E2E Bookmark/.test(bmSearch.content[0].text), bmSearch.content[0].text);
  r = await tool('history', { action: 'search', query: '18999' });
  check('history search works', !r.isError && /18999/.test(r.content[0].text), r.content[0].text.slice(0, 120));
  r = await tool('downloads', { action: 'list' });
  check('downloads list works', !r.isError, r.content[0].text.slice(0, 80));
  r = await tool('sessions', { action: 'recent' });
  check('sessions recent works', !r.isError, r.content[0].text.slice(0, 80));
  r = await tool('read_network', {});
  check('read_network works', !r.isError, r.content[0].text.slice(0, 80));

  // ---- Obstacle handling: blocking popup/modal detection + auto-dismiss
  await c.eval(
    page,
    `(() => {
      const m = document.createElement('div');
      m.id = 'test-cookie-modal';
      m.setAttribute('role', 'dialog');
      m.setAttribute('aria-modal', 'true');
      m.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.6);display:grid;place-items:center;';
      m.innerHTML = '<div style="background:#fff;padding:24px;border-radius:12px;"><p>Çerezleri kabul ediyor musun?</p><button id="close-pop" onclick="document.getElementById(\\'test-cookie-modal\\').remove()">Kapat</button></div>';
      document.body.appendChild(m);
      return 1;
    })()`,
  );
  const popRead = await tool('read_page', { filter: 'interactive' });
  check('read_page detects blocking popup/modal at the very top', /ACTIVE POPUP \/ MODAL DETECTED/.test(popRead.content[0].text) && /button "Kapat"/.test(popRead.content[0].text), popRead.content[0].text.split('\n').slice(4, 8).join(' | '));
  const popDismiss = await tool('dismiss_popups', {});
  const popGone = await c.eval(page, `!document.getElementById('test-cookie-modal')`);
  check('dismiss_popups automatically closes blocking popup/modal', !popDismiss.isError && /Dismissed 1 popup/.test(popDismiss.content[0].text) && !!popGone, popDismiss.content[0].text);

  await c.eval(panel, `chrome.tabs.update(${tabId}, {active:true}).then(()=>1)`);

  // ---- Repeated post-reload background screenshot stability check (regression guard for 68/69 flakiness)
  let bgReloadShotsOk = true;
  for (let round = 0; round < 2; round++) {
    await c.eval(panel, `chrome.tabs.update(${tabId}, {url:'http://127.0.0.1:18999/page?bgshot=${round}', active:true}).then(()=>1)`);
    await sleep(300);
    await focusUser();
    const srBg = await tool('screenshot', {});
    const imBg = srBg.content?.find((x) => x.type === 'image');
    if (!imBg || imBg.data.length < 1000 || !(await userActive())) bgReloadShotsOk = false;
  }
  check('background-tab screenshot succeeds immediately after reload without switching user tab (2x)', bgReloadShotsOk);
  await c.eval(panel, `chrome.tabs.update(${tabId}, {active:true}).then(()=>1)`);

  // ---- R1 Obstacles: nested & cross-origin iframes (ports 18999 + 18998)
  await tool('navigate', { url: 'http://127.0.0.1:18999/iframes' });
  const ifrTree = (await tool('read_page', { filter: 'interactive' })).content[0].text;
  const nestedBtnRef = (ifrTree.match(/button "Nested Click"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const nestedInRef = (ifrTree.match(/textbox "Nested Note"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const xBtnRef = (ifrTree.match(/button "Cross Origin Btn"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const xInRef = (ifrTree.match(/textbox "XOrigin Input"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  check(
    'read_page traverses nested same-origin and cross-origin iframes',
    !!nestedBtnRef && !!nestedInRef && !!xBtnRef && !!xInRef,
    JSON.stringify({ nestedBtnRef, nestedInRef, xBtnRef, xInRef }),
  );
  const ifrFind = await tool('find', { query: 'Cross Origin Btn' });
  const ifrText = await tool('get_page_text', {});
  check(
    'find & get_page_text extract from cross-origin and nested iframes',
    /Cross Origin Btn/.test(ifrFind.content[0].text) && /Nested iframe body text/.test(ifrText.content[0].text) && /Cross-origin iframe text content/.test(ifrText.content[0].text),
  );
  await tool('click', { ref: nestedBtnRef });
  await tool('type', { ref: nestedInRef, text: 'InNested' });
  await tool('click', { ref: xBtnRef });
  await tool('type', { ref: xInRef, text: 'InXOrigin' });
  const ifrAfter = (await tool('read_page', {})).content[0].text;
  const sameOriginVerified = await c.eval(
    page,
    `(() => { const d = document.getElementById('sameFrame').contentDocument.getElementById('nestedFrame').contentDocument; return JSON.stringify({ c: d.getElementById('nestedCount').textContent, v: d.getElementById('nestedIn').value }); })()`,
  );
  check(
    'click & type work inside nested same-origin and cross-origin iframes',
    sameOriginVerified === '{"c":"1","v":"InNested"}' && /value="InXOrigin"/.test(ifrAfter) && /- text "1"/.test(ifrAfter),
    sameOriginVerified,
  );

  // ---- R1 Obstacles: open Shadow DOM + <slot> projection + hidden <input type="file"> upload_file
  await tool('navigate', { url: 'http://127.0.0.1:18999/shadow' });
  const shTree = (await tool('read_page', {})).content[0].text;
  const sBtnRef = (shTree.match(/button "Shadow Action"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const sInRef = (shTree.match(/textbox "Shadow Field"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const slotBtnRef = (shTree.match(/button "Projected Slot Button"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const hiddenFileRef = (shTree.match(/textbox[^\n]*accept=\.txt,\.json hidden[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const shadowFileRef = (shTree.match(/textbox[^\n]*accept=\.txt hidden[^\[]*\[ref=(e\d+)\]/) || [])[1];
  check(
    'read_page pierces open Shadow DOM, <slot> projection, and exposes hidden file inputs',
    !!sBtnRef && !!sInRef && !!slotBtnRef && !!hiddenFileRef && !!shadowFileRef,
    JSON.stringify({ sBtnRef, sInRef, slotBtnRef, hiddenFileRef, shadowFileRef }),
  );
  const shClick = await tool('click', { ref: sBtnRef });
  const slotClick = await tool('click', { ref: slotBtnRef });
  await tool('type', { ref: sInRef, text: 'ShadowVal' });
  const shState = await c.eval(
    page,
    `JSON.stringify({ sCount: document.getElementById('card').shadowRoot.getElementById('sCount').textContent, sIn: document.getElementById('card').shadowRoot.getElementById('sIn').value, slotCount: document.getElementById('slotCount').textContent })`,
  );
  check(
    'click & type inside open Shadow DOM and <slot> succeed without false obscuredBy warning',
    !shClick.isError && !/obscured|covered/i.test(shClick.content[0].text) && !slotClick.isError && shState === '{"sCount":"1","sIn":"ShadowVal","slotCount":"1"}',
    shState,
  );
  const tmpUpload = path.join(os.tmpdir(), 'omni-e2e-upload.txt');
  fs.writeFileSync(tmpUpload, 'omni-upload-payload');
  const up1 = await tool('upload_file', { ref: hiddenFileRef, files: [tmpUpload] });
  const up2 = await tool('upload_file', { ref: shadowFileRef, files: [tmpUpload] });
  const upOut = await c.eval(page, `JSON.stringify([hiddenFileOut.textContent, shadowFileOut.textContent])`);
  try { fs.unlinkSync(tmpUpload); } catch {}
  check(
    'upload_file attaches local file to hidden and Shadow DOM file inputs',
    !up1.isError && !up2.isError && upOut === '["omni-e2e-upload.txt","omni-e2e-upload.txt"]',
    upOut,
  );

  // ---- R1 Obstacles: virtualized / infinite-scroll container inside overflow:hidden shell
  await tool('navigate', { url: 'http://127.0.0.1:18999/virtual' });
  const virtTree = (await tool('read_page', {})).content[0].text;
  const row0Ref = (virtTree.match(/button "Row 0"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const virtScroll = await tool('scroll', { ref: row0Ref, direction: 'down', amount: 6 });
  const row45 = await waitFor(async () => {
    const res = await tool('find', { query: 'Row 45' });
    return /button "Row 45"/.test(res.content[0].text) ? res : null;
  }, 2000, 100) || (await tool('find', { query: 'Row 45' }));
  const winY = await c.eval(page, `window.scrollY`);
  const vDiag = await c.eval(page, `JSON.stringify({ st: vList.scrollTop, sh: vList.scrollHeight, n: vList.children.length })`);
  check(
    'scroll targets inner overflow-y container in overflow:hidden shell and triggers lazy rows',
    /scrollable y=/.test(virtTree) && /changed=true/.test(virtScroll.content[0].text) && winY === 0 && /button "Row 45"/.test(row45.content[0].text),
    `${virtScroll.content[0].text} | hasHint=${/scrollable y=/.test(virtTree)} winY=${winY} vDiag=${vDiag} row45=${row45.content[0].text.slice(0, 60)}`,
  );

  // ---- R1 Obstacles: SPA history.pushState + delayed async DOM render
  await tool('navigate', { url: 'http://127.0.0.1:18999/spa' });
  const spaGoRef = ((await tool('find', { query: 'Go Details' })).content[0].text.match(/\[ref=(e\d+)\]/) || [])[1];
  const spaClick = await tool('click', { ref: spaGoRef });
  const spaConfirmFind = await tool('find', { query: 'Confirm Detail' });
  const spaConfirmRef = (spaConfirmFind.content[0].text.match(/\[ref=(e\d+)\]/) || [])[1];
  if (spaConfirmRef) await tool('click', { ref: spaConfirmRef });
  const spaStatus = await c.eval(page, `document.getElementById('spaStatus')?.textContent || ''`);
  check(
    'SPA pushState reports route change and waits for delayed async DOM render',
    /Route changed:.*\/spa -> .*\/spa\/details\?id=42/.test(spaClick.content[0].text) && !!spaConfirmRef && spaStatus === 'confirmed',
    `${spaClick.content[0].text} | find=${spaConfirmFind.content[0].text.slice(0, 60)} status=${spaStatus}`,
  );

  // ---- R1 Obstacles: non-semantic fixed backdrop + Shadow DOM cookie banner + cross-origin CMP iframe
  await tool('navigate', { url: 'http://127.0.0.1:18999/obstacles' });
  const obsTree = (await tool('read_page', { filter: 'interactive' })).content[0].text;
  const obsDismiss = await tool('dismiss_popups', { prefer: 'close' });
  const underRef = ((await tool('find', { query: 'Underlying Action' })).content[0].text.match(/\[ref=(e\d+)\]/) || [])[1];
  if (underRef) await tool('click', { ref: underRef });
  const obsCheck = await c.eval(page, `JSON.stringify({ ns: !!document.getElementById('nsBack'), cw: !!document.getElementById('cWall'), out: underOut.textContent })`);
  check(
    'non-semantic fixed backdrop + Shadow DOM cookie wall detected and dismissed cleanly',
    /ACTIVE POPUP \/ MODAL DETECTED/.test(obsTree) && !obsDismiss.isError && obsCheck === '{"ns":false,"cw":false,"out":"clicked"}',
    `${obsDismiss.content[0].text} | ${obsCheck}`,
  );
  await tool('navigate', { url: 'http://127.0.0.1:18999/obstacles-cmp' });
  const cmpDismiss = await tool('dismiss_popups', { prefer: 'accept' });
  const cmpCheck = await c.eval(page, `!document.getElementById('cmpFrame')`);
  check(
    'dismiss_popups closes cross-origin CMP iframe overlay',
    !cmpDismiss.isError && /Accept All/.test(cmpDismiss.content[0].text) && !!cmpCheck,
    cmpDismiss.content[0].text,
  );

  // ---- R1 Obstacles: native JS dialogs (alert, confirm, prompt) without hanging
  await tool('navigate', { url: 'http://127.0.0.1:18999/dialogs' });
  const dlgTree = (await tool('read_page', { filter: 'interactive' })).content[0].text;
  const alertBtn = (dlgTree.match(/button "Trigger Alert"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const confirmBtn = (dlgTree.match(/button "Trigger Confirm"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const promptBtn = (dlgTree.match(/button "Trigger Prompt"[^\[]*\[ref=(e\d+)\]/) || [])[1];
  const alertClick = await tool('click', { ref: alertBtn });
  const dlgStatus = await tool('dialog', { action: 'status' });
  const shotDuringDlg = await tool('screenshot', {});
  const dlgAcc1 = await tool('dialog', { action: 'accept' });
  await tool('click', { ref: confirmBtn });
  await tool('dialog', { action: 'dismiss' });
  await tool('click', { ref: promptBtn });
  await tool('dialog', { action: 'accept', promptText: 'OmniUser' });
  const dlgOut = await c.eval(page, `JSON.stringify({ c: confirmOut.textContent, p: promptOut.textContent })`);
  check(
    'native alert/confirm/prompt handled without hanging; screenshot fails fast while dialog open',
    /\[DIALOG OPENED: alert "Hello alert"/.test(alertClick.content[0].text) &&
      /Open alert dialog: "Hello alert"/.test(dlgStatus.content[0].text) &&
      shotDuringDlg.isError && /dialog is open/i.test(shotDuringDlg.content[0].text) &&
      !dlgAcc1.isError &&
      dlgOut === '{"c":"false","p":"OmniUser"}',
    `${alertClick.content[0].text} | ${dlgOut}`,
  );

  // ---- R1 Obstacles: login / 2FA / CAPTCHA handoff detection + no false positives
  const loginRead = (await tool('navigate', { url: 'http://127.0.0.1:18999/login-gate' })).content[0].text;
  const twoFaRead = (await tool('navigate', { url: 'http://127.0.0.1:18999/2fa-gate' })).content[0].text;
  const capRead = (await tool('navigate', { url: 'http://127.0.0.1:18999/captcha-gate' })).content[0].text;
  const normRead = (await tool('navigate', { url: 'http://127.0.0.1:18999/normal-header-signin' })).content[0].text;
  check(
    'login, 2FA, and CAPTCHA walls trigger HUMAN HANDOFF DETECTED without false positives on header sign-in',
    /HUMAN HANDOFF DETECTED \(login\)/.test(loginRead) &&
      /HUMAN HANDOFF DETECTED \(2fa\)/.test(twoFaRead) &&
      /HUMAN HANDOFF DETECTED \(captcha\)/.test(capRead) &&
      !/HUMAN HANDOFF DETECTED/.test(normRead),
    JSON.stringify({
      login: /HUMAN HANDOFF DETECTED \(login\)/.test(loginRead),
      twoFa: /HUMAN HANDOFF DETECTED \(2fa\)/.test(twoFaRead),
      captcha: /HUMAN HANDOFF DETECTED \(captcha\)/.test(capRead),
      normalClean: !/HUMAN HANDOFF DETECTED/.test(normRead),
    }),
  );

  // ---- R2/R3 Sidepanel API run: non-blocking guidanceQueue from sidepanel + in-page notch
  await fetch('http://127.0.0.1:18999/log/reset');
  await c.eval(panel, `chrome.storage.local.get('settings').then(({settings})=>{settings.activeProfileId='p1'; settings.permissionMode='auto'; return chrome.storage.local.set({settings})})`);
  await c.send('Page.reload', {}, panel);
  await sleep(1200);
  await waitFor(() => c.eval(panel, `document.getElementById('modelName').textContent === 'mock-gpt'`));
  await c.eval(panel, `document.getElementById('newChatBtn').click(); 1`);
  await c.eval(panel, `chrome.tabs.update(${tabId}, {url:'http://127.0.0.1:18999/feedback', active:true}).then(()=>1)`);
  await sleep(800);
  await c.eval(panel, `document.getElementById('input').value='Yönlendirme testi'; document.getElementById('sendBtn').click(); 1`);
  const apiStarted = await waitFor(() => c.eval(panel, `document.getElementById('sendBtn').classList.contains('stop')`), 5000, 50);
  await waitFor(
    () =>
      c.eval(
        panel,
        `chrome.scripting.executeScript({target:{tabId:${tabId}},world:'ISOLATED',func:()=>!!window.__omniOverlay?.fbIn}).then(r=>r[0]?.result)`,
      ),
    5000,
    50,
  );
  // Submit non-blocking guidance from sidepanel (#input + Enter) AND from in-page notch (fbIn + fbSend)
  const guideUiCheck = await c.eval(
    panel,
    `(() => {
      const inp = document.getElementById('input');
      inp.value = 'Panel yönlendirmesi';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const btnVisible = !document.getElementById('guideBtn').classList.contains('hidden');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return { btnVisible, stillRunning: document.getElementById('sendBtn').classList.contains('stop') };
    })()`,
  );
  const notchApiCheck = await c.eval(
    panel,
    `chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      world: 'ISOLATED',
      func: () => {
        const o = window.__omniOverlay;
        if (!o?.fbIn) return { ok: false };
        o.fbIn.value = 'Notch yönlendirmesi';
        o.fbIn.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
        o.fbSend.click();
        return { ok: true };
      }
    }).then(r => r[0]?.result)`,
  );
  const hostKeysAfterNotch = await c.eval(page, `document.getElementById('hostKeyLog')?.textContent || ''`);
  const guidanceDone = await waitFor(() => c.eval(panel, `document.body.innerText.includes('GUIDANCE_OK') && !document.getElementById('sendBtn').classList.contains('stop')`), 20000);
  check(
    'sidepanel API run accepts non-blocking guidance from sidepanel and in-page notch without stopping',
    !!apiStarted && guideUiCheck.btnVisible && guideUiCheck.stillRunning && notchApiCheck?.ok && hostKeysAfterNotch === '' && !!guidanceDone,
    JSON.stringify({ guideUiCheck, notchApiCheck, hostKeysAfterNotch, guidanceDone: !!guidanceDone }),
  );
  await tool('navigate', { url: 'http://127.0.0.1:18999/page' });

  // ---- MCP bridge: real MCP stdio client -> server.js -> extension -> page
  const token = require('child_process').execFileSync('node', [MCP, 'token']).toString().trim();
  await c.eval(panel, `chrome.storage.local.get('settings').then(({settings})=>{settings.mcp={enabled:true,url:'ws://127.0.0.1:17399/extension',token:${JSON.stringify(token)},label:'E2E Chrome'}; return chrome.storage.local.set({settings})}).then(()=>chrome.runtime.sendMessage({type:'settings-changed'}))`);
  const mcp = spawn('node', [MCP], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OMNI_PORT: '17399' } });
  mcpProcs.push(mcp);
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
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity', version: '1' } });
  check('MCP initialize', init.result?.serverInfo?.name === 'omni-browser-agent');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await rpc('tools/list', {});
  check('MCP tools/list', list.result?.tools?.length === 35, `${list.result?.tools?.length} tools`);
  const connected = await waitFor(async () => {
    const r = await rpc('tools/call', { name: 'browsers_list', arguments: {} });
    return /E2E Chrome/.test(r.result.content[0].text) && r;
  }, 20000, 700);
  check('extension connected to MCP broker', !!connected, connected ? connected.result.content[0].text : mcpErr);
  const fr = await rpc('tools/call', { name: 'find', arguments: { query: 'Artır', tabId } });
  check('MCP tools/call find', /button "Artır"/.test(fr.result?.content?.[0]?.text || ''), fr.result?.content?.[0]?.text);
  await sleep(250);
  const extDockText = await c.eval(panel, `document.getElementById('extAgentDock')?.innerText || ''`);
  check('Antigravity MCP calls sync live to Chrome side panel dock', /Antigravity/.test(extDockText), extDockText.replace(/\n/g, ' | ').slice(0, 140));
  const gMcp = await groupOf(tabId);
  check('MCP client work is shown in a tab group too', !!gMcp?.title, JSON.stringify(gMcp));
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
  mcpProcs.push(mcp2);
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

  // ---- R2/R3 MCP Bi-directional Feedback, Pause/Resume, Handoff Done, Stop, and No-VDS check
  await rpc('tools/call', { name: 'navigate', arguments: { url: 'http://127.0.0.1:18999/feedback', tabId } });
  await rpc('tools/call', { name: 'read_page', arguments: { filter: 'interactive', tabId } });
  await waitFor(() => c.eval(panel, `!!document.getElementById('extFeedbackInput')`), 5000, 100);
  await waitFor(
    () =>
      c.eval(
        panel,
        `chrome.scripting.executeScript({target:{tabId:${tabId}},world:'ISOLATED',func:()=>!!window.__omniOverlay?.fbIn}).then(r=>r[0]?.result)`,
      ),
    5000,
    100,
  );
  // Submit from sidepanel dock + in-page notch (verifying stopPropagation on notch input)
  await c.eval(panel, `document.getElementById('extFeedbackInput').value='Sidepanel MCP feedback'; document.getElementById('extFeedbackSend').click(); 1`);
  await c.eval(
    panel,
    `chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      world: 'ISOLATED',
      func: () => {
        const o = window.__omniOverlay;
        o.fbIn.value = 'Notch MCP feedback';
        o.fbIn.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true }));
        o.fbSend.click();
        return 1;
      }
    })`,
  );
  const fbNoticeVisible = await waitFor(
    () =>
      c.eval(
        panel,
        `chrome.scripting.executeScript({
          target: { tabId: ${tabId} },
          world: 'ISOLATED',
          func: () => {
            const n = window.__omniOverlay?.fbNotice;
            return !!n && n.classList.contains('on') && getComputedStyle(n).display !== 'none' && !!n.textContent.trim();
          }
        }).then(r => r[0]?.result)`,
      ),
    2000,
    50,
  );
  await sleep(150);
  const hostKeysMcp = await c.eval(page, `document.getElementById('hostKeyLog')?.textContent || ''`);
  const nextMcpRes = await rpc('tools/call', { name: 'get_page_text', arguments: { tabId } });
  const fbDeliveredNotice = await waitFor(
    () =>
      c.eval(
        panel,
        `chrome.scripting.executeScript({
          target: { tabId: ${tabId} },
          world: 'ISOLATED',
          func: () => {
            const n = window.__omniOverlay?.fbNotice;
            return !!n && n.classList.contains('on') && getComputedStyle(n).display !== 'none' && !!n.textContent.trim();
          }
        }).then(r => r[0]?.result)`,
      ),
    2000,
    50,
  );
  const nextMcpAllText = (nextMcpRes.result?.content || []).map((x) => x.text).join('\n');
  const idxPanelFb = nextMcpAllText.indexOf('Sidepanel MCP feedback');
  const idxNotchFb = nextMcpAllText.indexOf('Notch MCP feedback');
  check(
    'sidepanel + in-page notch feedback delivered FIFO to MCP agent without stopping execution',
    hostKeysMcp === '' && /\[USER FEEDBACK QUEUE — 2 message\(s\)/.test(nextMcpAllText) && idxPanelFb !== -1 && idxNotchFb > idxPanelFb,
    `hostKeys="${hostKeysMcp}"`,
  );
  check('in-page notch .fb-notice.on becomes visible on feedback submit and delivery', !!fbNoticeVisible && !!fbDeliveredNotice, JSON.stringify({ fbNoticeVisible: !!fbNoticeVisible, fbDeliveredNotice: !!fbDeliveredNotice }));

  // Explicit Pause & Resume from in-page notch / panel
  await c.eval(
    panel,
    `chrome.scripting.executeScript({target:{tabId:${tabId}},world:'ISOLATED',func:()=>{window.__omniOverlay.pauseBtn.click(); return 1;}})`,
  );
  await sleep(250);
  const pausedStatus = await rpc('tools/call', { name: 'agent_status', arguments: {} });
  const pausedStTxt = (pausedStatus.result?.content || []).map((x) => x.text).join('\n');
  let resumedAfterHold = false;
  const heldToolPromise = rpc('tools/call', { name: 'get_page_text', arguments: { tabId } }).then((res) => ({ res, resumedAfterHold }));
  await sleep(400);
  resumedAfterHold = true;
  await c.eval(
    panel,
    `chrome.scripting.executeScript({target:{tabId:${tabId}},world:'ISOLATED',func:()=>{window.__omniOverlay.pauseBtn.click(); return 1;}})`,
  );
  const heldOut = await heldToolPromise;
  check(
    'explicit Pause holds MCP tool execution and reports paused status until Resume',
    /State:\s*paused/i.test(pausedStTxt) && heldOut.resumedAfterHold && !heldOut.res.result?.isError,
    pausedStTxt.split('\n').slice(0, 3).join(' | '),
  );

  // Handoff detection + handoff_done resume flow
  await rpc('tools/call', { name: 'navigate', arguments: { url: 'http://127.0.0.1:18999/captcha-gate', tabId } });
  await rpc('tools/call', { name: 'read_page', arguments: { tabId } });
  const handoffBtnReady = await waitFor(() => c.eval(panel, `!!document.getElementById('extHandoffDoneBtn')`), 5000, 100);
  const handoffStatus = await rpc('tools/call', { name: 'agent_status', arguments: {} });
  const handoffStTxt = (handoffStatus.result?.content || []).map((x) => x.text).join('\n');
  await c.eval(panel, `document.getElementById('extHandoffDoneBtn').click(); 1`);
  await sleep(200);
  const postHandoffStatus = await rpc('tools/call', { name: 'agent_status', arguments: {} });
  const postHandoffTxt = (postHandoffStatus.result?.content || []).map((x) => x.text).join('\n');
  check(
    'handoff state surfaces in dock/agent_status and handoff_done resumes cleanly with feedback',
    !!handoffBtnReady && /State:\s*handoff/i.test(handoffStTxt) && /State:\s*running/i.test(postHandoffTxt) && /Completed manual handoff/i.test(postHandoffTxt),
    handoffStTxt.split('\n').slice(0, 4).join(' | '),
  );

  // Explicit Stop aborts/latches MCP client without silent restart, then tabs_create clears for new task
  await c.eval(panel, `document.getElementById('extStopBtn').click(); 1`);
  await sleep(200);
  const stoppedRes = await rpc('tools/call', { name: 'get_page_text', arguments: { tabId } });
  const newTaskAfterStop = await rpc('tools/call', { name: 'tabs_create', arguments: { url: 'http://127.0.0.1:18999/page' } });
  const reopenedTabId = +((newTaskAfterStop.result?.content?.[0]?.text?.match(/tab (\d+)/) || [])[1] || 0);
  if (reopenedTabId && reopenedTabId !== tabId) await c.eval(panel, `chrome.tabs.remove(${reopenedTabId}).catch(()=>1)`);
  check(
    'explicit Stop returns [STOPPED BY USER] without silent restart; tabs_create recovers cleanly',
    stoppedRes.result?.isError === true && /\[STOPPED BY USER\]/.test(stoppedRes.result?.content?.[0]?.text || '') && !newTaskAfterStop.result?.isError,
    stoppedRes.result?.content?.[0]?.text,
  );

  // Verify NO VDS live video streaming APIs exist anywhere in the extension
  const extFiles = [
    path.join(EXT, 'manifest.json'),
    path.join(EXT, 'background.js'),
    path.join(EXT, 'sidepanel.js'),
    ...fs.readdirSync(path.join(EXT, 'lib')).map((f) => path.join(EXT, 'lib', f)),
  ];
  const vdsHits = extFiles.filter((fp) => /\b(tabCapture|desktopCapture|MediaRecorder|startScreencast|RTCPeerConnection|vds)\b/i.test(fs.readFileSync(fp, 'utf8')));
  check('no VDS live video streaming APIs exist in extension', vdsHits.length === 0, vdsHits.join(', '));

  // Regression: setup.html/setup.js profile creation & ensurePanelGroup does NOT group setup.html into Omni
  const setupTabCheck = await c.eval(
    panel,
    `chrome.tabs.query({ url: 'chrome-extension://' + chrome.runtime.id + '/setup.html' }).then(ts => ts[0] ? { id: ts[0].id, groupId: ts[0].groupId } : null)`,
  );
  const setupProfileCheck = await c.eval(
    panel,
    `(async () => {
      const { newLocalProfile, newProfile } = await import('./lib/storage.js');
      const lp = newLocalProfile({ id: 'claude-code', name: 'Claude Code', models: ['sonnet', 'default'] });
      const ap = newProfile('ollama');
      ap.model = 'llama3.3';
      return { lpOk: lp.kind === 'local' && lp.agent === 'claude-code' && lp.model === 'sonnet', apOk: ap.preset === 'ollama' && ap.model === 'llama3.3' };
    })()`,
  );
  check(
    'setup.html is excluded from Omni tab group and setup profile builders preserve model',
    !!setupTabCheck && setupTabCheck.groupId === -1 && setupProfileCheck.lpOk && setupProfileCheck.apOk,
    JSON.stringify({ setupTabCheck, setupProfileCheck }),
  );

  // Regression: geminiSchema preserves sibling properties & single-variant oneOf required, and hud.waitingForYou resolves in en & tr
  let gemDecls = null;
  const gemSrv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      try {
        gemDecls = JSON.parse(b)?.tools?.[0]?.functionDeclarations || null;
      } catch {}
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n');
    });
  });
  await new Promise((r) => gemSrv.listen(0, '127.0.0.1', r));
  const gemPort = gemSrv.address().port;
  await c.eval(
    panel,
    `(async () => {
      const { streamChat } = await import('./lib/providers.js');
      const { TOOL_DEFS } = await import('./lib/tool-defs.js');
      const formTool = TOOL_DEFS.find(t => t.name === 'form_input');
      const tools = [
        { name: 'sibling_props', description: 't1', input_schema: { type: 'object', properties: { a: { type: 'string' } }, oneOf: [{ required: ['a'] }] } },
        { name: 'single_oneof', description: 't2', input_schema: { oneOf: [{ type: 'object', properties: { x: { type: 'string' } }, required: ['x'] }] } },
        { name: 'form_input_check', description: 't3', input_schema: formTool.input_schema }
      ];
      await streamChat({
        profile: { kind: 'gemini', baseUrl: 'http://127.0.0.1:${gemPort}', apiKey: 'x', model: 'gemini-2.5-flash', thinking: 'off' },
        system: 'sys',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools,
        emit: () => {},
      });
    })()`,
  );
  gemSrv.close();
  const gem1 = gemDecls?.find((x) => x.name === 'sibling_props')?.parameters;
  const gem2 = gemDecls?.find((x) => x.name === 'single_oneof')?.parameters;
  const gem3 = gemDecls?.find((x) => x.name === 'form_input_check')?.parameters?.properties?.value;
  const i18nHud = await c.eval(
    panel,
    `(async () => {
      const { t, setLang, getLang } = await import('./lib/i18n.js');
      const prev = getLang();
      setLang('en'); const en = t('hud.waitingForYou');
      setLang('tr'); const tr = t('hud.waitingForYou');
      setLang(prev);
      return { en, tr };
    })()`,
  );
  check(
    'geminiSchema preserves sibling properties + single-variant oneOf required, and hud.waitingForYou resolves in en & tr',
    !!gem1?.properties?.a && !!gem2?.properties?.x && Array.isArray(gem2?.required) && gem2.required.includes('x') && gem3?.type === 'string' && !gem3?.anyOf && i18nHud.en === 'Waiting for you' && i18nHud.tr === 'Seni bekliyor',
    JSON.stringify({ gem1, gem2, gem3, i18nHud }),
  );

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
  cleanup();
  process.exit(failed ? 1 : 0);
  } finally {
    cleanup();
  }
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
