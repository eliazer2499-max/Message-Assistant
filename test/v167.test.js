// 1.1.51: guest browser mobile size + start page + multi-user proof (FLS:
// "The browser is amazing. Can a few users use the browser at once? And its
// to small on mobile, and before start add something like type your address
// above or so, so its not plain white").
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const HERE = path.dirname(new URL(import.meta.url).pathname);

const site = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const html = (body, headers = {}) => { res.writeHead(200, { 'Content-Type': 'text/html', ...headers }); res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mobile Test Site</title><body style="font-family:sans-serif;margin:0;padding:16px">
    <style>@media (max-width:700px){#layout:after{content:"MOBILE-LAYOUT"} h1{font-size:34px}} @media (min-width:701px){#layout:after{content:"DESKTOP-LAYOUT"}}</style>${body}
    <script>document.getElementById('size').textContent = innerWidth + 'x' + innerHeight + ' touch=' + ('ontouchstart' in window); var l=document.getElementById('layout'); if(l) l.textContent = matchMedia('(max-width:700px)').matches ? 'MOBILE-LAYOUT' : 'DESKTOP-LAYOUT';</script></body>`); };
  if (url.pathname === '/') return html(`<h1>Big readable heading</h1><p id="layout"></p><p id="size"></p>
    <button id="tap" style="width:100%;height:90px;font-size:24px" onclick="document.getElementById('out').textContent='TAPPED-EXACT'">Tap me</button><p id="out"></p>`);
  if (url.pathname === '/set') return html('<h1>Cookie set</h1><p id="size"></p>', { 'Set-Cookie': `who=${encodeURIComponent(url.searchParams.get('name') || '')}; Path=/` });
  if (url.pathname === '/who') {
    const m = /(?:^|;\s*)who=([^;]*)/.exec(req.headers.cookie || '');
    return html(`<h1>Who: ${m ? decodeURIComponent(m[1]) : 'nobody'}</h1><p id="size"></p>`);
  }
  res.writeHead(404); res.end('no');
});
await new Promise(r => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}`;

setupEnv('v167', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550167', MSA_ALLOW_LOCAL: '1' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const portal = await import('../src/portal.js');
const GB = await import('../src/guestbrowser.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.51');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); site.close(); });

const approved = (phone, name) => users.approve(users.arrive({ phone, name, text: 'hi' }).user.id);
auth.setPassword('admin-pass-167', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-167' });
function userClient(user) {
  const s = portal.openSession(user, '127.0.0.1', 'test'); let csrf = s.csrf;
  const c = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Cookie: 'msa_uid=' + s.id, 'X-CSRF-Token': csrf },
      body: body ? JSON.stringify(body) : undefined });
    const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
    if (data && data.csrf) csrf = data.csrf;
    return { status: r.status, data };
  };
  c.get = (p) => c('GET', p); c.post = (p, b = {}) => c('POST', p, b); c.session = s; return c;
}
const act = async (c, a) => (await c.post('/api/u/browser/act', a)).data.browser;

test('normalizeDevice: phone gets phone viewport, desktop keeps desktop', () => {
  assert.deepEqual(GB.normalizeDevice({ width: 390, height: 844, mobile: true }), { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
  assert.equal(GB.normalizeDevice({ width: 420, height: 900 }).mobile, true);
  assert.equal(GB.normalizeDevice({ width: 1280, height: 900 }).mobile, false);
  assert.equal(GB.normalizeDevice({}).width, 1100);
});

const ua = approved('+17185550761', 'Mob'), ub = approved('+17185550762', 'Bee'), uc = approved('+17185550763', 'Cee');
const ca = userClient(ua), cb = userClient(ub), cc = userClient(uc);

test('mobile: start page first, mobile layout, exact tap, recents, new tab = start', { skip: !canRun && 'no Chromium rig' }, async () => {
  let st = (await ca.get('/api/u/browser?open=1&w=390&h=844&mobile=1')).data.browser;
  assert.equal(st.is_start, true, 'opens on start page, not plain white');
  assert.equal(st.mobile, true);
  assert.equal(st.viewport.width, 390);
  assert.ok(st.viewport.height >= 700, 'tall phone viewport ' + JSON.stringify(st.viewport));
  let see = await GB.assistantSee(ua.id, { screenshot: false });
  assert.match(see.text, /Type your address above/);
  // open the test site: it must render its MOBILE layout at 390 wide
  st = await act(ca, { type: 'open', url: SITE + '/' });
  assert.equal(st.is_start, false);
  see = await GB.assistantSee(ua.id, { screenshot: false });
  assert.match(see.text, /MOBILE-LAYOUT/);
  assert.match(see.text, /390x/);
  assert.ok(st.recents.some(r => r.url === SITE + '/'), 'recent site stored');
  // exact tap after mobile scaling: button centre from element box via see is
  // not exposed, so tap where the button is (full-width, below heading) and
  // scan a few y points until the page reports the tap — each tap is a real
  // forwarded touch at scaled coordinates.
  let tapped = false;
  for (const y of [180, 210, 240, 270, 300, 150]) {
    await act(ca, { type: 'click', x: 195, y });
    see = await GB.assistantSee(ua.id, { screenshot: false });
    if (/TAPPED-EXACT/.test(see.text)) { tapped = true; break; }
  }
  assert.ok(tapped, 'tap landed on the button at mobile scale');
  // zoom is per-session and keeps mobile ratio
  st = await act(ca, { type: 'zoom', width: 320 });
  assert.equal(st.viewport.width, 320);
  st = await act(ca, { type: 'resize', device: { width: 390, height: 844, mobile: true } });
  assert.equal(st.viewport.width, 390);
  // new tab = start page with recents; home returns to start; clear recents
  st = await act(ca, { type: 'new_tab' });
  assert.equal(st.is_start, true);
  assert.ok(st.recents.length >= 1);
  st = await act(ca, { type: 'clear_recents' });
  assert.equal(st.recents.length, 0);
  // search words in address bar become a search (cleanUrl), never "not a
  // web address"; live search engine may be unreachable in the test rig
  const B = await import('../src/browser.js');
  assert.match(B.cleanUrl('sunrise jerusalem'), /duckduckgo\.com.*sunrise/);
  const searchTry = await ca.post('/api/u/browser/act', { type: 'open', url: 'sunrise jerusalem' });
  if (searchTry.status === 200) assert.match(searchTry.data.browser.url, /duckduckgo\.com/);
  else assert.doesNotMatch(searchTry.data.error || '', /not a web address/);
});

test('three users at once: concurrent, isolated, monitor shows all, 4th friendly-full', { skip: !canRun && 'no Chromium rig' }, async () => {
  await act(ca, { type: 'close' });
  // open all three at the same time (interleaved actions + frames)
  const [sa, sb, sc] = await Promise.all([
    ca.get('/api/u/browser?open=1&w=390&h=844&mobile=1'),
    cb.get('/api/u/browser?open=1&w=1280&h=900'),
    cc.get('/api/u/browser?open=1&w=390&h=780&mobile=1'),
  ]);
  assert.equal(sa.data.browser.mobile, true);
  assert.equal(sb.data.browser.mobile, false, 'desktop user keeps desktop viewport');
  assert.ok(sb.data.browser.viewport.width >= 800);
  assert.equal(sc.data.browser.mobile, true);
  await Promise.all([
    act(ca, { type: 'open', url: SITE + '/set?name=Alice' }),
    act(cb, { type: 'open', url: SITE + '/set?name=Bob' }),
    act(cc, { type: 'open', url: SITE + '/' }),
  ]);
  await Promise.all([act(ca, { type: 'open', url: SITE + '/who' }), act(cb, { type: 'open', url: SITE + '/who' })]);
  const [seeA, seeB, seeC] = await Promise.all([
    GB.assistantSee(ua.id, { screenshot: false }), GB.assistantSee(ub.id, { screenshot: false }), GB.assistantSee(uc.id, { screenshot: false })]);
  assert.match(seeA.text, /Who: Alice/);
  assert.match(seeB.text, /Who: Bob/, 'cookies isolated while concurrent');
  assert.match(seeC.text, /MOBILE-LAYOUT/);
  // frames for all three at once
  const frames = await Promise.all([ca, cb, cc].map(c => fetch(base + '/api/u/browser/frame', { headers: { Cookie: 'msa_uid=' + c.session.id } })));
  for (const f of frames) { assert.equal(f.status, 200); assert.ok((await f.arrayBuffer()).byteLength > 1000); }
  // monitor shows all three
  const mon = (await adm.get('/api/monitor')).data;
  assert.equal(mon.tasks.guest_browser.open, 3);
  assert.equal(mon.tasks.guest_browser.max, 3);
  assert.equal(mon.tasks.guest_browser.people.length, 3);
  // a fourth is refused plainly (default max 3)
  const ud = approved('+17185550764', 'Dee'); const cd = userClient(ud);
  const refused = await cd.get('/api/u/browser?open=1&w=390&h=844&mobile=1');
  assert.equal(refused.status, 429);
  assert.match(refused.data.error, /in use right now/);
  // zoom on A does not change B (shared-VIEW bug fixed)
  await act(ca, { type: 'zoom', width: 320 });
  const stb = (await cb.get('/api/u/browser')).data.browser;
  assert.ok(stb.viewport.width >= 800, 'B viewport untouched by A zoom: ' + stb.viewport.width);
});

test('UI: mobile start + big mobile page + desktop screenshots', { skip: !canRun && 'no Chromium rig' }, async () => {
  await act(cb, { type: 'close' }); await act(cc, { type: 'close' });
  await act(ca, { type: 'resize', device: { width: 390, height: 844, mobile: true } });
  await act(ca, { type: 'open', url: SITE + '/' });   // makes a recent
  await act(ca, { type: 'start' });
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 }, hasTouch: true, isMobile: true });
    await ctx.addCookies([{ name: 'msa_uid', value: ca.session.id, url: base }]);
    const page = await ctx.newPage();
    await page.goto(base + '/me#browser');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await page.click('#meNav button[data-v="browser"]');
    await page.waitForSelector('#gbStart:not(.hidden)', { timeout: 20000 });
    let text = await page.locator('#v-browser').innerText();
    assert.match(text, /Type your address above/);
    assert.match(text, /Recent sites/);
    assert.match(text, /YouTube/);
    const startBox = await page.locator('.gbscreenwrap').boundingBox();
    const dbg = await page.evaluate(() => { const o = {}; for (const sel of ['header','.meside','#v-browser','.browserpage','.gbcard','.gbtabs','.gbaddr','.gbscreenwrap','.gbtools','#gbTypeForm','#gbAskCard']) { const e = document.querySelector(sel); const r = e && e.getBoundingClientRect(); o[sel] = r ? Math.round(r.height) + '@' + Math.round(r.top) : 'none'; } o.inner = innerWidth + 'x' + innerHeight; return o; });
    assert.ok(startBox.height > 380, 'screen area is big on mobile: ' + startBox.height + ' ' + JSON.stringify(dbg));
    assert.ok(startBox.width > 380, 'screen area full width: ' + startBox.width);
    await page.screenshot({ path: path.join(SHOTS, 'browser-start-mobile.png') });
    // open the site through the address bar: big mobile page
    await page.fill('#gbAddr', SITE + '/');
    await page.click('#gbGo');
    await page.waitForFunction(() => document.querySelector('#gbStart').classList.contains('hidden'), null, { timeout: 20000 });
    await page.waitForFunction(() => { const i = document.querySelector('#gbScreen'); return i && i.src.startsWith('blob:') && i.naturalWidth > 100; }, null, { timeout: 20000 });
    await sleep(900);
    const imgBox = await page.locator('#gbScreen').boundingBox();
    assert.ok(imgBox.height > 380 && imgBox.width > 380, 'page image big: ' + JSON.stringify(imgBox));
    await page.screenshot({ path: path.join(SHOTS, 'browser-page-mobile.png') });
    await ctx.close();
    // desktop
    const dctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await dctx.addCookies([{ name: 'msa_uid', value: ca.session.id, url: base }]);
    const dpage = await dctx.newPage();
    await dpage.goto(base + '/me#browser');
    await dpage.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await dpage.click('#meNav button[data-v="browser"]');
    await dpage.waitForFunction(() => { const i = document.querySelector('#gbScreen'); return i && i.src.startsWith('blob:') && i.naturalWidth > 100; }, null, { timeout: 20000 });
    await sleep(700);
    await dpage.screenshot({ path: path.join(SHOTS, 'browser-page-desktop.png') });
    await dctx.close();
  } finally { await browser.close(); }
});
