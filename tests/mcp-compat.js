// MCP Protocol, Client Profile, Feedback Queue & Pause/Stop State Machine Compatibility Suite.
const assert = require('assert');
const { spawn, execFileSync } = require('child_process');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MCP = path.join(ROOT, 'mcp', 'server.js');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, info = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

class McpClient {
  constructor(port, token, extraEnv = {}) {
    this.proc = spawn('node', [MCP], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, OMNI_PORT: String(port), OMNI_TOKEN: token, ...extraEnv },
    });
    this.stderr = '';
    this.buf = '';
    this.id = 0;
    this.waiters = new Map();
    this.nullWaiters = [];
    this.notifications = [];
    this.proc.stderr.on('data', (d) => (this.stderr += d));
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let idx;
      while ((idx = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined && msg.method) {
          this.notifications.push(msg);
        } else if (msg.id === null && this.nullWaiters.length) {
          const w = this.nullWaiters.shift();
          clearTimeout(w.timer);
          w.resolve(msg);
        } else if (msg.id !== undefined && msg.id !== null && this.waiters.has(msg.id)) {
          const w = this.waiters.get(msg.id);
          this.waiters.delete(msg.id);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });
  }
  sendRawExpectNullError(rawLine, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.nullWaiters.findIndex((x) => x.timer === timer);
        if (i >= 0) this.nullWaiters.splice(i, 1);
        reject(new Error(`Raw null-id RPC timeout (${rawLine}): ${this.stderr}`));
      }, timeoutMs);
      this.nullWaiters.push({ resolve, timer });
      this.proc.stdin.write(rawLine + '\n');
    });
  }
  rpc(method, params = {}, timeoutMs = 15000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`RPC timeout (${method}): ${this.stderr}`));
      }, timeoutMs);
      this.waiters.set(id, { resolve, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
  kill() {
    try {
      this.proc.kill();
    } catch {}
  }
}

async function waitFor(fn, timeout = 10000, step = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(step);
  }
  return null;
}

(async () => {
  const children = [];
  let extWs = null;
  try {
    // 1. R5: Node >= 22 & zero external runtime npm dependencies
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    const depsCount = Object.keys(PKG.dependencies || {}).length;
    const devDepsCount = Object.keys(PKG.devDependencies || {}).length;
    check('Node.js >= 22 and zero external npm dependencies', nodeMajor >= 22 && depsCount === 0 && devDepsCount === 0, `node=${process.version} deps=${depsCount} devDeps=${devDepsCount}`);

    const port = await freePort();
    const token = execFileSync('node', [MCP, 'token'], { env: { ...process.env, OMNI_PORT: String(port) } }).toString().trim();

    // Start broker with short call timeout (1800ms) so pause & handoff extensions can be proven deterministically.
    const brokerProc = spawn('node', [MCP, 'broker'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, OMNI_PORT: String(port), OMNI_TOKEN: token, OMNI_CALL_TIMEOUT_MS: '1800', OMNI_BROWSER_WAIT_MS: '3000', OMNI_HANDOFF_PROGRESS_MS: '300' },
    });
    children.push(brokerProc);
    let brokerLog = '';
    brokerProc.stderr.on('data', (d) => (brokerLog += d));

    const healthy = await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      return r.ok ? r.json() : null;
    });
    check('broker starts and answers /health', !!healthy?.ok, JSON.stringify(healthy));

    // Connect a mock Chrome extension WS client
    const extEvents = { calls: [], acks: [], delivered: [], statusQueries: 0, welcome: null, handoffStarts: [], handoffStops: [] };
    let holdCallMode = false;
    let heldCall = null;
    let statusQuerySilent = false;

    extWs = new WebSocket(`ws://127.0.0.1:${port}/extension?token=${encodeURIComponent(token)}`);
    await new Promise((resolve, reject) => {
      extWs.onopen = resolve;
      extWs.onerror = reject;
    });
    extWs.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'welcome') extEvents.welcome = msg;
      else if (msg.type === 'feedback-ack') extEvents.acks.push(msg);
      else if (msg.type === 'feedback-delivered') extEvents.delivered.push(msg);
      else if (msg.type === 'handoff-wait-start') extEvents.handoffStarts.push(msg);
      else if (msg.type === 'handoff-wait-stop') extEvents.handoffStops.push(msg);
      else if (msg.type === 'status-query') {
        extEvents.statusQueries++;
        if (!statusQuerySilent) {
          extWs.send(
            JSON.stringify({
              type: 'status-result',
              reqId: msg.reqId,
              activeTabId: 42,
              runs: [{ run: 'mcp:' + (msg.client || 'mcp'), client: msg.client || '', tabId: 42, groupId: 7, taskName: 'CompatTask', state: 'running', obstacles: [] }],
              obstacles: [],
            }),
          );
        }
      } else if (msg.type === 'call') {
        extEvents.calls.push(msg);
        if (holdCallMode) {
          heldCall = msg;
          return;
        }
        extWs.send(
          JSON.stringify({
            type: 'result',
            id: msg.id,
            result: { content: [{ type: 'text', text: `OK:${msg.name}:${msg.clientProfile}:${msg.clientName}:${msg.client}` }], isError: false },
          }),
        );
      }
    };
    extWs.send(
      JSON.stringify({
        type: 'hello',
        version: '1.4.0',
        browser: { id: 'br-compat-1', label: 'Compat Chrome', model: 'mock-gpt', os: 'win' },
        tools: [],
      }),
    );
    await waitFor(() => extEvents.welcome);
    check('mock extension pairs and receives welcome', extEvents.welcome?.id === 'br-compat-1', JSON.stringify(extEvents.welcome));

    // 2. Protocol version negotiation + tools/list + -32602 fast-fail
    const clientA = new McpClient(port, token, { OMNI_CALL_TIMEOUT_MS: '1800' });
    children.push(clientA);
    for (const ver of ['2024-11-05', '2025-03-26', '2025-06-18']) {
      const res = await clientA.rpc('initialize', { protocolVersion: ver, capabilities: {}, clientInfo: { name: 'antigravity', version: '1.0' } });
      assert.strictEqual(res.result?.protocolVersion, ver);
      assert.strictEqual(res.result?.serverInfo?.name, 'omni-browser-agent');
    }
    const unkVer = await clientA.rpc('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'antigravity', version: '1.0' } });
    check(
      'initialize negotiates 2024-11-05, 2025-03-26, 2025-06-18 and defaults unknown',
      unkVer.result?.protocolVersion === '2025-06-18' && /agent_status/.test(unkVer.result?.instructions || '') && /wait_for_handoff/.test(unkVer.result?.instructions || ''),
      unkVer.result?.protocolVersion,
    );
    clientA.notify('notifications/initialized');

    const listRes = await clientA.rpc('tools/list');
    const tools = listRes.result?.tools || [];
    const formInput = tools.find((t) => t.name === 'form_input');
    const agentStatusTool = tools.find((t) => t.name === 'agent_status');
    const waitHandoffTool = tools.find((t) => t.name === 'wait_for_handoff');
    const allHaveSchemaAndAnn = tools.every(
      (t) => t.inputSchema && !t.input_schema && t.annotations && typeof t.annotations.readOnlyHint === 'boolean',
    );
    const anyOfOk =
      Array.isArray(formInput?.inputSchema?.properties?.value?.anyOf) &&
      JSON.stringify(formInput.inputSchema.properties.value.anyOf) === JSON.stringify([{ type: 'string' }, { type: 'number' }, { type: 'boolean' }]);
    const hasDesktop = ['desktop_screenshot', 'desktop_mouse', 'desktop_type', 'desktop_key', 'desktop_windows'].every((n) => tools.some((t) => t.name === n));
    check(
      'tools/list exposes 42 tools (37 browser + 5 desktop) with annotations and form_input anyOf schema',
      tools.length === 42 && !!agentStatusTool && !!waitHandoffTool && hasDesktop && allHaveSchemaAndAnn && anyOfOk,
      `count=${tools.length} agent_status=${!!agentStatusTool} wait_for_handoff=${!!waitHandoffTool} desktop=${hasDesktop} anyOf=${anyOfOk}`,
    );
    const dw = await clientA.rpc('tools/call', { name: 'desktop_windows', arguments: { action: 'list' } });
    const dwTxt = dw.result?.content?.[0]?.text || '';
    check('desktop_windows list runs natively via MCP (or a clean unsupported-platform error)', (!dw.result?.isError && dwTxt.length > 0) || /not supported on/i.test(dwTxt), dwTxt.split('\n')[0].slice(0, 80));
    const ds = await clientA.rpc('tools/call', { name: 'desktop_screenshot', arguments: { max_width: 640 } });
    const dsImg = (ds.result?.content || []).find((c) => c.type === 'image');
    const dsTxt = (ds.result?.content || []).find((c) => c.type === 'text')?.text || '';
    const dsOk = (!ds.result?.isError && !!dsImg && dsImg.data.length > 500) || /screen grab failed|no display|not supported/i.test(dsTxt);
    check('desktop_screenshot executes cleanly via MCP (JPEG or headless-safe error)', dsOk, dsTxt.slice(0, 90));

    const t0 = Date.now();
    const badCall = await clientA.rpc('tools/call', { arguments: {} });
    const fastMs = Date.now() - t0;
    check('tools/call missing params.name fast-fails with -32602', badCall.error?.code === -32602 && fastMs < 500, `code=${badCall.error?.code} ms=${fastMs}`);

    // 3. CLIENT_PROFILES normalization via relay identify
    const expectedProfiles = [
      [{ name: 'Antigravity', title: 'Antigravity IDE' }, 'antigravity', 'Antigravity'],
      [{ name: 'claude-desktop' }, 'claude-desktop', 'Claude Desktop'],
      [{ name: 'claude-code' }, 'claude-code', 'Claude Code'],
      [{ name: 'codex-cli' }, 'codex', 'Codex'],
      [{ name: 'Cursor' }, 'cursor', 'Cursor'],
      [{ name: 'Windsurf' }, 'windsurf', 'Windsurf'],
      [{ name: 'Visual Studio Code' }, 'vscode', 'VS Code'],
      [{ name: 'gemini-cli' }, 'gemini', 'Gemini'],
      [{ name: 'CustomAgentX' }, 'generic', 'CustomAgentX'],
    ];
    let profileChecksOk = true;
    const profileDetails = [];
    for (const [ci, expProfile, expName] of expectedProfiles) {
      const c = new McpClient(port, token);
      children.push(c);
      await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: ci });
      c.notify('notifications/initialized');
      await sleep(60);
      const r = await c.rpc('tools/call', { name: 'read_page', arguments: {} });
      const txt = r.result?.content?.[0]?.text || '';
      const ok = txt.includes(`OK:read_page:${expProfile}:${expName}:`);
      if (!ok) profileChecksOk = false;
      profileDetails.push(`${ci.name}->${expProfile}/${expName}:${ok}`);
      c.kill();
    }
    check('CLIENT_PROFILES normalized across all 9 client profiles via relay identify', profileChecksOk, profileDetails.join(' | '));

    // OMNI_CLIENT preservation on relay identify
    const localClient = new McpClient(port, token, { OMNI_CLIENT: 'local:r_compat_99' });
    children.push(localClient);
    await localClient.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0' } });
    localClient.notify('notifications/initialized');
    await sleep(60);
    const localRes = await localClient.rpc('tools/call', { name: 'read_page', arguments: {} });
    const localTxt = localRes.result?.content?.[0]?.text || '';
    check('relay identify preserves OMNI_CLIENT=local:<runId> while updating clientName/profile', localTxt === 'OK:read_page:claude-code:Claude Code:local:r_compat_99', localTxt);
    localClient.kill();

    // 4. Non-blocking FIFO feedback queue + client filtering + ack/delivered + agent_status
    // First make one call from clientA so we learn its exact broker client id (antigravity-<pid>).
    const firstA = await clientA.rpc('tools/call', { name: 'read_page', arguments: {} });
    const clientAId = (firstA.result?.content?.[0]?.text || '').split(':').pop();

    extWs.send(JSON.stringify({ type: 'user-feedback', id: 'fb_1', text: 'First guidance', source: 'sidepanel', client: clientAId, ts: 1000 }));
    extWs.send(JSON.stringify({ type: 'user-feedback', id: 'fb_2', text: 'Second guidance', source: 'notch', client: clientAId, ts: 2000 }));
    extWs.send(JSON.stringify({ type: 'user-feedback', id: 'fb_other', text: 'For another client', source: 'notch', client: 'other-client-99', ts: 3000 }));
    await waitFor(() => extEvents.acks.length >= 3);
    check('broker sends feedback-ack for queued items', extEvents.acks.length >= 3 && extEvents.acks[1].queued === 2, JSON.stringify(extEvents.acks.slice(0, 3)));

    const stRes = await clientA.rpc('tools/call', { name: 'agent_status', arguments: {} });
    const stTexts = (stRes.result?.content || []).map((c) => c.text);
    const fbBlock = stTexts.find((t) => t.includes('[USER FEEDBACK QUEUE')) || '';
    const fifoIdx1 = fbBlock.indexOf('First guidance');
    const fifoIdx2 = fbBlock.indexOf('Second guidance');
    const notMixed = !fbBlock.includes('For another client');
    await waitFor(() => extEvents.delivered.length >= 1);
    const deliv = extEvents.delivered[0];
    check(
      'agent_status delivers FIFO feedback queue with client filtering + feedback-delivered',
      stTexts[0].includes('"activeTabId":42') && fifoIdx1 !== -1 && fifoIdx2 > fifoIdx1 && notMixed && deliv?.ids?.join(',') === 'fb_1,fb_2' && deliv?.clientName === 'Antigravity',
      JSON.stringify({ deliv, fbBlock: fbBlock.slice(0, 140) }),
    );

    // agent_status timeout fallback to cached run-status-update
    extWs.send(
      JSON.stringify({
        type: 'run-status-update',
        run: 'mcp:' + clientAId,
        client: clientAId,
        state: 'handoff',
        tabId: 77,
        groupId: 9,
        taskName: 'CachedTask',
        obstacles: [{ kind: 'captcha', detail: 'Turnstile' }],
      }),
    );
    await sleep(50);
    statusQuerySilent = true;
    const cachedSt = await clientA.rpc('tools/call', { name: 'agent_status', arguments: {} });
    statusQuerySilent = false;
    const cachedTxt = cachedSt.result?.content?.[0]?.text || '';
    check('agent_status falls back to cached run-status-update on status-query timeout', cachedTxt.includes('"source":"cached"') && cachedTxt.includes('"state":"handoff"') && cachedTxt.includes('captcha'), cachedTxt.slice(0, 200));

    // 5. Pause / Stop state machine & /client run-state propagation
    holdCallMode = true;
    heldCall = null;
    const pausedCallPromise = clientA.rpc('tools/call', { name: 'read_page', arguments: { mark: 'paused' } }, 10000);
    await waitFor(() => heldCall && heldCall.input?.mark === 'paused');
    extWs.send(JSON.stringify({ type: 'run-control', action: 'pause', client: clientAId, run: 'mcp:' + clientAId }));
    // Sleep 2100ms (> 1800ms CALL_TIMEOUT on both broker and relay!) to verify run-state: 'paused' prevents premature timeout.
    await sleep(2100);
    extWs.send(JSON.stringify({ type: 'run-control', action: 'resume', client: clientAId, run: 'mcp:' + clientAId }));
    extWs.send(JSON.stringify({ type: 'result', id: heldCall.id, result: { content: [{ type: 'text', text: 'RESUMED_OK' }], isError: false } }));
    const pausedRes = await pausedCallPromise;
    holdCallMode = false;
    check('pause extends broker + relay timeouts past CALL_TIMEOUT and resume completes call', pausedRes.result?.content?.[0]?.text === 'RESUMED_OK', JSON.stringify(pausedRes.result));

    // Stop while in-flight -> immediate abort with [STOPPED BY USER], no lingering latch
    holdCallMode = true;
    heldCall = null;
    const inflightStopPromise = clientA.rpc('tools/call', { name: 'read_page', arguments: { mark: 'stop-inflight' } });
    await waitFor(() => heldCall && heldCall.input?.mark === 'stop-inflight');
    extWs.send(JSON.stringify({ type: 'run-control', action: 'stop', client: clientAId, run: 'mcp:' + clientAId }));
    const inflightStopped = await inflightStopPromise;
    holdCallMode = false;
    const afterInflight = await clientA.rpc('tools/call', { name: 'read_page', arguments: {} });
    check(
      'in-flight stop aborts active call immediately without lingering latch',
      inflightStopped.result?.isError === true && /\[STOPPED BY USER\]/.test(inflightStopped.result?.content?.[0]?.text || '') && !afterInflight.result?.isError,
      inflightStopped.result?.content?.[0]?.text,
    );

    // Stop while idle -> single-shot latch blocks one normal call then clears
    const callsBeforeIdleStop = extEvents.calls.length;
    extWs.send(JSON.stringify({ type: 'run-control', action: 'stop', client: clientAId, run: 'mcp:' + clientAId }));
    await sleep(50);
    const blockedOnce = await clientA.rpc('tools/call', { name: 'read_page', arguments: {} });
    const callsDuringLatch = extEvents.calls.length - callsBeforeIdleStop;
    const clearedAfter = await clientA.rpc('tools/call', { name: 'read_page', arguments: {} });
    check(
      'idle stop sets single-shot stoppedRuns latch that blocks once and self-clears',
      blockedOnce.result?.isError === true && /\[STOPPED BY USER\]/.test(blockedOnce.result?.content?.[0]?.text || '') && callsDuringLatch === 0 && !clearedAfter.result?.isError,
      `callsDuringLatch=${callsDuringLatch}`,
    );

    // Idle stop cleared by agent_status (reports stopped once), tabs_create, user-feedback, and handoff_done
    extWs.send(JSON.stringify({ type: 'run-control', action: 'stop', client: clientAId }));
    await sleep(50);
    const stAfterStop = await clientA.rpc('tools/call', { name: 'agent_status', arguments: {} });
    const afterStClear = await clientA.rpc('tools/call', { name: 'read_page', arguments: {} });
    const stClearedOk = (stAfterStop.result?.content?.[0]?.text || '').includes('State: stopped') && !afterStClear.result?.isError;

    extWs.send(JSON.stringify({ type: 'run-control', action: 'stop', client: clientAId }));
    await sleep(50);
    const tcClear = await clientA.rpc('tools/call', { name: 'tabs_create', arguments: { url: 'http://127.0.0.1:18999/page' } });
    const tcOk = !tcClear.result?.isError;

    extWs.send(JSON.stringify({ type: 'run-control', action: 'stop', client: clientAId }));
    await sleep(50);
    extWs.send(JSON.stringify({ type: 'run-control', action: 'handoff_done', client: clientAId, text: 'Solved login manually' }));
    await sleep(50);
    const hdRes = await clientA.rpc('tools/call', { name: 'read_page', arguments: {} });
    const hdTexts = (hdRes.result?.content || []).map((c) => c.text).join('\n');
    const hdOk = !hdRes.result?.isError && hdTexts.includes('Solved login manually');
    check('agent_status, tabs_create, and handoff_done each clear idle stop latch cleanly', stClearedOk && tcOk && hdOk, JSON.stringify({ stClearedOk, tcOk, hdOk }));

    // 6. HTTP /status, /feedback, /call
    const unauthStatus = await fetch(`http://127.0.0.1:${port}/status`);
    const authStatus = await (await fetch(`http://127.0.0.1:${port}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
    const postFb = await (
      await fetch(`http://127.0.0.1:${port}/feedback`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'HTTP feedback note', client: 'http', source: 'http' }),
      })
    ).json();
    const postCall = await (
      await fetch(`http://127.0.0.1:${port}/call`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'read_page', input: {}, client: 'http', clientName: 'HTTP' }),
      })
    ).json();
    const postCallTexts = (postCall.content || []).map((c) => c.text).join('\n');
    check(
      'HTTP /status, /feedback, and /call work with auth and feedback draining',
      unauthStatus.status === 401 && Array.isArray(authStatus.browsers) && !!authStatus.queuedFeedback?.['br-compat-1'] && postFb.ok && postCallTexts.includes('HTTP feedback note'),
      JSON.stringify({ unauth: unauthStatus.status, postFb, hasFb: postCallTexts.includes('HTTP feedback note') }),
    );

    // 7. Regression: JSON-RPC null / [null] / [] over stdio return -32600 without crashing server (BUG-1)
    const errNull = await clientA.sendRawExpectNullError('null');
    const errArrNull = await clientA.sendRawExpectNullError('[null]');
    const errEmptyArr = await clientA.sendRawExpectNullError('[]');
    const pingAlive = await clientA.rpc('ping');
    check(
      'JSON-RPC null, [null], and [] return -32600 without crashing stdio server',
      errNull.error?.code === -32600 && errArrNull.error?.code === -32600 && errEmptyArr.error?.code === -32600 && !!pingAlive.result,
      JSON.stringify({ c1: errNull.error?.code, c2: errArrNull.error?.code, c3: errEmptyArr.error?.code, ping: !!pingAlive.result }),
    );

    // 8. Regression: agent_status 2nd call returns idle after stop + cross-client run isolation (BUG-2)
    extWs.send(JSON.stringify({ type: 'run-status-update', run: 'mcp:' + clientAId, client: clientAId, state: 'running', tabId: 42, taskName: 'ClientATask' }));
    await sleep(40);
    extWs.send(JSON.stringify({ type: 'run-control', action: 'stop', client: clientAId, run: 'mcp:' + clientAId }));
    await sleep(40);
    statusQuerySilent = true;
    const stStop1 = await clientA.rpc('tools/call', { name: 'agent_status', arguments: {} });
    const stStop2 = await clientA.rpc('tools/call', { name: 'agent_status', arguments: {} });
    const clientB = new McpClient(port, token);
    children.push(clientB);
    await clientB.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1.0' } });
    clientB.notify('notifications/initialized');
    await sleep(60);
    const bCall = await clientB.rpc('tools/call', { name: 'read_page', arguments: {} });
    const clientBId = (bCall.result?.content?.[0]?.text || '').split(':').pop();
    extWs.send(JSON.stringify({ type: 'run-status-update', run: 'mcp:' + clientBId, client: clientBId, state: 'running', tabId: 88, taskName: 'ClaudeTask' }));
    await sleep(40);
    const stIsolatedA = await clientA.rpc('tools/call', { name: 'agent_status', arguments: {} });
    statusQuerySilent = false;
    clientB.kill();
    const tStop1 = stStop1.result?.content?.[0]?.text || '';
    const tStop2 = stStop2.result?.content?.[0]?.text || '';
    const tIsoA = stIsolatedA.result?.content?.[0]?.text || '';
    check(
      'agent_status returns idle on 2nd call after stop and isolates runs across clients',
      /State:\s*stopped/.test(tStop1) && /State:\s*idle/.test(tStop2) && /State:\s*idle/.test(tIsoA) && !tIsoA.includes('ClaudeTask'),
      JSON.stringify({ s1: /State:\s*(\w+)/.exec(tStop1)?.[1], s2: /State:\s*(\w+)/.exec(tStop2)?.[1], iso: /State:\s*(\w+)/.exec(tIsoA)?.[1], leaked: tIsoA.includes('ClaudeTask') }),
    );

    // 9. Regression: pre-paused /client relay callTool (paused via run-state BEFORE callTool starts) survives CALL_TIMEOUT
    const clientPre = new McpClient(port, token, { OMNI_CALL_TIMEOUT_MS: '1200' });
    children.push(clientPre);
    await clientPre.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cursor', version: '1.0' } });
    clientPre.notify('notifications/initialized');
    await sleep(60);
    await clientPre.rpc('tools/call', { name: 'browser_select', arguments: { browserId: 'br-compat-1' } });
    const probePre = await clientPre.rpc('tools/call', { name: 'read_page', arguments: {} });
    const clientPreId = (probePre.result?.content?.[0]?.text || '').split(':').pop();
    extWs.send(JSON.stringify({ type: 'run-control', action: 'pause', client: clientPreId, run: 'mcp:' + clientPreId }));
    await sleep(120);
    holdCallMode = true;
    heldCall = null;
    const prePausedPromise = clientPre.rpc('tools/call', { name: 'read_page', arguments: { mark: 'pre-paused' } }, 10000);
    await waitFor(() => heldCall && heldCall.input?.mark === 'pre-paused');
    await sleep(1500);
    extWs.send(JSON.stringify({ type: 'run-control', action: 'resume', client: clientPreId, run: 'mcp:' + clientPreId }));
    extWs.send(JSON.stringify({ type: 'result', id: heldCall.id, result: { content: [{ type: 'text', text: 'PRE_PAUSED_OK' }], isError: false } }));
    const prePausedRes = await prePausedPromise;
    holdCallMode = false;
    clientPre.kill();
    check('pre-paused /client relay callTool succeeds past OMNI_CALL_TIMEOUT_MS', prePausedRes.result?.content?.[0]?.text === 'PRE_PAUSED_OK', JSON.stringify(prePausedRes.result));

    // 10. Regression: MAX_FEEDBACK_QUEUE = 100 drops oldest items
    const acksBeforeOverflow = extEvents.acks.length;
    for (let i = 1; i <= 105; i++) {
      extWs.send(JSON.stringify({ type: 'user-feedback', id: `fb_ov_${i}`, text: `Overflow #${i}`, source: 'sidepanel', client: clientAId, ts: 10000 + i }));
    }
    await waitFor(() => extEvents.acks.length >= acksBeforeOverflow + 105, 10000, 50);
    const ovRes = await clientA.rpc('tools/call', { name: 'agent_status', arguments: {} });
    const ovBlock = (ovRes.result?.content || []).map((c) => c.text).find((t) => t.includes('[USER FEEDBACK QUEUE')) || '';
    check(
      'MAX_FEEDBACK_QUEUE=100 drops oldest items (105 sent -> 100 drained starting at #6)',
      ovBlock.includes('100 message(s)') && !ovBlock.includes('"Overflow #1"') && !ovBlock.includes('"Overflow #5"') && ovBlock.includes('"Overflow #6"') && ovBlock.includes('"Overflow #105"'),
      ovBlock.split('\n').slice(0, 3).join(' | '),
    );

    // 11. Regression: configureMcpApp roundtrip + .omni-bak backup + detectAgents sanity check
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-cfg-'));
    let cfgOk = false;
    let cfgDetail = '';
    try {
      const cursorDir = path.join(tmpHome, '.cursor');
      const cursorCfg = path.join(cursorDir, 'mcp.json');
      const originalJson = JSON.stringify({ mcpServers: { existing: { command: 'echo', args: ['hi'] } } }, null, 2) + '\n';
      fs.mkdirSync(cursorDir, { recursive: true });
      fs.writeFileSync(cursorCfg, originalJson, 'utf8');
      const script = `
        const fs = require('fs');
        const path = require('path');
        const { configureMcpApp, detectAgents } = require(${JSON.stringify(path.join(ROOT, 'mcp', 'local-agents.js'))});
        (async () => {
          const add = configureMcpApp('cursor', false);
          const afterAdd = JSON.parse(fs.readFileSync(${JSON.stringify(cursorCfg)}, 'utf8'));
          const bak = fs.readFileSync(${JSON.stringify(cursorCfg + '.omni-bak')}, 'utf8');
          const rem = configureMcpApp('cursor', true);
          const afterRem = JSON.parse(fs.readFileSync(${JSON.stringify(cursorCfg)}, 'utf8'));
          const agents = await detectAgents(true);
          console.log(JSON.stringify({ add, hasExistingAfterAdd: !!afterAdd.mcpServers?.existing, hasOmniAfterAdd: !!afterAdd.mcpServers?.['omni-browser']?.command, bakMatches: bak === ${JSON.stringify(originalJson)}, rem, hasExistingAfterRem: !!afterRem.mcpServers?.existing, hasOmniAfterRem: !!afterRem.mcpServers?.['omni-browser'], agentsIsArray: Array.isArray(agents) }));
        })();
      `;
      const outJson = execFileSync('node', ['-e', script], {
        env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, APPDATA: path.join(tmpHome, 'AppData'), LOCALAPPDATA: path.join(tmpHome, 'Local') },
      }).toString().trim();
      const parsed = JSON.parse(outJson);
      cfgOk = parsed.add?.ok && parsed.hasExistingAfterAdd && parsed.hasOmniAfterAdd && parsed.bakMatches && parsed.rem?.ok && parsed.hasExistingAfterRem && !parsed.hasOmniAfterRem && parsed.agentsIsArray;
      cfgDetail = outJson;
    } finally {
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    }
    check('configureMcpApp roundtrip + .omni-bak backup + detectAgents sanity check', cfgOk, cfgDetail);

    // 12. wait_for_handoff: live listening across handoff_done, user_feedback, auto_resolved, stop, timeout+progress, cancel, relay timeout survival, and queued feedback
    // 12a. handoff_done wakes wait_for_handoff immediately (and does NOT duplicate feedback into next tool call)
    const startsBefore12a = extEvents.handoffStarts.length;
    const stopsBefore12a = extEvents.handoffStops.length;
    const wait12a = clientA.rpc('tools/call', {
      name: 'wait_for_handoff',
      arguments: { reason: 'Sign in on Chrome Web Store', tabId: 42, expect_url: 'webstore/devconsole', timeout_seconds: 10 },
    });
    await waitFor(() => extEvents.handoffStarts.length > startsBefore12a);
    const startMsg12a = extEvents.handoffStarts[extEvents.handoffStarts.length - 1];
    extWs.send(JSON.stringify({ type: 'run-control', action: 'handoff_done', client: clientAId, run: 'mcp:' + clientAId, tabId: 42, text: 'Signed into Google' }));
    const res12a = await wait12a;
    await waitFor(() => extEvents.handoffStops.length > stopsBefore12a);
    const txt12a = (res12a.result?.content || []).map((c) => c.text).join('\n');
    const after12a = await clientA.rpc('tools/call', { name: 'read_page', arguments: {} });
    const after12aTxt = (after12a.result?.content || []).map((c) => c.text).join('\n');
    check(
      'wait_for_handoff wakes on handoff_done, notifies extension start/stop, and avoids duplicate feedback',
      !res12a.result?.isError &&
        startMsg12a?.reason === 'Sign in on Chrome Web Store' &&
        startMsg12a?.expectUrl === 'webstore/devconsole' &&
        txt12a.includes('"status":"completed"') &&
        txt12a.includes('"trigger":"handoff_done"') &&
        txt12a.includes('Signed into Google') &&
        !after12aTxt.includes('[USER FEEDBACK QUEUE'),
      txt12a.split('\n').slice(0, 3).join(' | '),
    );

    // 12b. user-feedback wakes wait_for_handoff and delivers feedback (with feedback-delivered ack)
    const startsBefore12b = extEvents.handoffStarts.length;
    const delivBefore12b = extEvents.delivered.length;
    const wait12b = clientA.rpc('tools/call', { name: 'wait_for_handoff', arguments: { reason: 'Confirm 2FA', timeout_seconds: 10 } });
    await waitFor(() => extEvents.handoffStarts.length > startsBefore12b);
    extWs.send(JSON.stringify({ type: 'user-feedback', id: 'fb_hw_1', text: 'I approved 2FA on phone', source: 'notch', client: clientAId, ts: Date.now() }));
    const res12b = await wait12b;
    await waitFor(() => extEvents.delivered.length > delivBefore12b);
    const txt12b = (res12b.result?.content || []).map((c) => c.text).join('\n');
    check(
      'wait_for_handoff wakes on user-feedback and delivers queue with feedback-delivered',
      !res12b.result?.isError && txt12b.includes('"trigger":"user_feedback"') && txt12b.includes('I approved 2FA on phone') && txt12b.includes('[USER FEEDBACK QUEUE'),
      txt12b.split('\n').slice(0, 3).join(' | '),
    );

    // 12c. handoff-wait-event (auto_resolved / url_matched) from extension wakes wait_for_handoff
    const startsBefore12c = extEvents.handoffStarts.length;
    const wait12c = clientA.rpc('tools/call', { name: 'wait_for_handoff', arguments: { reason: 'Login redirect', tabId: 42, timeout_seconds: 10 } });
    await waitFor(() => extEvents.handoffStarts.length > startsBefore12c);
    const startMsg12c = extEvents.handoffStarts[extEvents.handoffStarts.length - 1];
    extWs.send(
      JSON.stringify({
        type: 'handoff-wait-event',
        waitId: startMsg12c.waitId,
        event: 'url_matched',
        run: 'mcp:' + clientAId,
        client: clientAId,
        tabId: 42,
        url: 'https://chrome.google.com/webstore/devconsole/123',
        title: 'Chrome Web Store Developer Dashboard',
      }),
    );
    const res12c = await wait12c;
    const txt12c = (res12c.result?.content || []).map((c) => c.text).join('\n');
    check(
      'wait_for_handoff wakes on extension auto-detect handoff-wait-event with updated URL/title',
      !res12c.result?.isError && txt12c.includes('"trigger":"url_matched"') && txt12c.includes('webstore/devconsole/123'),
      txt12c.split('\n').slice(0, 3).join(' | '),
    );

    // 12d. Stop aborts wait_for_handoff immediately with [STOPPED BY USER] and no lingering latch
    const startsBefore12d = extEvents.handoffStarts.length;
    const wait12d = clientA.rpc('tools/call', { name: 'wait_for_handoff', arguments: { reason: 'Wait for stop', timeout_seconds: 10 } });
    await waitFor(() => extEvents.handoffStarts.length > startsBefore12d);
    extWs.send(JSON.stringify({ type: 'run-control', action: 'stop', client: clientAId, run: 'mcp:' + clientAId }));
    const res12d = await wait12d;
    const after12d = await clientA.rpc('tools/call', { name: 'read_page', arguments: {} });
    check(
      'run-control stop aborts wait_for_handoff immediately without leaving stale stop latch',
      res12d.result?.isError === true && /\[STOPPED BY USER\]/.test(res12d.result?.content?.[0]?.text || '') && !after12d.result?.isError,
      res12d.result?.content?.[0]?.text,
    );

    // 12e. Timeout past OMNI_CALL_TIMEOUT_MS (1800ms) over relay succeeds cleanly with non-error timeout + notifications/progress
    const notifBefore12e = clientA.notifications.length;
    const res12e = await clientA.rpc(
      'tools/call',
      {
        name: 'wait_for_handoff',
        arguments: { reason: 'Long wait test', timeout_seconds: 2.2 },
        _meta: { progressToken: 'pt-handoff-1' },
      },
      10000,
    );
    const txt12e = (res12e.result?.content || []).map((c) => c.text).join('\n');
    const progNotifs = clientA.notifications.slice(notifBefore12e).filter((n) => n.method === 'notifications/progress' && n.params?.progressToken === 'pt-handoff-1');
    check(
      'wait_for_handoff survives past CALL_TIMEOUT over relay, emits notifications/progress, and returns non-error timeout',
      !res12e.result?.isError && txt12e.includes('"status":"timeout"') && progNotifs.length >= 1,
      `progressCount=${progNotifs.length} line=${txt12e.split('\n')[1] || ''}`,
    );

    // 12f. MCP notifications/cancelled cancels active wait_for_handoff cleanly and notifies extension
    const startsBefore12f = extEvents.handoffStarts.length;
    const stopsBefore12f = extEvents.handoffStops.length;
    const cancelReqId = clientA.id + 1;
    const wait12f = clientA.rpc('tools/call', { name: 'wait_for_handoff', arguments: { reason: 'Cancel me', timeout_seconds: 30 } });
    await waitFor(() => extEvents.handoffStarts.length > startsBefore12f);
    clientA.notify('notifications/cancelled', { requestId: cancelReqId, reason: 'user cancelled' });
    const res12f = await wait12f;
    await waitFor(() => extEvents.handoffStops.length > stopsBefore12f);
    check(
      'MCP notifications/cancelled cancels active wait_for_handoff and sends handoff-wait-stop',
      res12f.result?.isError === true && /cancelled/i.test(res12f.result?.content?.[0]?.text || '') && extEvents.handoffStops.length > stopsBefore12f,
      res12f.result?.content?.[0]?.text,
    );

    // 12g. Pre-existing queued feedback returns immediately from wait_for_handoff without blocking
    extWs.send(JSON.stringify({ type: 'user-feedback', id: 'fb_pre_hw', text: 'Already logged in!', source: 'sidepanel', client: clientAId, ts: Date.now() }));
    await sleep(60);
    const tPre = Date.now();
    const res12g = await clientA.rpc('tools/call', { name: 'wait_for_handoff', arguments: { reason: 'Pre-queued check', timeout_seconds: 15 } });
    const preMs = Date.now() - tPre;
    const txt12g = (res12g.result?.content || []).map((c) => c.text).join('\n');
    check(
      'wait_for_handoff immediately returns pre-queued user feedback without blocking',
      !res12g.result?.isError && preMs < 1500 && txt12g.includes('"trigger":"queued_feedback"') && txt12g.includes('Already logged in!'),
      `ms=${preMs}`,
    );
  } finally {
    try {
      extWs?.close();
    } catch {}
    for (const c of children) {
      try {
        c.kill();
      } catch {}
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
