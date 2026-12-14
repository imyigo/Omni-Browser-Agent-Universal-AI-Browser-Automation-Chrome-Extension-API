// Screen-watch checks: user scrolling between agent steps is reported, and coordinate actions taken
// from an outdated screenshot are refused (with a fresh screenshot) instead of hitting the wrong element.
// Run: node tests/screen-watch.js   (CHROME=/path/to/chrome to pick the browser)
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.join(__dirname, '..', 'extension');
const CHROME = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p)) || 'google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 260) : ''}`);
};

(async () => {
  let mock = null;
  if (!(await fetch('http://127.0.0.1:18999/long').then((r) => r.ok).catch(() => false))) {
    mock = spawn('node', [path.join(__dirname, 'mockserver.js')], { stdio: 'ignore' });
    await sleep(1200);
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
    // A wheel scroll from "the user" (dispatched outside any agent tool call).
    const userScroll = async (dy) => {
    await sleep(400); // a human does not scroll within a few ms of the agent's step
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 400, y: 400, deltaX: 0, deltaY: dy }, page);
      await sleep(600);
    };

    let r = await tool('screenshot');
    check('screenshot works', r.content?.some((c) => c.type === 'image'), txt(r));
    r = await tool('read_page', { filter: 'interactive' });
    check('quiet step has no screen-watch note', !/\[SCREEN WATCH\]/.test(txt(r)));

    await userScroll(600);
    const sy = await evalIn(page, 'scrollY');
    check('user wheel scrolled the page', sy > 100, `scrollY=${sy}`);

    // Coordinate from the old screenshot (Button 0 area) must not be clicked.
    r = await tool('click', { coordinate: [150, 60] });
    const t1 = txt(r);
    check('stale coordinate click is refused', r.isError && /\[STALE COORDINATES\]/.test(t1), t1);
    check('refusal attaches a fresh screenshot', r.content?.some((c) => c.type === 'image'));
    check('screen watch reports the user scroll and previous step', /\[SCREEN WATCH\].*user scrolled down/.test(t1) && /previous step was/.test(t1), t1);
    const title1 = await evalIn(page, 'document.title');
    check('nothing was clicked by the stale coordinate', title1 === 'Long Page', title1);

    // Now coordinates come from the fresh screenshot and must work.
    r = await tool('click', { coordinate: [150, 60] });
    const title2 = await evalIn(page, 'document.title');
    check('click after fresh screenshot works', !r.isError && /^clicked \d+$/.test(title2), `${txt(r)} | ${title2}`);
    check('click reports what changed', /\[PAGE CHANGE\].*title is now "clicked/.test(txt(r)), txt(r));
    check('click result carries an automatic screenshot', r.content?.some((c) => c.type === 'image'));
    await tool('click', { coordinate: [900, 60] }); // empty area (may move focus to <body>)
    r = await tool('click', { coordinate: [900, 60] });
    check('click on empty area is flagged as no visible change', /\[NO VISIBLE CHANGE\]/.test(txt(r)), txt(r));

    // Agent's own scroll also invalidates coordinates, without blaming the user.
    r = await tool('scroll', { direction: 'down', amount: 3 });
    check('scroll result warns that old coordinates are invalid', /no longer valid/.test(txt(r)), txt(r));
    check('scroll result carries an automatic screenshot', r.content?.some((c) => c.type === 'image'));
    // Use the pre-scroll coordinates from a manual screenshot taken before scrolling again.
    await tool('screenshot');
    await tool('scroll', { direction: 'down', amount: 2 });
    await evalIn(panel, `chrome.storage.local.get('settings').then(({settings})=>chrome.storage.local.set({settings:{...(settings||{}),autoScreenshot:false}}))`);
    await sleep(4200); // settings are cached for 4s
    r = await tool('scroll', { direction: 'down', amount: 2 });
    check('auto screenshot can be turned off', !r.content?.some((c) => c.type === 'image'), txt(r));
    r = await tool('click', { coordinate: [150, 60] });
    check('click after own scroll is refused as stale', r.isError && /\[STALE COORDINATES\]/.test(txt(r)) && !/the user scrolled/.test(txt(r)), txt(r));

    // update_user shows in the panel dock as a live message.
    r = await tool('update_user', { message: 'Sepeti kontrol ediyorum' });
    check('update_user returns ok', !r.isError, txt(r));
  } catch (e) {
    check('no fatal error', false, e.stack);
  } finally {
    proc.kill();
    mock?.kill();
    console.log(`\n${passed}/${passed + failed} passed`);
    process.exit(failed ? 1 : 0);
  }
})();
