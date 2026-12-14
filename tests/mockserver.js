const http = require('http');

const PAGE = `<!doctype html><html><head><title>Omni Test Page</title></head><body>
<h1>Test Formu</h1>
<label for="ad">Ad</label><input id="ad" placeholder="Adın">
<select id="sehir"><option value="ist">İstanbul</option><option value="ank">Ankara</option></select>
<label><input type="checkbox" id="ok"> Kabul ediyorum</label>
<button id="inc" onclick="c.textContent=+c.textContent+1">Artır</button>
<p>Sayaç: <span id="c">0</span></p>
<script>console.log('page loaded'); </script>
</body></html>`;

const IFRAMES_PAGE = `<!doctype html><html><head><title>Omni Iframes Fixture</title></head><body style="margin:0;padding:16px;">
<h1>Iframe Host Page</h1>
<button id="hostBtn" onclick="hostOut.textContent='host-ok'">Host Button</button>
<span id="hostOut">idle</span>
<div style="margin-top:20px;">
  <iframe id="sameFrame" src="/iframe-same" style="width:460px;height:220px;border:3px solid #444;padding:6px;display:block;"></iframe>
</div>
<div style="margin:24px 0 0 48px;">
  <iframe id="xoriginFrame" src="http://127.0.0.1:18998/iframe-xorigin" style="width:460px;height:180px;border:4px solid #06c;padding:8px;display:block;"></iframe>
</div>
</body></html>`;

const IFRAME_SAME = `<!doctype html><html><head><title>Same Origin Frame</title></head><body style="margin:8px;">
<h2>Same Origin Frame</h2>
<iframe id="nestedFrame" src="/iframe-nested-inner" style="width:400px;height:140px;border:2px solid #888;padding:4px;display:block;"></iframe>
</body></html>`;

const IFRAME_NESTED_INNER = `<!doctype html><html><head><title>Nested Inner Frame</title></head><body style="margin:6px;">
<p>Nested iframe body text for extraction testing across frame boundaries.</p>
<label for="nestedIn">Nested Note</label><input id="nestedIn" placeholder="Nested note">
<button id="nestedBtn" onclick="nestedCount.textContent=+nestedCount.textContent+1">Nested Click</button>
<span id="nestedCount">0</span>
</body></html>`;

const IFRAME_XORIGIN = `<!doctype html><html><head><title>Cross Origin Frame</title></head><body style="margin:8px;">
<p>Cross-origin iframe text content that should be extracted reliably.</p>
<label for="xIn">XOrigin Input</label><input id="xIn" placeholder="Cross origin value">
<button id="xBtn" onclick="xCount.textContent=+xCount.textContent+1">Cross Origin Btn</button>
<span id="xCount">0</span>
</body></html>`;

const SHADOW_PAGE = `<!doctype html><html><head><title>Omni Shadow DOM Fixture</title></head><body style="padding:16px;">
<h1>Shadow DOM Fixture</h1>
<div style="display:none"><input type="file" id="hiddenFile" accept=".txt,.json"></div>
<omni-shadow-card id="card">
  <button slot="projected" id="slotBtn" onclick="slotCount.textContent=+slotCount.textContent+1">Projected Slot Button</button>
</omni-shadow-card>
<span id="slotCount">0</span>
<span id="hiddenFileOut">none</span>
<span id="shadowFileOut">none</span>
<script>
  document.getElementById('hiddenFile').addEventListener('change', (e) => {
    document.getElementById('hiddenFileOut').textContent = e.target.files?.[0]?.name || 'none';
  });
  class OmniShadowCard extends HTMLElement {
    constructor() {
      super();
      const sr = this.attachShadow({ mode: 'open' });
      sr.innerHTML = \`
        <style>.box{border:1px solid #999;padding:12px;border-radius:8px;display:grid;gap:8px;max-width:360px;}</style>
        <div class="box">
          <label for="sIn">Shadow Field</label>
          <input id="sIn" placeholder="Shadow input">
          <button id="sBtn">Shadow Action</button>
          <span id="sCount">0</span>
          <slot name="projected"></slot>
          <div style="display:none"><input type="file" id="shadowFile" accept=".txt"></div>
        </div>\`;
      sr.getElementById('sBtn').addEventListener('click', () => {
        const c = sr.getElementById('sCount');
        c.textContent = String(+c.textContent + 1);
      });
      sr.getElementById('shadowFile').addEventListener('change', (e) => {
        document.getElementById('shadowFileOut').textContent = e.target.files?.[0]?.name || 'none';
      });
    }
  }
  customElements.define('omni-shadow-card', OmniShadowCard);
</script>
</body></html>`;

const VIRTUAL_PAGE = `<!doctype html><html><head><title>Omni Virtualized List Fixture</title>
<style>
  html, body { height: 100%; margin: 0; overflow: hidden; font-family: system-ui, sans-serif; }
  .shell { display: flex; flex-direction: column; height: 100%; }
  .hdr { padding: 12px; background: #eee; }
  #vList { height: 360px; overflow-y: auto; border: 1px solid #ccc; margin: 12px; padding: 8px; }
  .vrow { height: 48px; border-bottom: 1px solid #eee; display: flex; align-items: center; }
</style></head><body>
<div class="shell">
  <div class="hdr"><h1>Virtualized App Shell</h1></div>
  <div id="vList" role="list"></div>
</div>
<script>
  const vList = document.getElementById('vList');
  let rendered = 0;
  function appendRows(count) {
    for (let i = 0; i < count && rendered < 80; i++) {
      const d = document.createElement('div');
      d.className = 'vrow';
      d.innerHTML = '<button class="vbtn">Row ' + rendered + '</button>';
      vList.appendChild(d);
      rendered++;
    }
  }
  appendRows(30);
  vList.addEventListener('scroll', () => {
    if (vList.scrollTop > 100 && rendered < 60) appendRows(30);
  });
</script>
</body></html>`;

const SPA_PAGE = `<!doctype html><html><head><title>Omni SPA Fixture</title></head><body style="padding:16px;">
<h1>SPA Home</h1>
<button id="goRoute">Go Details</button>
<div id="view"></div>
<span id="spaStatus">idle</span>
<script>
  document.getElementById('goRoute').addEventListener('click', () => {
    history.pushState({ view: 'details' }, '', '/spa/details?id=42');
    setTimeout(() => {
      document.getElementById('view').innerHTML = '<h2>SPA Details Loaded</h2><button id="spaAction">Confirm Detail</button>';
      document.getElementById('spaAction').addEventListener('click', () => {
        document.getElementById('spaStatus').textContent = 'confirmed';
      });
    }, 20);
  });
</script>
</body></html>`;

const OBSTACLES_PAGE = `<!doctype html><html><head><title>Omni Obstacles Fixture</title></head><body style="padding:20px;min-height:900px;">
<h1>Main Content</h1>
<button id="underBtn" onclick="underOut.textContent='clicked'">Underlying Action</button>
<span id="underOut">waiting</span>
<div id="nsBack" style="position:fixed;inset:0;z-index:5000;background:rgba(0,0,0,.55);display:grid;place-items:center;">
  <div style="background:#fff;padding:28px;border-radius:10px;min-width:260px;">
    <p>Welcome Announcement</p>
    <button id="nsClose" onclick="document.getElementById('nsBack').remove()">Close</button>
  </div>
</div>
<omni-cookie-wall id="cWall"></omni-cookie-wall>
<script>
  class OmniCookieWall extends HTMLElement {
    constructor() {
      super();
      const sr = this.attachShadow({ mode: 'open' });
      sr.innerHTML = \`
        <div id="cookieBar" style="position:fixed;left:0;right:0;bottom:0;height:80px;z-index:4000;background:#222;color:#fff;display:flex;align-items:center;justify-content:space-between;padding:0 20px;">
          <span>Cookie preferences</span>
          <button id="cookieReject">Essential only</button>
        </div>\`;
      sr.getElementById('cookieReject').addEventListener('click', () => {
        this.remove();
      });
    }
  }
  customElements.define('omni-cookie-wall', OmniCookieWall);
</script>
</body></html>`;

const OBSTACLES_CMP_PAGE = `<!doctype html><html><head><title>Omni CMP Iframe Fixture</title></head><body style="padding:20px;">
<h1>Behind CMP</h1>
<button id="cmpUnder" onclick="cmpOut.textContent='cmp-under-ok'">Page Ready</button>
<span id="cmpOut">waiting</span>
<iframe id="cmpFrame" src="http://127.0.0.1:18998/cmp-banner" style="position:fixed;inset:0;width:100%;height:100%;z-index:6000;border:0;"></iframe>
<script>
  window.addEventListener('message', (e) => {
    if (e.data === 'cmp-closed') document.getElementById('cmpFrame')?.remove();
  });
</script>
</body></html>`;

const CMP_BANNER_PAGE = `<!doctype html><html><head><title>CMP Banner</title></head><body style="margin:0;background:rgba(0,0,0,.6);display:grid;place-items:center;height:100vh;">
<div role="dialog" aria-modal="true" style="background:#fff;padding:24px;border-radius:10px;">
  <p>Manage your privacy consent</p>
  <button id="cmpAccept" onclick="window.parent.postMessage('cmp-closed','*')">Accept All</button>
</div>
</body></html>`;

const DIALOGS_PAGE = `<!doctype html><html><head><title>Omni Dialogs Fixture</title></head><body style="padding:16px;">
<h1>Native Dialogs</h1>
<button id="btnAlert" onclick="alert('Hello alert')">Trigger Alert</button>
<button id="btnConfirm" onclick="confirmOut.textContent=String(confirm('Proceed?'))">Trigger Confirm</button>
<button id="btnPrompt" onclick="promptOut.textContent=String(prompt('Your name?','default'))">Trigger Prompt</button>
<span id="confirmOut">unset</span>
<span id="promptOut">unset</span>
</body></html>`;

const LOGIN_GATE_PAGE = `<!doctype html><html><head><title>Sign In</title></head><body>
<main>
  <h1>Sign in to Account</h1>
  <form>
    <label for="em">Email</label><input id="em" type="email" placeholder="Email">
    <label for="pw">Password</label><input id="pw" type="password" placeholder="Password">
    <button type="submit">Sign In</button>
  </form>
</main>
</body></html>`;

const TWO_FA_PAGE = `<!doctype html><html><head><title>Two-Factor Verification</title></head><body>
<main>
  <h1>Two-Factor Authentication</h1>
  <p>Enter the 6-digit verification code from your authenticator app.</p>
  <input id="otp" autocomplete="one-time-code" placeholder="Verification code">
  <button type="button">Verify</button>
</main>
</body></html>`;

const CAPTCHA_PAGE = `<!doctype html><html><head><title>Security Check</title></head><body>
<main>
  <h1>Security Check</h1>
  <div class="cf-turnstile" data-sitekey="1x00000000000000000000AA" style="width:300px;height:65px;border:1px solid #ccc;">Turnstile</div>
  <iframe title="hCaptcha challenge" src="http://127.0.0.1:18998/hcaptcha-mock" style="width:300px;height:80px;border:1px solid #ccc;"></iframe>
</main>
</body></html>`;

const HCAPTCHA_MOCK = `<!doctype html><html><head><title>hCaptcha</title></head><body>
<label><input type="checkbox"> I am human</label>
</body></html>`;

const NORMAL_HEADER_SIGNIN_PAGE = `<!doctype html><html><head><title>Public Docs</title></head><body>
<header>
  <form>
    <input type="email" placeholder="Quick sign in email">
    <input type="password" placeholder="Quick sign in password">
    <button type="button">Log in</button>
  </form>
</header>
<main>
  <h1>Public Documentation</h1>
  <p>${'Welcome to the public documentation portal where anyone can read guides without signing in. '.repeat(40)}</p>
  <button id="pubBtn">Read Docs</button>
</main>
</body></html>`;

const FEEDBACK_PAGE = `<!doctype html><html><head><title>Omni Feedback Fixture</title></head><body style="padding:16px;">
<h1>Feedback Target</h1>
<input id="hostKeyIn" placeholder="Host input">
<span id="hostKeyLog"></span>
<button id="fbBtn" onclick="fbCount.textContent=+fbCount.textContent+1">Feedback Action</button>
<span id="fbCount">0</span>
<script>
  window.__hostKeys = [];
  document.addEventListener('keydown', (e) => {
    window.__hostKeys.push(e.key);
    document.getElementById('hostKeyLog').textContent = window.__hostKeys.join(',');
  });
</script>
</body></html>`;

const log = [];
function sse(res, chunks, delay = 5) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let i = 0;
  const next = () => {
    if (i >= chunks.length) return res.end();
    res.write(chunks[i++]);
    setTimeout(next, delay);
  };
  next();
}
const oaiChunk = (delta, finish) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish || null }] })}\n\n`;
function oaiToolCalls(calls) {
  const out = [];
  calls.forEach((c, i) => {
    const args = JSON.stringify(c.args);
    out.push(oaiChunk({ tool_calls: [{ index: i, id: 'call_' + i + '_' + Date.now(), type: 'function', function: { name: c.name, arguments: '' } }] }));
    for (let k = 0; k < args.length; k += 7) out.push(oaiChunk({ tool_calls: [{ index: i, function: { arguments: args.slice(k, k + 7) } }] }));
  });
  out.push(oaiChunk({}, 'tool_calls'));
  out.push('data: [DONE]\n\n');
  return out;
}
const refOf = (text, re) => {
  const m = text.match(re);
  return m && m[1];
};

const LONG_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Long Page</title>
<style>body{margin:0;font:16px sans-serif} .row{height:120px;display:flex;align-items:center;padding-left:20px;border-bottom:1px solid #ddd}
button{width:300px;height:80px}</style></head><body>
${Array.from({ length: 40 }, (_, i) => `<div class="row"><button id="b${i}" onclick="document.title='clicked ${i}'">Button ${i}</button></div>`).join('')}
</body></html>`;

// Actions with known effects, for the screen-watch suite.
const EFFECTS_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Effects</title>
<style>body{font:16px sans-serif;margin:16px} button,input,select{margin:6px;height:34px;font-size:15px} #cv{border:1px solid #999;display:block;margin:8px 6px}
#modal{position:fixed;top:120px;left:380px;width:320px;height:120px;background:#fff;border:2px solid #333;padding:12px}</style></head><body>
<h1>Effects</h1>
<button id="slow" onclick="setTimeout(()=>{const p=document.createElement('p');p.textContent='Sepete eklendi: 3 ürün';document.getElementById('out').appendChild(p)},700)">Sepete ekle</button>
<button id="noop">Hiçbir şey</button>
<label><input type="checkbox" id="cb"> Kabul</label>
<button id="dlg" onclick="document.getElementById('modal').hidden=false">Pencere aç</button>
<a id="nt" href="/long" target="_blank">Yeni sekme</a>
<button id="later" onclick="setTimeout(()=>{document.getElementById('late').textContent='Rapor hazır'},1500)">Rapor oluştur</button>
<div id="re"><button id="rebtn">Yeniden çiz</button></div>
<input id="rev" placeholder="Geri alan alan" oninput="this.value=''">
<input id="f1" placeholder="Ad"> <input id="f2" placeholder="Soyad">
<canvas id="cv" width="300" height="120"></canvas>
<div id="out"></div><p id="late"></p>
<div id="modal" role="dialog" aria-label="Onay penceresi" hidden>Emin misiniz? <button onclick="this.parentNode.hidden=true">Kapat</button></div>
<script>let n=0;const cv=document.getElementById('cv');cv.onclick=()=>{const g=cv.getContext('2d');g.fillStyle='#c00';g.fillRect(10+(n%8)*34,20,28,60);n++;};</script>
</body></html>`;

// Workspace suite: a link, a text field, a paragraph and buttons, and a log of the mouse moves the page got.
const WORKSPACE_PAGE = (n) => `<!doctype html><html><head><meta charset="utf-8"><title>Workspace ${n}</title>
<style>body{font:16px sans-serif;margin:24px} a,button,input{display:block;margin:26px 0;font-size:16px} button{width:220px;height:44px} input{width:300px;height:36px}
#far{position:absolute;left:760px;top:430px}</style></head><body>
<h1>Workspace ${n}</h1>
<p id="para">Bu bir paragraf metni, imleç burada yazı imlecine döner.</p>
<a id="lnk" href="#go">Bir bağlantı</a>
<input id="q" placeholder="Ara">
<button id="btn" onclick="document.title='pressed ${n}'">Bas</button>
<button id="far" onclick="document.title='far ${n}'">Uzak düğme</button>
<script>window.moves=[];addEventListener('mousemove',function(e){moves.push([e.clientX,e.clientY]);if(moves.length>500)moves.shift()},true);</script>
</body></html>`;

const ROUTES_18999 = {
  '/workspace': WORKSPACE_PAGE(1),
  '/workspace2': WORKSPACE_PAGE(2),
  '/workspace3': WORKSPACE_PAGE(3),
  '/page': PAGE,
  '/long': LONG_PAGE,
  '/effects': EFFECTS_PAGE,
  '/iframes': IFRAMES_PAGE,
  '/iframe-same': IFRAME_SAME,
  '/iframe-nested-inner': IFRAME_NESTED_INNER,
  '/shadow': SHADOW_PAGE,
  '/virtual': VIRTUAL_PAGE,
  '/spa': SPA_PAGE,
  '/spa/details': SPA_PAGE,
  '/obstacles': OBSTACLES_PAGE,
  '/obstacles-cmp': OBSTACLES_CMP_PAGE,
  '/dialogs': DIALOGS_PAGE,
  '/login': LOGIN_GATE_PAGE,
  '/login-gate': LOGIN_GATE_PAGE,
  '/2fa-gate': TWO_FA_PAGE,
  '/captcha-gate': CAPTCHA_PAGE,
  '/normal-header-signin': NORMAL_HEADER_SIGNIN_PAGE,
  '/feedback': FEEDBACK_PAGE,
};

const ROUTES_18998 = {
  '/iframe-xorigin': IFRAME_XORIGIN,
  '/cmp-banner': CMP_BANNER_PAGE,
  '/hcaptcha-mock': HCAPTCHA_MOCK,
};

const primaryServer = http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const urlPath = req.url.split('?')[0];
      if (ROUTES_18999[urlPath]) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(ROUTES_18999[urlPath]);
      }
      if (req.url === '/log/reset') { log.length = 0; res.writeHead(200); return res.end('ok'); }
      if (req.url === '/log') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(log));
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'mock-gpt' }, { id: 'mock-gpt-mini' }] }));
      }
      if (req.url === '/v1/chat/completions') {
        const b = JSON.parse(body);
        const nTool = b.messages.filter((m) => m.role === 'tool').length;
        const tt = b.messages.filter((m) => m.role === 'tool').map((t) => t.content).join('\n');
        const serializedMsgs = JSON.stringify(b.messages);
        const isGuidanceRun = serializedMsgs.includes('Yönlendirme testi');
        const hasGuidance = serializedMsgs.includes('[USER GUIDANCE');
        log.push({ api: 'openai', nTool, tools: (b.tools || []).length, hasImageMsg: b.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')), isGuidanceRun, hasGuidance });
        if (!b.tools || !b.tools.length) return sse(res, [oaiChunk({ content: 'OK' }), oaiChunk({}, 'stop'), 'data: [DONE]\n\n']);
        if (isGuidanceRun) {
          if (nTool === 0) return sse(res, [oaiChunk({ content: 'Bekliyorum. ' }), ...oaiToolCalls([{ name: 'wait', args: { seconds: 1.5 } }])], 15);
          return sse(res, [oaiChunk({ content: `Yönlendirme sonucu: ${hasGuidance ? 'GUIDANCE_OK' : 'GUIDANCE_MISSING'}` }), oaiChunk({}, 'stop'), 'data: [DONE]\n\n']);
        }
        if (nTool === 0) return sse(res, [oaiChunk({ content: 'Önce sayfaya bakıyorum. ' }), ...oaiToolCalls([{ name: 'read_page', args: { filter: 'interactive' } }])]);
        if (nTool === 1) {
          const ad = refOf(tt, /textbox "Ad"[^\[]*\[ref=(e\d+)\]/);
          const btn = refOf(tt, /button "Artır"[^\[]*\[ref=(e\d+)\]/);
          const sel = refOf(tt, /combobox[^\[]*\[ref=(e\d+)\]/);
          const cb = refOf(tt, /checkbox[^\[]*\[ref=(e\d+)\]/);
          log.push({ refs: { ad, btn, sel, cb }, tree: tt.slice(0, 1500) });
          return sse(
            res,
            oaiToolCalls([
              { name: 'type', args: { ref: ad, text: 'Ada' } },
              { name: 'click', args: { ref: btn } },
              { name: 'form_input', args: { ref: sel, value: 'Ankara' } },
              { name: 'form_input', args: { ref: cb, value: true } },
            ]),
          );
        }
        if (nTool === 5)
          return sse(res, oaiToolCalls([{ name: 'javascript', args: { code: 'JSON.stringify({ad: ad.value, sayac: c.textContent, sehir: sehir.value, ok: ok.checked})' } }, { name: 'screenshot', args: {} }]));
        log.push({ final: tt.slice(-800) });
        return sse(res, [oaiChunk({ content: 'Tamamlandı: **form dolduruldu**.\n\n| alan | değer |\n|---|---|\n| ad | Ada |' }), oaiChunk({}, 'stop'), 'data: [DONE]\n\n']);
      }
      if (req.url === '/anthropic/v1/messages') {
        const b = JSON.parse(body);
        const toolResults = b.messages.filter((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_result'));
        const asst = b.messages.filter((m) => m.role === 'assistant');
        const thinkingReplayed = asst.every((m) => m.content.some((c) => c.type === 'thinking' && c.signature === 'sig-abc'));
        log.push({
          api: 'anthropic',
          n: toolResults.length,
          thinkingReplayed,
          thinkingParam: b.thinking,
          eager: b.tools && b.tools[0] && b.tools[0].eager_input_streaming,
          headerVersion: req.headers['anthropic-version'],
          browserAccess: req.headers['anthropic-dangerous-direct-browser-access'],
          cache: b.cache_control,
          temperature: b.temperature,
        });
        if (asst.length && !thinkingReplayed) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { message: 'thinking block not replayed' } }));
        }
        const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
        const start = [
          ev('message_start', { message: { usage: { input_tokens: 100, cache_read_input_tokens: 50 } } }),
          ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
          ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Sayfayı incelemeliyim.' } }),
          ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } }),
          ev('content_block_stop', { index: 0 }),
        ];
        if (toolResults.length === 0) {
          const args = JSON.stringify({ query: 'Artır' });
          return sse(res, [
            ...start,
            ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
            ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Butonu arıyorum.' } }),
            ev('content_block_stop', { index: 1 }),
            ev('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'find', input: {} } }),
            ev('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: args.slice(0, 5) } }),
            ev('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: args.slice(5) } }),
            ev('content_block_stop', { index: 2 }),
            ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }),
            ev('message_stop', {}),
          ]);
        }
        if (toolResults.length === 1) {
          const txt = toolResults[0].content.find((c) => c.type === 'tool_result').content.map((c) => c.text).join('\n');
          const ref = refOf(txt, /button "Artır"[^\[]*\[ref=(e\d+)\]/);
          log.push({ anthropicFind: txt.slice(0, 400), ref });
          return sse(res, [
            ...start,
            ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_2', name: 'click', input: {} } }),
            ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ ref }) } }),
            ev('content_block_stop', { index: 1 }),
            ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }),
            ev('message_stop', {}),
          ]);
        }
        return sse(res, [
          ...start,
          ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
          ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Anthropic akışı tamam.' } }),
          ev('content_block_stop', { index: 1 }),
          ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }),
          ev('message_stop', {}),
        ]);
      }
      res.writeHead(404);
      res.end();
    });
  })
  .listen(18999, '127.0.0.1', () => console.log('mock on 18999'));

const crossOriginServer = http
  .createServer((req, res) => {
    const urlPath = req.url.split('?')[0];
    if (ROUTES_18998[urlPath]) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(ROUTES_18998[urlPath]);
    }
    res.writeHead(404);
    res.end();
  })
  .listen(18998, '127.0.0.1', () => console.log('mock cross-origin on 18998'));

process.on('SIGTERM', () => {
  primaryServer.close();
  crossOriginServer.close();
  process.exit(0);
});
