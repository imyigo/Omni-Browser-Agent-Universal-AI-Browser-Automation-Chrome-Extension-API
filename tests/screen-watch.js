// Screen-watch suite: what the agent learns about the screen between and after its steps.
//  A. user scrolling between steps is reported; coordinates from an outdated screenshot are refused;
//     the click re-aims when the page moves while the pointer travels.
//  B. effects of actions: delayed text, form values, dialogs, new tabs, no-ops, canvases, reverted inputs,
//     labeled screenshots (refs), smart wait, focus guard, stale-ref hints.
//  C. over MCP (like Antigravity): live update_user + plan in the side panel, agent_status plan,
//     and a user message holding back the next action.
// Run: node tests/screen-watch.js   (CHROME=/path/to/chrome to pick the browser)
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.join(__dirname, '..', 'extension');
const MCP = path.join(__dirname, '..', 'mcp', 'server.js');
const PORT = 17398;
const TOKEN = 'screen-watch-test-token';
const CHROME = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p)) || 'google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).replace(/\s+/g, ' ').slice(0, 300) : ''}`);
};
async function waitFor(fn, timeout = 15000, step = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(step);
  }
  return null;
}

(async () => {
  let mock = null;
  let mcp = null;
  if (!(await fetch('http://127.0.0.1:18999/effects').then((r) => r.ok).catch(() => false))) {
    mock = spawn('node', [path.join(__dirname, 'mockserver.js')], { stdio: 'ignore' });
    await waitFor(() => fetch('http://127.0.0.1:18999/effects').then((r) => r.ok), 8000, 100);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-watch-'));
  const flags = ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${dir}`, '--no-first-run', '--window-size=1280,900'];
  if (process.platform === 'linux' && process.getuid?.() === 0) flags.push('--no-sandbox');
  const proc = spawn(CHROME, [...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  proc.stderr.on('data', () => {});
  let id = 0;
  const cbs = new Map();
  let buf = Buffer.alloc(0);
  proc.stdio[4].on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    let i;
    while ((i = buf.indexOf(0)) !== -1) {
      const msg = JSON.parse(buf.slice(0, i).toString());
      buf = buf.slice(i + 1);
      const cb = msg.id && cbs.get(msg.id);
      if (cb) {
        cbs.delete(msg.id);
        msg.error ? cb.rej(new Error(JSON.stringify(msg.error))) : cb.res(msg.result);
      }
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      cbs.set(++id, { res, rej });
      proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  const evalIn = async (s, expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, s);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const attachTo = async (targetId) => (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  try {
    await sleep(1200);
    const { id: extId } = await send('Extensions.loadUnpacked', { path: EXT });
    await sleep(800);
    const { targetId: pageT } = await send('Target.createTarget', { url: 'http://127.0.0.1:18999/long' });
    await sleep(1200);
    const { targetId: panelT } = await send('Target.createTarget', { url: `chrome-extension://${extId}/sidepanel.html`, background: true });
    await sleep(1200);
    const panel = await attachTo(panelT);
    const page = await attachTo(pageT);
    await send('Target.activateTarget', { targetId: pageT });
    const tabId = await evalIn(panel, `chrome.tabs.query({url:'http://127.0.0.1:18999/long'}).then(t=>t[0].id)`);
    const tool = (name, input = {}) => evalIn(panel, `chrome.runtime.sendMessage({type:'tool', name:${JSON.stringify(name)}, input:${JSON.stringify({ ...input, tabId })}})`);
    const txt = (r) => (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const hasImg = (r) => !!r?.content?.some((c) => c.type === 'image');
    const setSetting = async (key, value) => {
      await evalIn(panel, `chrome.storage.local.get('settings').then(({settings})=>chrome.storage.local.set({settings:{...(settings||{}),${key}:${JSON.stringify(value)}}}))`);
      await sleep(4200); // settings are cached for 4s
    };
    // Input from "the user": dispatched outside any agent tool call.
    const userScroll = async (dy) => {
      await sleep(400); // a human does not scroll within a few ms of the agent's step
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 400, y: 400, deltaX: 0, deltaY: dy }, page);
      await sleep(600);
    };
    const userClick = async (x, y) => {
      await sleep(400);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, page);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, page);
      await sleep(400);
    };
    const refFor = (r, re) => (txt(r).split('\n').find((l) => re.test(l)) || '').match(/^(e\d+)\s/)?.[1];

    // ---------------------------------------------------------------- A. scrolling
    let r = await tool('screenshot');
    check('screenshot works', hasImg(r), txt(r).split('\n')[0]);
    check('screenshot lists labeled refs', /Clickable elements are outlined/.test(txt(r)) && /^e\d+ button "Button 0"/m.test(txt(r)), txt(r).split('\n').slice(1, 4).join(' | '));
    r = await tool('read_page', { filter: 'interactive' });
    check('quiet step has no screen-watch note', !/\[SCREEN WATCH\]/.test(txt(r)));

    await userScroll(600);
    const sy = await evalIn(page, 'scrollY');
    check('user wheel scrolled the page', sy > 100, `scrollY=${sy}`);
    r = await tool('click', { coordinate: [150, 60] });
    const t1 = txt(r);
    check('stale coordinate click is refused', r.isError && /\[STALE COORDINATES\]/.test(t1), t1);
    check('refusal attaches a fresh labeled screenshot', hasImg(r) && /Clickable elements are outlined/.test(t1));
    check('screen watch reports the user scroll and previous step', /\[SCREEN WATCH\].*user scrolled down/.test(t1) && /previous step was/.test(t1), t1);
    check('nothing was clicked by the stale coordinate', (await evalIn(page, 'document.title')) === 'Long Page');
    r = await tool('click', { coordinate: [150, 60] });
    const title2 = await evalIn(page, 'document.title');
    check('click after fresh screenshot works', !r.isError && /^clicked \d+$/.test(title2), `${txt(r).split('\n')[0]} | ${title2}`);
    check('click reports what changed', /\[PAGE CHANGE\].*title is now "clicked/.test(txt(r)), txt(r));
    check('click result carries an automatic screenshot', hasImg(r));
    r = await tool('scroll', { direction: 'down', amount: 3 });
    check('scroll result warns that old coordinates are invalid', /no longer valid/.test(txt(r)) && hasImg(r), txt(r).split('\n')[0]);
    await tool('screenshot');
    await tool('scroll', { direction: 'down', amount: 2 });
    await setSetting('autoScreenshot', false);
    r = await tool('scroll', { direction: 'down', amount: 2 });
    check('auto screenshot can be turned off', !hasImg(r), txt(r).split('\n')[0]);
    r = await tool('click', { coordinate: [150, 60] });
    check('click after own scroll is refused as stale', r.isError && /\[STALE COORDINATES\]/.test(txt(r)) && !/the user scrolled/.test(txt(r)), txt(r));
    await setSetting('autoScreenshot', true);

    // The user scrolls while the pointer is on its way to a ref target: the click must still hit it.
    r = await tool('find', { query: 'Button 30' });
    const ref30 = (txt(r).match(/button "Button 30" \[ref=(e\d+)\]/) || [])[1];
    const pending = tool('click', { ref: ref30 });
    await sleep(320);
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 600, y: 300, deltaX: 0, deltaY: -700 }, page);
    r = await pending;
    const title30 = await evalIn(page, 'document.title');
    check('click re-aims when the user scrolls during pointer travel', title30 === 'clicked 30', `${title30} | ${txt(r).split('\n')[0]}`);

    // ---------------------------------------------------------------- B. effects
    r = await tool('navigate', { url: 'http://127.0.0.1:18999/effects' });
    check('navigate attaches a labeled screenshot', hasImg(r) && /button "Sepete ekle"/.test(txt(r)), txt(r).split('\n')[0]);
    const refs = {
      slow: refFor(r, /button "Sepete ekle"/),
      noop: refFor(r, /button "Hiçbir şey"/),
      cb: refFor(r, /checkbox "Kabul"|label "Kabul"/),
      dlg: refFor(r, /button "Pencere aç"/),
      nt: refFor(r, /link "Yeni sekme"/),
      later: refFor(r, /button "Rapor oluştur"/),
      rebtn: refFor(r, /button "Yeniden çiz"/),
      rev: refFor(r, /"Geri alan alan"/),
      f1: refFor(r, /textbox "Ad"/),
    };
    check('legend gives refs for every control', Object.values(refs).every(Boolean), JSON.stringify(refs));

    r = await tool('click', { ref: refs.slow });
    check('delayed effect is waited for and reported as new text', /\[PAGE CHANGE\].*new text: "Sepete eklendi: 3 ürün"/.test(txt(r)), txt(r));
    r = await tool('click', { ref: refs.cb });
    check('checkbox click reports a form value change', /\[PAGE CHANGE\].*form value\/checkbox\/selection changed/.test(txt(r)) && (await evalIn(page, 'cb.checked')), txt(r));
    r = await tool('click', { ref: refs.dlg });
    check('dialog opening is reported', /\[PAGE CHANGE\].*dialog\/popup appeared: "Onay penceresi"/.test(txt(r)), txt(r));
    await evalIn(page, `document.getElementById('modal').hidden = true`);
    r = await tool('click', { ref: refs.nt });
    const ntMatch = txt(r).match(/opened 1 new tab\(s\): #(\d+)/);
    check('new tab opened by the click is reported', !!ntMatch, txt(r));
    if (ntMatch) await evalIn(panel, `chrome.tabs.remove(${ntMatch[1]})`);
    await send('Target.activateTarget', { targetId: pageT });

    r = await tool('click', { ref: refs.noop });
    check('first click on a dead button: NO VISIBLE CHANGE (focus on the button is not an effect)', /\[NO VISIBLE CHANGE\]/.test(txt(r)) && !/\[PAGE CHANGE\]/.test(txt(r)), txt(r));
    r = await tool('click', { ref: refs.noop });
    check('second click on a no-op button: NO VISIBLE CHANGE', /\[NO VISIBLE CHANGE\]/.test(txt(r)), txt(r));
    check('identical screen is not sent again', !hasImg(r) && /looks exactly like your previous screenshot/.test(txt(r)), txt(r).slice(-160));

    const cvBox = await evalIn(page, `(()=>{const b=cv.getBoundingClientRect();return [Math.round(b.left+150),Math.round(b.top+60)]})()`);
    await tool('click', { coordinate: cvBox });
    r = await tool('click', { coordinate: cvBox });
    check('canvas drawing is not mistaken for a no-op (image diff)', !/\[NO VISIBLE CHANGE\]/.test(txt(r)) && hasImg(r), txt(r).split('\n').slice(0, 2).join(' | '));
    await setSetting('autoScreenshot', false);
    r = await tool('click', { coordinate: cvBox });
    check('canvas click is not called a no-op without screenshots either', !/\[NO VISIBLE CHANGE\]/.test(txt(r)), txt(r));
    await setSetting('autoScreenshot', true);

    r = await tool('form_input', { ref: refs.rev, value: 'abc' });
    check('reverted input value is flagged', /\[NO VISIBLE CHANGE\].*reverted/.test(txt(r)), txt(r));

    r = await tool('click', { ref: refs.later });
    r = await tool('wait', { until_text: 'Rapor hazır', seconds: 6 });
    check('wait until_text returns once the text appears', /Condition met after/.test(txt(r)), txt(r).split('\n')[0]);
    r = await tool('wait', { until_text: 'Bu metin yok', seconds: 1 });
    check('wait until_text times out clearly', /\[TIMEOUT\]/.test(txt(r)), txt(r).split('\n')[0]);

    await tool('click', { ref: refs.f1 });
    const f2 = await evalIn(page, `(()=>{const b=f2.getBoundingClientRect();return [Math.round(b.left+20),Math.round(b.top+12)]})()`);
    await userClick(f2[0], f2[1]);
    r = await tool('type', { text: 'Ada' });
    check('blind typing after the user moved the focus is held back', r.isError && /\[ACTION NOT PERFORMED\]/.test(txt(r)) && (await evalIn(page, 'f1.value + f2.value')) === '', txt(r));
    r = await tool('type', { ref: refs.f1, text: 'Ada' });
    check('typing with a ref then works', !r.isError && (await evalIn(page, 'f1.value')) === 'Ada', txt(r).split('\n')[0]);

    await evalIn(page, `document.getElementById('re').innerHTML = '<button id="rebtn2" onclick="document.title=\\'redrawn\\'">Yeniden çiz</button>'`);
    r = await tool('click', { ref: refs.rebtn });
    const newRef = (txt(r).match(/is now ref "(e\d+)"/) || [])[1];
    check('stale ref suggests the re-rendered element', r.isError && !!newRef, txt(r));
    if (newRef) {
      r = await tool('click', { ref: newRef });
      check('suggested ref works', (await evalIn(page, 'document.title')) === 'redrawn', txt(r).split('\n')[0]);
    }

    // ---------------------------------------------------------------- C. over MCP, like Antigravity
    await evalIn(
      panel,
      `chrome.storage.local.get('settings').then(({settings})=>chrome.storage.local.set({settings:{...(settings||{}),mcp:{enabled:true,url:'ws://127.0.0.1:${PORT}/extension',token:${JSON.stringify(TOKEN)},label:'Watch Chrome'}}})).then(()=>chrome.runtime.sendMessage({type:'settings-changed'}))`,
    );
    mcp = spawn('node', [MCP], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OMNI_PORT: String(PORT), OMNI_TOKEN: TOKEN } });
    mcp.stderr.on('data', () => {});
    const waiters = new Map();
    let out = '';
    mcp.stdout.on('data', (d) => {
      out += d;
      let i;
      while ((i = out.indexOf('\n')) !== -1) {
        const line = out.slice(0, i);
        out = out.slice(i + 1);
        try {
          const msg = JSON.parse(line);
          waiters.get(msg.id)?.(msg);
        } catch {}
      }
    });
    let rpcId = 0;
    const rpc = (method, params) =>
      new Promise((res) => {
        const rid = ++rpcId;
        waiters.set(rid, res);
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rid, method, params }) + '\n');
      });
    const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: { ...args, tabId } })).result;
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity', version: '1' } });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const connected = await waitFor(async () => /Watch Chrome/.test(txt(await call('browsers_list'))), 20000, 600);
    check('extension connects to the MCP bridge', !!connected);

    r = await call('update_user', {
      message: 'Fiyatları karşılaştırıyorum',
      plan: [{ step: 'Ürünü bul', status: 'done' }, { step: 'Fiyatları karşılaştır', status: 'doing' }, { step: 'En ucuzunu raporla', status: 'todo' }],
    });
    check('update_user over MCP succeeds', !r.isError, txt(r).split('\n')[0]);
    const dock = await waitFor(async () => {
      const d = await evalIn(panel, `document.getElementById('extAgentDock')?.innerText || ''`);
      return /Fiyatları karşılaştırıyorum/.test(d) && /En ucuzunu raporla/.test(d) && d;
    }, 8000);
    check('side panel shows the live message and the plan', !!dock, dock || (await evalIn(panel, `document.getElementById('extAgentDock')?.innerText || ''`)));
    const markedTitle = await evalIn(page, 'document.title');
    check('working tab is marked in the tab strip', /^🟠 /.test(markedTitle), markedTitle);
    await call('read_page', { filter: 'interactive' });
    r = await call('read_page', { filter: 'interactive' });
    check("Omni's own tab mark is not reported as a page change", !/\[SCREEN WATCH\]/.test(txt(r)), txt(r).slice(0, 200));
    r = await call('agent_status');
    check('agent_status returns the plan', /Plan \(from your last update_user\)/.test(txt(r)) && /▶ Fiyatları karşılaştır/.test(txt(r)), txt(r).split('\n').slice(0, 6).join(' | '));

    const run = await evalIn(panel, `chrome.runtime.sendMessage({type:'get-ext-state'}).then(s=>s.run)`);
    const fb = await evalIn(panel, `chrome.runtime.sendMessage({type:'send-feedback', text:'Dur, önce bana sor', source:'sidepanel', run:${JSON.stringify(run)}})`);
    check('side panel feedback reaches the bridge', fb?.ok !== false, JSON.stringify(fb));
    await sleep(400);
    const titleBefore = await evalIn(page, 'document.title');
    r = await call('click', { ref: newRef || refs.noop });
    check('pending user message holds back the next action', r.isError && /ACTION NOT PERFORMED — NEW MESSAGE FROM THE USER/.test(txt(r)) && /Dur, önce bana sor/.test(txt(r)), txt(r));
    check('held action did not run', (await evalIn(page, 'document.title')) === titleBefore);
    r = await call('click', { ref: refs.noop });
    check('after reading the message the next action runs', !r.isError && !/ACTION NOT PERFORMED/.test(txt(r)), txt(r).split('\n')[0]);
    const dock2 = await evalIn(panel, `document.getElementById('extAgentDock')?.innerText || ''`);
    check('side panel marks the held step', /bekletildi|held back/.test(dock2), dock2.slice(0, 200));
  } catch (e) {
    check('no fatal error', false, e.stack);
  } finally {
    proc.kill();
    mock?.kill();
    mcp?.kill();
    console.log(`\n${passed}/${passed + failed} passed`);
    process.exit(failed ? 1 : 0);
  }
})();
