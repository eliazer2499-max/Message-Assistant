// 1.1.50: user guest browser + assistant can see/help (FLS: "Allow in admin
// to enable a browser users can use for them self. As well there assistant
// should be able to see that browser and help them if they ask. (Like a
// guest browser maybe?)"). Isolated per-person profile, live frame stream,
// tabs, tap/type/scroll, download/upload, admin switch + per-user override,
// max concurrent + idle close, private addresses blocked, assistant
// see/act with submit confirmation + Stop, monitor.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const HERE = path.dirname(new URL(import.meta.url).pathname);

// ---- fake public site (local, allowed only via MSA_ALLOW_LOCAL in tests) ----
const site = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const html = (body, headers = {}) => { res.writeHead(200, { 'Content-Type': 'text/html', ...headers }); res.end(`<!doctype html><title>Guest Test Site</title><body style="font-family:sans-serif;padding:30px">${body}</body>`); };
  if (url.pathname === '/') return html(`<h1>Guest Test Home</h1><p>Welcome to the test page.</p>
    <label>Your name <input id="nm" placeholder="type name"></label>
    <button id="hello" onclick="document.getElementById('out').textContent='Hello '+document.getElementById('nm').value">Say hello</button>
    <button id="pay" onclick="document.getElementById('out').textContent='PAID'">Pay now</button>
    <a href="/second">Second page</a> <a href="/dl" download="hello.txt">Download hello</a>
    <label>Upload <input type="file" id="up" onchange="document.getElementById('out').textContent='Uploaded '+this.files[0].name"></label>
    <p id="out"></p><div style="height:2000px"></div><p id="bottom">Bottom marker</p>`);
  if (url.pathname === '/second') return html('<h1>Second page here</h1>');
  if (url.pathname === '/set') return html('<h1>Cookie set</h1>', { 'Set-Cookie': `who=${encodeURIComponent(url.searchParams.get('name') || '')}; Path=/` });
  if (url.pathname === '/who') {
    const m = /(?:^|;\s*)who=([^;]*)/.exec(req.headers.cookie || '');
    return html(`<h1>Who: ${m ? decodeURIComponent(m[1]) : 'nobody'}</h1>`);
  }
  if (url.pathname === '/dl') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="hello.txt"' }); return res.end('hello download'); }
  res.writeHead(404); res.end('no');
});
await new Promise(r => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}`;

setupEnv('v166', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550166', MSA_ALLOW_LOCAL: '1' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const portal = await import('../src/portal.js');
const GB = await import('../src/guestbrowser.js');
const tools = await import('../src/tools/index.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.50');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); site.close(); });

const approved = (phone, name) => users.approve(users.arrive({ phone, name, text: 'hi' }).user.id);
const ua = approved('+17185550661', 'Ay'), ub = approved('+17185550662', 'Bee');
auth.setPassword('admin-pass-166', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-166' });
function userClient(user) {
  const s = portal.openSession(user, '127.0.0.1', 'test'); let csrf = s.csrf;
  const c = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Cookie: 'msa_uid=' + s.id, 'X-CSRF-Token': csrf },
      body: body ? JSON.stringify(body) : undefined });
    const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
    if (data && data.csrf) csrf = data.csrf;
    return { status: r.status, data, headers: r.headers };
  };
  c.get = (p) => c('GET', p); c.post = (p, b = {}) => c('POST', p, b); c.session = s; return c;
}
const ca = userClient(ua), cb = userClient(ub);
const act = async (c, a) => (await c.post('/api/u/browser/act', a)).data.browser;

test('guest browser: open, navigate, tabs, frame, type/click/scroll, download, upload', { skip: !canRun && 'no Chromium rig' }, async () => {
  let st = (await ca.get('/api/u/browser?open=1')).data.browser;
  assert.equal(st.open, true); assert.equal(st.allowed, true);
  st = await act(ca, { type: 'open', url: SITE + '/' });
  assert.match(st.title, /Guest Test Site/);
  // live frame is a real JPEG
  const fr = await fetch(base + '/api/u/browser/frame', { headers: { Cookie: 'msa_uid=' + ca.session.id } });
  assert.equal(fr.status, 200); assert.match(fr.headers.get('content-type'), /image\/jpeg/);
  const buf = Buffer.from(await fr.arrayBuffer());
  assert.ok(buf.length > 2000 && buf[0] === 0xff && buf[1] === 0xd8, 'jpeg frame');
  // assistant sees text + screenshot; type + click through assistant act
  const see = await tools.execTool('guest_browser_see', {}, { userId: ua.id });
  assert.match(see.text, /Guest Test Home/);
  assert.match(see.elements, /Say hello/);
  assert.ok(see._see && see._see[0].kind === 'image', 'screenshot for vision');
  const nameEl = Number(/\[(\d+)\] box: type name/.exec(see.elements)[1]);
  const helloEl = Number(/\[(\d+)\] button: Say hello/.exec(see.elements)[1]);
  await tools.execTool('guest_browser_act', { action: 'type', element: nameEl, text: 'Ay' }, { userId: ua.id });
  const clicked = await tools.execTool('guest_browser_act', { action: 'click', element: helloEl }, { userId: ua.id });
  assert.match(clicked.text, /Hello Ay/);
  // submit-words click needs confirmation, then confirmed works
  const payEl = Number(/\[(\d+)\] button: Pay now/.exec(see.elements)[1]);
  const need = await tools.execTool('guest_browser_act', { action: 'click', element: payEl }, { userId: ua.id });
  assert.equal(need.needs_confirmation, true);
  assert.doesNotMatch(need.note || '', /PAID/);
  const paid = await tools.execTool('guest_browser_act', { action: 'click', element: payEl, confirmed: true }, { userId: ua.id });
  assert.match(paid.text, /PAID/);
  // user drives: scroll, new tab, tab switch, back
  st = await act(ca, { type: 'scroll', direction: 'down' });
  st = await act(ca, { type: 'new_tab', url: SITE + '/second' });
  assert.equal(st.tabs.length, 2); assert.match(st.url, /second/);
  const firstTab = st.tabs[0].id;
  st = await act(ca, { type: 'tab', id: firstTab });
  assert.match(st.url, new RegExp(SITE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/$'));
  // download lands in My stuff list
  const see2 = await tools.execTool('guest_browser_see', {}, { userId: ua.id });
  const dlEl = Number(/\[(\d+)\] link: Download hello/.exec(see2.elements)[1]);
  await tools.execTool('guest_browser_act', { action: 'click', element: dlEl }, { userId: ua.id });
  st = await until(async () => { const s = (await ca.get('/api/u/browser')).data.browser; return s.downloads.length ? s : null; }, 8000, 'download recorded');
  assert.equal(st.downloads[0].name, 'hello.txt');
  // upload through the page file box
  const up = await ca.post('/api/u/browser/upload', { name: 'note.txt', mime: 'text/plain', data: Buffer.from('hi file').toString('base64') });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  const see3 = await tools.execTool('guest_browser_see', {}, { userId: ua.id });
  assert.match(see3.text, /Uploaded note\.txt/);
  // Stop assistant halts the next assistant action
  await act(ca, { type: 'stop_assistant' });
  const stopped = await tools.execTool('guest_browser_act', { action: 'scroll' }, { userId: ua.id });
  assert.equal(stopped.stopped, true);
});

test('isolation: cookies per user, clear cookies, private addresses blocked', { skip: !canRun && 'no Chromium rig' }, async () => {
  await act(ca, { type: 'open', url: SITE + '/set?name=Alice' });
  let st = await act(ca, { type: 'open', url: SITE + '/who' });
  let see = await GB.assistantSee(ua.id, { screenshot: false });
  assert.match(see.text, /Who: Alice/);
  await cb.get('/api/u/browser?open=1');
  await act(cb, { type: 'open', url: SITE + '/who' });
  see = await GB.assistantSee(ub.id, { screenshot: false });
  assert.match(see.text, /Who: nobody/, 'other user sees no cookie');
  await act(ca, { type: 'clear_cookies' });
  await act(ca, { type: 'open', url: SITE + '/who' });
  see = await GB.assistantSee(ua.id, { screenshot: false });
  assert.match(see.text, /Who: nobody/, 'cleared');
  // private/localhost/file refused when local test allowance is off
  delete process.env.MSA_ALLOW_LOCAL;
  try {
    const r = await ca.post('/api/u/browser/act', { type: 'open', url: SITE + '/' });
    assert.ok(r.status >= 400 && /private/i.test(r.data.error || ''), JSON.stringify(r.data));
    const r2 = await ca.post('/api/u/browser/act', { type: 'open', url: 'file:///etc/passwd' });
    assert.ok(r2.status >= 400, JSON.stringify(r2.data));
    const r3 = await ca.post('/api/u/browser/act', { type: 'open', url: 'http://169.254.169.254/latest/meta-data/' });
    assert.ok(r3.status >= 400 && /private/i.test(r3.data.error || ''), JSON.stringify(r3.data));
  } finally { process.env.MSA_ALLOW_LOCAL = '1'; }
});

test('admin switch, per-user override, max concurrent, idle close, monitor', { skip: !canRun && 'no Chromium rig' }, async () => {
  // monitor shows who + domain
  const mon = (await adm.get('/api/monitor')).data;
  assert.ok(mon.tasks.guest_browser.open >= 1);
  assert.ok(mon.tasks.guest_browser.people.some(p => p.who === 'Ay'));
  // max concurrent = 1: a third person is refused plainly while A+B open... close B first
  await act(cb, { type: 'close' });
  await adm.post('/api/settings', { guest_browser_max: '1' });
  const uc = approved('+17185550663', 'Cee'); const cc = userClient(uc);
  const refused = await cc.get('/api/u/browser?open=1');
  assert.equal(refused.status, 429, JSON.stringify(refused.data));
  await adm.post('/api/settings', { guest_browser_max: '3' });
  // idle close
  GB._backdate(ua.id, 16 * 60000);
  await until(() => GB.stats().people.every(p => p.user_id !== ua.id), 6000, 'idle session closed');
  // per-user off override hides tab + refuses
  await adm.post('/api/users/' + ua.id, { guest_browser: 'off' });
  const me = (await ca.get('/api/u/me')).data;
  assert.equal(me.guest_browser_enabled, false);
  const no = await ca.get('/api/u/browser?open=1');
  assert.equal(no.status, 403);
  assert.ok(!tools.declarations(tools.TOOLS, users.userById(ua.id)).some(t => t.name === 'guest_browser_see'));
  await adm.post('/api/users/' + ua.id, { guest_browser: 'default' });
  // admin off closes sessions + hides; assistant task browser unaffected setting
  await ca.get('/api/u/browser?open=1');
  assert.ok(GB.stats().open >= 1);
  await adm.post('/api/settings', { guest_browser_enabled: '0' });
  assert.equal(GB.stats().open, 0, 'sessions closed on admin off');
  assert.equal((await ca.get('/api/u/me')).data.guest_browser_enabled, false);
  assert.equal(db.setting('browser_enabled'), '1', 'assistant task browser switch untouched');
  await adm.post('/api/settings', { guest_browser_enabled: '1' });
  const back = (await ca.get('/api/u/browser?open=1')).data.browser;
  assert.equal(back.open, true);
});

test('UI in real Chromium: Browser tab phone + desktop, admin switch (screenshots)', { skip: !canRun && 'no Chromium rig' }, async () => {
  await act(ca, { type: 'open', url: SITE + '/' });
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    for (const [name, viewport] of [['browser-tab-phone.png', { width: 420, height: 900 }], ['browser-tab-desktop.png', { width: 1280, height: 900 }]]) {
      const ctx = await browser.newContext({ viewport });
      await ctx.addCookies([{ name: 'msa_uid', value: ca.session.id, url: base }]);
      const page = await ctx.newPage();
      await page.goto(base + '/me#browser');
      await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
      await page.click('#meNav button[data-v="browser"]');
      await page.waitForSelector('#v-browser:not(.hidden)', { timeout: 15000 });
      await page.waitForFunction(() => { const i = document.querySelector('#gbScreen'); return i && i.src.startsWith('blob:') && i.naturalWidth > 100; }, null, { timeout: 20000 });
      const text = await page.locator('#v-browser').innerText();
      assert.match(text, /Ask assistant about this page/);
      assert.match(text, /Clear cookies/);
      await page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
      await ctx.close();
    }
    // admin settings switch
    const actx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const admState = adm.state();
    await actx.addCookies([{ name: 'msa_sid', value: admState.cookie.split('=')[1], url: base }]);
    const apage = await actx.newPage();
    await apage.goto(base + '/admin');
    await apage.waitForTimeout(2500);
    const bodyText = await apage.locator('body').innerText();
    assert.ok(bodyText.length > 100, 'admin page loaded');
    // open Settings → Assistant if nav present
    const setBtn = apage.locator('[data-view="settings"], [data-tile="settings"]').first();
    if (await setBtn.count()) { await setBtn.click().catch(() => {}); await apage.waitForTimeout(800); }
    const asst = apage.locator('[data-setpage="setForm"]').first();
    if (await asst.count()) { await asst.click().catch(() => {}); await apage.waitForTimeout(800); }
    const gb = apage.locator('input[data-s="guest_browser_enabled"]');
    if (await gb.count()) {
      await gb.scrollIntoViewIfNeeded();
      assert.equal(await gb.isChecked(), true);
      await apage.screenshot({ path: path.join(SHOTS, 'admin-guest-browser-phone.png'), fullPage: true });
    }
  } finally { await browser.close(); }
});
