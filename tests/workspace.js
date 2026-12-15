// Workspace suite: what the user sees while an MCP agent (like Antigravity) works in their Chrome.
//  A. the agent's mouse pointer: the page gets real mouse events along the path the user sees, it
//     changes shape like a real pointer, shows on every action, stays in screenshots and in place
//     across page loads;
//  B. one stable tab group per agent: quiet (idle) between tasks, the same tab and group on the next
//     call, no new groups; a restarted MCP process takes over its tabs; the user's rename and ungroup win;
//  C. several tabs at once: tabs_create in the same group, tabs_list marks, acting on a tab by id, the
//     side panel card with the working tab and the agent's other tabs, and right-click "Send to the agent";
//  D. CAPTCHA: the agent hands over instead of solving it; the group, the notch and the panel say so,
//     and wait_for_handoff resumes by itself once the check is gone.
// Run: node tests/workspace.js   (CHROME=/path/to/chrome to pick the browser)
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = path.join(__dirname, '..', 'extension');
const MCP = path.join(__dirname, '..', 'mcp', 'server.js');
const PORT = 17399;
const TOKEN = 'workspace-test-token';
const BASE = 'http://127.0.0.1:18999';
const LABEL = 'Workspace Chrome';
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
const txt = (r) => (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const refFor = (r, re) => (txt(r).split('\n').find((l) => re.test(l)) || '').match(/^(e\d+)\s/)?.[1];

// One MCP server process, like the one Antigravity starts (the first one is the broker).
function startMcp(clientName) {
  const proc = spawn('node', [MCP], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OMNI_PORT: String(PORT), OMNI_TOKEN: TOKEN } });
  proc.stderr.on('data', () => {});
  const waiters = new Map();
  let out = '';
  proc.stdout.on('data', (d) => {
    out += d;
    let i;
    while ((i = out.indexOf('\n')) !== -1) {
      const line = out.slice(0, i);
      out = out.slice(i + 1);
      try {
        const msg = JSON.parse(line);
        waiters.get(msg.id)?.(msg);
        waiters.delete(msg.id);
      } catch {}
    }
  });
  let rid = 0;
  const rpc = (method, params) =>
    new Promise((res) => {
      const id = ++rid;
      waiters.set(id, res);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
  const init = async () => {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: clientName, version: '1' } });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  };
  const exited = new Promise((res) => proc.on('exit', res));
  return { proc, rpc, call, init, exited };
}

(async () => {
  let mock = null;
  const mcps = [];
  if (!(await fetch(BASE + '/workspace').then((r) => r.ok).catch(() => false))) {
    mock = spawn('node', [path.join(__dirname, 'mockserver.js')], { stdio: 'ignore' });
    await waitFor(() => fetch(BASE + '/workspace').then((r) => r.ok), 8000, 100);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-workspace-'));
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
    const { targetId: pageT } = await send('Target.createTarget', { url: BASE + '/workspace' });
    await sleep(1200);
    const { targetId: panelT } = await send('Target.createTarget', { url: `chrome-extension://${extId}/sidepanel.html`, background: true });
    await sleep(1200);
    const panel = await attachTo(panelT);
    const page = await attachTo(pageT);
    await send('Target.activateTarget', { targetId: pageT });
    const T1 = await evalIn(panel, `chrome.tabs.query({url:'${BASE}/workspace'}).then(t=>t[0].id)`);

    const tabInfo = (tid) => evalIn(panel, `chrome.tabs.get(${tid}).then(t=>({id:t.id,groupId:t.groupId,active:t.active,title:t.title,url:t.url}))`);
    const groupInfo = (gid) => evalIn(panel, `chrome.tabGroups.get(${gid}).then(g=>({title:g.title,color:g.color}),()=>null)`);
    const groupCount = () => evalIn(panel, `chrome.tabGroups.query({}).then(g=>g.length)`);
    const runsList = () => evalIn(panel, `chrome.runtime.sendMessage({type:'runs-list'})`);
    const mcpRuns = async () => (await runsList()).filter((x) => x.mcp);
    const dockText = () => evalIn(panel, `document.getElementById('extAgentDock')?.innerText || ''`);
    const inTab = (tid, fnSrc) => evalIn(panel, `chrome.scripting.executeScript({target:{tabId:${tid}},world:'ISOLATED',func:${fnSrc}}).then(r=>r[0]?.result)`);
    const overlay = (tid) =>
      inTab(
        tid,
        `()=>{const o=window.__omniOverlay;if(!o||!o.host.isConnected)return null;return {v:o.v,on:o.cur.classList.contains('on'),x:Math.round(o.x),y:Math.round(o.y),shape:o.shape,tag:o.tag.textContent,hud:o.hud.className,title:o.title.textContent,shot:o.ui.classList.contains('shot'),acc:o.host.style.getPropertyValue('--acc'),hosts:document.querySelectorAll('omni-agent-overlay').length}}`,
      );
    const rectOf = (s, sel) => evalIn(s, `(()=>{const b=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {l:b.left,t:b.top,r:b.right,b:b.bottom}})()`);
    const inside = (p, b) => p && b && p.x >= b.l - 1 && p.x <= b.r + 1 && p.y >= b.t - 1 && p.y <= b.b + 1;

    await evalIn(
      panel,
      `chrome.storage.local.get('settings').then(({settings})=>chrome.storage.local.set({settings:{...(settings||{}),mcp:{enabled:true,url:'ws://127.0.0.1:${PORT}/extension',token:${JSON.stringify(TOKEN)},label:${JSON.stringify(LABEL)}}}})).then(()=>chrome.runtime.sendMessage({type:'settings-changed'}))`,
    );
    const mc = startMcp('antigravity');
    mcps.push(mc);
    await mc.init();
    const connected = await waitFor(async () => new RegExp(LABEL).test(txt(await mc.call('browsers_list'))), 25000, 600);
    check('extension connects to the MCP bridge', !!connected);

    // ---------------------------------------------------------------- A. the agent's pointer
    let r = await mc.call('screenshot');
    check('first call (no tab id) works on the tab the user has open', !r.isError && new RegExp(`Screenshot of tab ${T1}\\b`).test(txt(r)), txt(r).split('\n')[0]);
    const btnRef = refFor(r, /button "Bas"/);
    const lnkRef = refFor(r, /link "Bir bağlantı"/);
    const inRef = refFor(r, /"Ara"/);
    check('screenshot lists the fixture refs', !!(btnRef && lnkRef && inRef), `${btnRef} ${lnkRef} ${inRef}`);

    await evalIn(page, 'window.moves.length = 0');
    r = await mc.call('click', { ref: btnRef });
    check('click works', !r.isError && (await evalIn(page, 'document.title')) === 'pressed 1', txt(r).split('\n')[0]);
    let o = await overlay(T1);
    const btnBox = await rectOf(page, '#btn');
    check('pointer is drawn (new overlay) and shown on the button it clicked', o?.v === 4 && o.on && inside(o, btnBox), JSON.stringify({ o, btnBox }));
    const mv = await evalIn(page, `JSON.stringify({n: moves.length, distinct: new Set(moves.map(m=>m.join(','))).size, last: moves[moves.length-1]})`).then(JSON.parse);
    check('the page got real mouse moves along the way', mv.n >= 6 && mv.distinct >= 5, JSON.stringify(mv));
    check('the real mouse ended where the pointer is drawn', mv.last && Math.abs(mv.last[0] - o.x) <= 2 && Math.abs(mv.last[1] - o.y) <= 2, JSON.stringify({ last: mv.last, o: [o.x, o.y] }));
    check('one overlay only', o.hosts === 1, o.hosts);
    check('pointer label shows the agent name', /Antigravity/.test(o.tag) || /Bas/.test(o.tag), o.tag);

    r = await mc.call('hover', { ref: lnkRef });
    o = await overlay(T1);
    check('pointer turns into a hand over a link', !r.isError && o.shape === 'hand', JSON.stringify(o));
    r = await mc.call('hover', { ref: inRef });
    o = await overlay(T1);
    check('pointer turns into a text cursor over a text field', !r.isError && o.shape === 'text', JSON.stringify(o));

    r = await mc.call('get_page_text');
    o = await overlay(T1);
    check('reading the page also shows on the pointer', !r.isError && o.on && /page text|metnini/i.test(o.tag), o.tag);

    await sleep(6600);
    o = await overlay(T1);
    check('pointer stays visible while the agent works (no fade-out)', o.on, JSON.stringify(o));

    r = await mc.call('screenshot');
    o = await overlay(T1);
    check('screenshot tells the agent the pointer is its own', /white mouse pointer in the image is your own/.test(txt(r)), txt(r).split('\n')[0]);
    check('after the screenshot the notch and border are back, pointer never hidden', o.on && !o.shot && /\bon\b/.test(o.hud), JSON.stringify(o));

    const before = await overlay(T1);
    r = await mc.call('navigate', { url: BASE + '/workspace2' });
    check('navigate works', !r.isError && /Workspace 2/.test(txt(r)), txt(r).split('\n')[0]);
    o = await waitFor(async () => {
      const x = await overlay(T1);
      return x?.v === 4 && x.on && x;
    }, 6000);
    check('after the page loads the pointer is back in the same place', o && Math.abs(o.x - before.x) <= 2 && Math.abs(o.y - before.y) <= 2, JSON.stringify({ before, o }));
    check('notch shows the agent', o && /Antigravity/.test(o.title), o?.title);

    // ---------------------------------------------------------------- B. one stable tab group per agent
    let t1 = await tabInfo(T1);
    const G = t1.groupId;
    let g = G !== -1 ? await groupInfo(G) : null;
    check('working tab is in one group named after the agent', G !== -1 && /^Antigravity · (working|çalışıyor)$/.test(g?.title || ''), JSON.stringify(g));
    const groupColor = g?.color;
    check('the group has the agent colour', groupColor === 'orange', groupColor);
    check('only one group so far', (await groupCount()) === 1);
    let runs = await mcpRuns();
    const K1 = runs[0]?.run;
    check('one run for the agent', runs.length === 1 && runs[0].tabId === T1, JSON.stringify(runs.map((x) => [x.run, x.tabId, x.state])));

    let st = await evalIn(panel, `chrome.runtime.sendMessage({type:'debug-age-run', run:${JSON.stringify(K1)}, ms:130000})`);
    check('a quiet agent goes idle (not ended)', st === 'idle', st);
    g = await waitFor(async () => {
      const x = await groupInfo(G);
      return x?.title === 'Antigravity' && x;
    }, 4000);
    check('idle group keeps the agent name and colour, without "working"', g?.title === 'Antigravity' && g.color === groupColor, JSON.stringify(g));
    o = await waitFor(async () => {
      const x = await overlay(T1);
      return x && !x.on && !/\bon\b/.test(x.hud) && x;
    }, 4000);
    check('idle tab has no border, notch or pointer', !!o, JSON.stringify(await overlay(T1)));
    const dIdle = await dockText();
    check('side panel shows the idle agent and its tab', /Antigravity/.test(dIdle) && /Workspace 2/.test(dIdle), dIdle.slice(0, 160));

    r = await mc.call('read_page', { filter: 'interactive' });
    runs = await mcpRuns();
    t1 = await tabInfo(T1);
    g = await waitFor(async () => {
      const x = await groupInfo(G);
      return /working|çalışıyor/.test(x?.title || '') && x;
    }, 4000);
    check('next call after idle: same run, same tab, same group', !r.isError && runs.length === 1 && runs[0].run === K1 && runs[0].tabId === T1 && t1.groupId === G, JSON.stringify({ runs: runs.map((x) => [x.run, x.tabId, x.state]), group: t1.groupId }));
    check('group says working again, same colour', !!g && g.color === groupColor, JSON.stringify(g));
    check('still one group (no new group appeared)', (await groupCount()) === 1);

    // ---------------------------------------------------------------- C. several tabs
    r = await mc.call('tabs_create', { url: BASE + '/workspace3' });
    const T2 = await evalIn(panel, `chrome.tabs.query({url:'${BASE}/workspace3'}).then(t=>t[0]?.id)`);
    const t2 = T2 ? await tabInfo(T2) : null;
    check('tabs_create opens the tab in the agent group, in the background', !r.isError && t2 && t2.groupId === G && !t2.active, JSON.stringify({ t2, out: txt(r).slice(0, 160) }));
    runs = await mcpRuns();
    check('the new tab is the working tab; the old one is still the agent\'s', runs[0]?.tabId === T2 && runs[0].tabs.some((x) => x.id === T1), JSON.stringify(runs[0]?.tabs));
    r = await mc.call('tabs_list');
    check('tabs_list marks the working tab (>) and the other agent tab (+)', new RegExp(`^> ${T2}\\s`, 'm').test(txt(r)) && new RegExp(`^\\+ ${T1}\\s`, 'm').test(txt(r)), txt(r).split('\n').slice(0, 4).join(' | '));

    r = await mc.call('screenshot', { tabId: T1 });
    const btn2 = refFor(r, /button "Bas"/);
    r = await mc.call('click', { ref: btn2, tabId: T1 });
    check('acting on the other tab by id works', !r.isError && (await evalIn(page, 'document.title')) === 'pressed 2', txt(r).split('\n')[0]);
    runs = await mcpRuns();
    check('acting by id does not change the working tab', runs[0]?.tabId === T2, runs[0]?.tabId);

    const card = await waitFor(async () => {
      const c = await evalIn(panel, `(()=>{const c=document.getElementById('extWorkTab');return c?{text:c.innerText,chips:[...document.querySelectorAll('#extAgentDock .ext-tab-chip')].map(x=>x.innerText)}:null})()`);
      return c && /Workspace 3/.test(c.text) && c.chips.length === 1 && c;
    }, 6000);
    check('side panel card shows the working tab and the agent\'s other tab', !!card, JSON.stringify(card || (await evalIn(panel, `document.getElementById('extWorkTab')?.innerText || 'no card'`))));
    await evalIn(panel, `document.querySelector('#extAgentDock .ext-tab-chip').click()`);
    check('clicking the other tab chip switches to it', !!(await waitFor(async () => (await tabInfo(T1)).active, 3000)));
    await evalIn(panel, `document.getElementById('extWorkGo').click()`);
    check('"Go to tab" switches to the working tab', !!(await waitFor(async () => (await tabInfo(T2)).active, 3000)));

    // Right-click "Send to the agent" on selected text (tests cannot click the menu: the extension's test hook runs it).
    const sent = await evalIn(panel, `chrome.runtime.sendMessage({type:'debug-ctx-send', tabId:${T1}, text:'Bu fiyatı   kontrol et'})`);
    check('right-click: the selected text goes to the agent of that tab', sent?.ok === true, JSON.stringify(sent));
    await sleep(400);
    r = await mc.call('get_page_text', { tabId: T1 });
    check('the agent gets it as a message from the user, with the page title', /Bu fiyatı kontrol et/.test(txt(r)) && /Workspace 2/.test(txt(r)) && /USER FEEDBACK/i.test(txt(r)), txt(r).slice(0, 300));
    check('the side panel lists the sent message', /Bu fiyatı kontrol et/.test(await dockText()), (await dockText()).slice(0, 200));
    const dk = await dockText();
    check('after run updates the tab card still shows titles (never bare ids)', !/#undefined|#\d{3,}/.test(dk) && /Workspace 3/.test(dk) && /pressed 2|Workspace 2/.test(dk), dk.slice(0, 240));

    // ---------------------------------------------------------------- D. CAPTCHA: hand over, never solve
    r = await mc.call('navigate', { url: BASE + '/captcha-gate' });
    check('navigate to a CAPTCHA page reports a human handoff', /HUMAN HANDOFF/i.test(txt(r)) && /captcha/i.test(txt(r)), txt(r).slice(0, 240));
    runs = await mcpRuns();
    check('run waits for the user', runs[0]?.state === 'handoff', runs[0]?.state);
    g = await waitFor(async () => {
      const x = await groupInfo(G);
      return x?.color === 'yellow' && x;
    }, 4000);
    check('group turns yellow: "needs you"', !!g && /needs you|seni bekliyor/.test(g.title), JSON.stringify(g || (await groupInfo(G))));
    o = await waitFor(async () => {
      const x = await overlay(T2);
      return x && /handoff/.test(x.hud) && /captcha/i.test(x.title) && x;
    }, 4000);
    check('notch on the tab says it waits for the user (CAPTCHA)', !!o, JSON.stringify(await overlay(T2)));
    const dH = await waitFor(async () => {
      const d = await dockText();
      return /needs your help|seni bekliyor/i.test(d) && d;
    }, 4000);
    check('side panel says the agent needs the user', !!dH, (await dockText()).slice(0, 200));
    r = await mc.call('read_page', { filter: 'interactive' });
    runs = await mcpRuns();
    check('another call does not end the handoff by itself', runs[0]?.state === 'handoff', runs[0]?.state);

    const waitP = mc.call('wait_for_handoff', { reason: 'CAPTCHA', timeout_seconds: 45 });
    await sleep(2500);
    await inTab(T2, `()=>{document.querySelectorAll('.cf-turnstile, iframe').forEach(e=>e.remove());document.querySelector('h1').textContent='Verified';return 1}`);
    r = await Promise.race([waitP, sleep(30000).then(() => null)]);
    check('wait_for_handoff resumes by itself when the check is gone', !!r && /Handoff Status: (auto_resolved|completed|resolved)/.test(txt(r)), r ? txt(r).split('\n').slice(0, 3).join(' | ') : 'timed out');
    runs = await mcpRuns();
    g = await waitFor(async () => {
      const x = await groupInfo(G);
      return /working|çalışıyor/.test(x?.title || '') && x;
    }, 5000);
    check('after the handoff the agent is working again, group back to its colour', runs[0]?.state === 'running' && !!g && g.color === groupColor, JSON.stringify({ st: runs[0]?.state, g }));

    // ---------------------------------------------------------------- B2. the user's changes win; restarts
    await evalIn(panel, `chrome.tabGroups.update(${G}, {title:'Benim işim'})`);
    await sleep(600);
    await evalIn(panel, `chrome.runtime.sendMessage({type:'debug-age-run', run:${JSON.stringify(K1)}, ms:130000})`);
    await sleep(500);
    r = await mc.call('read_page', { filter: 'interactive' });
    await sleep(600);
    g = await groupInfo(G);
    check('a group the user renamed keeps their name', g?.title === 'Benim işim', JSON.stringify(g));

    mc.proc.stdin.end(); // Antigravity closes its MCP server (window closed, restart…)
    await Promise.race([mc.exited, sleep(4000)]);
    runs = await waitFor(async () => {
      const x = await mcpRuns();
      return x.length === 1 && x[0].state === 'idle' && x;
    }, 6000);
    check('when the MCP process exits, its run goes quiet right away', !!runs, JSON.stringify(await mcpRuns()));
    const mc2 = startMcp('antigravity');
    mcps.push(mc2);
    await mc2.init();
    const back = await waitFor(async () => new RegExp(LABEL).test(txt(await mc2.call('browsers_list'))), 30000, 800);
    check('extension reconnects to the new MCP process', !!back);
    r = await mc2.call('read_page', { filter: 'interactive' });
    runs = await mcpRuns();
    const t2b = await tabInfo(T2);
    check('restarted agent takes over the same working tab and group', !r.isError && runs.length === 1 && runs[0].run !== K1 && runs[0].tabId === T2 && t2b.groupId === G, JSON.stringify({ runs: runs.map((x) => [x.run, x.tabId, x.state]), g: t2b.groupId }));
    check('and keeps its other tab', runs[0]?.tabs.some((x) => x.id === T1), JSON.stringify(runs[0]?.tabs));
    check('still one group', (await groupCount()) === 1);

    await evalIn(panel, `chrome.tabs.ungroup(${T2})`);
    await sleep(1200);
    r = await mc2.call('read_page', { filter: 'interactive' });
    await sleep(600);
    check('a tab the user took out of the group is not put back', !r.isError && (await tabInfo(T2)).groupId === -1, JSON.stringify(await tabInfo(T2)));
    runs = await mcpRuns();
    check('the agent keeps working in it', runs[0]?.tabId === T2 && runs[0].state === 'running', JSON.stringify(runs[0] && [runs[0].tabId, runs[0].state]));
  } catch (e) {
    check('no fatal error', false, e.stack);
  } finally {
    proc.kill();
    mock?.kill();
    for (const m of mcps) m.proc.kill();
    console.log(`\n${passed}/${passed + failed} passed`);
    process.exit(failed ? 1 : 0);
  }
})();
