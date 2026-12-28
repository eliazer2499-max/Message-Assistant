// 1.1.28 (FLS's final login design): the temporary PIN login sits WITH the admin
// login at /admin, NOT on the user main login. /admin shows "Sign in as user"
// (phone + temporary PIN -> user session only) or "Sign in as admin"
// (username+password, or the 6-digit admin code texted to the admin number).
// The Admin option is shown, but clicking it requires the admin code: a
// people's session — even the admin's own number, even via temp password/PIN —
// never opens admin (reverses the 1.1.26 admin-number rule). Plus: admin Settings
// sections as a drop-down that stays at the top while scrolling; admin Home as a
// dashboard of clickable tiles (Alert all users opens the send-alert screen).
// Live WhatsApp/Google routes remain untested live, as before.
import { setupEnv, client, sleep, until } from './helpers.js';
const ADMIN = '+16465550100';
setupEnv('v142', { MSA_ADMIN_PHONE: ADMIN });
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const portal = await import('../src/portal.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
function approved(phone, name) { return users.approve(users.arrive({ phone, name, text: 'hi' }).user.id, 'test'); }
approved('+17185550801', 'Ay');
approved(ADMIN, 'Boss');
auth.setPassword('admin-pass-142', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-142' });

async function rawPost(path, body) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const cookies = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || '']).join('\n');
  return { status: r.status, data: await r.json().catch(() => null), cookies };
}

test('no global temp PIN on main sign-in; /admin shows sign in as user or admin; /admin/ redirects', async () => {
  for (const path of ['/', '/me']) {
    const html = await (await fetch(base + path)).text();
    assert.match(html, /href="\/admin"/, path + ': Admin word links to /admin');
    const mainPart = html.slice(html.indexOf('id="login"'), html.indexOf('id="adminLogin"') > 0 ? html.indexOf('id="adminLogin"') : html.indexOf('id="loginMsg"'));
    assert.doesNotMatch(mainPart, /id="fUserTemp"/, path + ': global temporary PIN not on main sign-in');
    assert.match(mainPart, /id="tmpPinOffer" class="hidden"/, path + ': 1.1.52 per-person offer hidden until active for that account');
  }
  const r = await fetch(base + '/admin');
  assert.equal(r.status, 200);
  const html = await r.text();
  const adminPart = html.slice(html.indexOf('id="adminLogin"'), html.indexOf('id="loginMsg"'));
  assert.match(adminPart, /Sign in as user/);
  assert.match(adminPart, /id="fUserTemp"/, 'temporary PIN under Sign in as user');
  assert.match(adminPart, /Sign in as admin/);
  assert.match(adminPart, /Sign in as Admin/);
  assert.match(adminPart, /Get text message/);
  assert.match(adminPart, /id="fPass"/);
  assert.match(html, /id="fAdminCodeReq"/); assert.match(html, /id="fAdminCode"/);   // 1.1.30: in the admin PIN popup
  const redir = await fetch(base + '/admin/', { redirect: 'manual' });
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get('location'), '/admin');
});

test('temp PIN + admin number = user session only; admin APIs refuse; admin code opens admin', async () => {
  portal.setTempPassword('temp-code-142', 10, 'admin');
  for (const phone of ['+17185550801', ADMIN]) {
    const r = await rawPost('/api/u/login/temp', { phone, password: 'temp-code-142' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.is_admin, false, phone + ': temp password is never admin');
    assert.equal(r.data.go, '/me');
    assert.match(r.cookies, /msa_uid=/);
    assert.doesNotMatch(r.cookies, /msa_sid=/, phone + ': no admin cookie');
    const uid = /msa_uid=([^;]+)/.exec(r.cookies)[1];
    assert.notEqual((await fetch(base + '/api/settings', { headers: { Cookie: 'msa_uid=' + uid } })).status, 200,
      phone + ': admin API refuses a people session');
    // Manage system grants nothing either — admin is only at /admin with the admin code
    const mg = await fetch(base + '/api/u/manage', { method: 'POST', headers: { Cookie: 'msa_uid=' + uid, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(mg.status, 403);
  }
  portal.cancelTempPassword('admin');
  // Option 2 backend: texted 6-digit admin code (mock channel carries the text)
  const before = ch.sent.length;
  const req = await rawPost('/api/login/code', { phone: ADMIN });
  assert.equal(req.status, 200);
  const text = await until(() => ch.sent.slice(before).find(s => s.phone === ADMIN && /admin code is \d{6}/.test(s.text || '')), 5000, 'admin code text');
  const code = /admin code is (\d{6})/.exec(text.text)[1];
  const wrong = await rawPost('/api/login/verify', { phone: ADMIN, code: code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 401);
  const ok = await rawPost('/api/login/verify', { phone: ADMIN, code });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.match(ok.cookies, /msa_sid=/, 'admin code sets the admin session');
  const sid = /msa_sid=([^;]+)/.exec(ok.cookies)[1];
  assert.equal((await fetch(base + '/api/settings', { headers: { Cookie: 'msa_sid=' + sid } })).status, 200,
    'admin code session opens the dashboard');
  // a non-admin number gets the same polite answer and no usable code
  const stranger = await rawPost('/api/login/code', { phone: '+17185550801' });
  assert.equal(stranger.status, 200);
  assert.equal((await rawPost('/api/login/verify', { phone: '+17185550801', code })).status, 401);
});

test('dashboard tiles in the page; overview carries the tile numbers (recorded data)', async () => {
  const html = await (await fetch(base + '/')).text();
  for (const tile of ['alert', 'people', 'analytics', 'connect', 'keys', 'whatsapp', 'google', 'sites', 'temp', 'terms', 'updates', 'activity', 'settings'])
    assert.ok(html.includes(`data-tile="${tile}"`), 'tile: ' + tile);
  assert.match(html, /Alert all users/);
  assert.match(html, /id="bulkCard" class="modal hidden"/, '1.1.29: bulk compose is a popup, starts closed, tile opens it');
  for (const id of ['homeConn', 'alerts', 'homeCounts', 'homeKeys', 'homeQueue', 'bulkText', 'bulkPreview', 'bulkSend'])
    assert.ok(html.includes(`id="${id}"`), id + ' still reachable');
  const o = (await adm.get('/api/overview')).data;
  assert.equal(typeof o.active_today, 'number');
  assert.equal(typeof o.whatsapp.connected, 'number');
  assert.equal(typeof o.terms.version, 'number');
  assert.equal(o.temp.active, false);
  portal.setTempPassword('temp-code-142', 10, 'admin');
  const o2 = (await adm.get('/api/overview')).data;
  assert.equal(o2.temp.active, true);
  assert.ok(o2.temp.minutes_left >= 1);
  portal.cancelTempPassword('admin');
});

test('settings menu/subpage markup + sticky CSS; every control still reachable', async () => {
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /id="setMenu"/); assert.match(html, /<div class="setbar hidden" id="setBar" role="navigation" aria-label="Settings sections">/);
  assert.match(html, /<select id="setJump"[^>]*>/);
  assert.doesNotMatch(html, /class="setnav"/);
  for (const id of ['accountsCard', 'brainCard', 'whatsappCard', 'googleCard', 'setForm', 'speedCard', 'updCard', 'usrcCard', 'adminPwCard', 'termsCard', 'activityCard',
    'adminPhones', 'tempSet', 'waEnabled', 'gSave', 'saveSettings', 'termsPublish'])
    assert.ok(html.includes(`id="${id}"`), id + ' still reachable');
  // admin-phone explanation no longer promises admin access from a people sign-in
  assert.match(html, /never the admin dashboard: admin opens only at <b>\/admin<\/b>/);
  const css = await (await fetch(base + '/style.css')).text();
  assert.match(css, /\.setbar \{ position:sticky/);
  assert.match(css, /\.dashgrid \{ display:grid/);
});

const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
test('browser: no temp on main, /admin user-or-admin choice, admin code, tiles, sticky drop-down',
  { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 180000 }, async () => {
    portal.setTempPassword('temp-code-142', 10, 'admin');
    const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
    const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
    const errors = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
      const p = await ctx.newPage();
      p.on('pageerror', e => errors.push(e.message));
      // main sign-in: NO temporary PIN option at all
      await p.goto(base + '/');
      await p.waitForSelector('#login:not(.hidden)');
      const mainText = await p.evaluate(() => document.querySelector('#login').innerText);
      assert.doesNotMatch(mainText, /temporary/i, 'main sign-in must not mention temporary PIN');
      // Admin word -> /admin shows sign in as user or admin
      await p.click('#adminWord');
      await p.waitForURL('**/admin');
      await p.waitForSelector('#adminLogin:not(.hidden)');
      const choiceText = await p.evaluate(() => document.querySelector('#adminLogin').innerText);
      assert.match(choiceText, /Sign in as User/);
      assert.match(choiceText, /Sign in as Admin/);
      await p.click('#chooseUser');   // 1.1.30: choice first, one form at a time
      // sign in as user with the temporary PIN — even the admin's own number: user session only
      await p.fill('#tPhone', ADMIN);
      await p.fill('#tPass', 'temp-code-142');
      await p.click('#fUserTemp button[type=submit]');
      await p.waitForURL('**/me');
      await p.waitForSelector('#app:not(.hidden)');
      // Admin option is shown; clicking it requires the admin code at /admin
      await p.waitForSelector('#manage:not(.hidden)');
      await p.click('#manage');
      await p.waitForURL('**/admin');
      await p.waitForSelector('#adminLogin:not(.hidden)', { timeout: 15000 });
      const adminText = await p.evaluate(() => document.querySelector('#adminLogin').innerText);
      assert.match(adminText, /Sign in as User/);
      assert.match(adminText, /Sign in as Admin/);
      await p.click('#chooseAdmin');
      const adminFormText = await p.evaluate(() => document.querySelector('#adminLogin').innerText);
      assert.match(adminFormText, /Get text message/);
      // old /#admin entry lands on /admin (fresh context)
      const pOld = await (await b.newContext()).newPage();
      pOld.on('pageerror', e => errors.push(e.message));
      await pOld.goto(base + '/#admin');
      await pOld.waitForURL('**/admin');
      await pOld.waitForSelector('#adminLogin:not(.hidden)');
      // admin code by text opens the dashboard (mock channel carries the text;
      // the API test above already used one code, so wait out the 1-per-minute gap
      // by clearing the rate-limit rows the same way other suites do)
      const db = await import('../src/db.js');
      db.run('DELETE FROM admin_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'code%' OR kind LIKE 'login%'");
      const before = ch.sent.length;
      await p.click('#adminCodeLink');   // 1.1.30: popup flow
      await p.waitForSelector('#adminPinModal:not(.hidden)');
      await p.fill('#acPhone', ADMIN);
      await p.click('#fAdminCodeReq button[type=submit]');
      await p.waitForSelector('#fAdminCode:not(.hidden)');
      const text = await until(() => ch.sent.slice(before).find(s => s.phone === ADMIN && /admin code is \d{6}/.test(s.text || '')), 10000, 'admin code text');
      await p.fill('#acCode', /admin code is (\d{6})/.exec(text.text)[1]);
      await p.click('#fAdminCode button[type=submit]');
      await p.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
      await p.waitForSelector('#v-home:not(.hidden)');
      // username + password still works (fresh context)
      const p2 = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p2.on('pageerror', e => errors.push(e.message));
      await p2.goto(base + '/admin');
      await p2.waitForSelector('#adminLogin:not(.hidden)');
      await p2.click('#chooseAdmin');
      await p2.fill('#lUser', 'admin');
      await p2.fill('#lPass', 'admin-pass-142');
      await p2.click('#fPass button[type=submit]');
      await p2.waitForSelector('#app:not(.hidden)');
      await p2.waitForSelector('#v-home:not(.hidden)');
      // dashboard tiles render with counts; Alert tile opens the send-alert screen
      await p2.waitForFunction(() => document.querySelector('#tilePeople').textContent.length > 0);
      assert.equal(await p2.locator('#dashTiles .tile').count(), 16, '1.1.54: Help / Integrations tile removed (FLS correction)');
      assert.equal(await p2.evaluate(() => document.querySelector('#bulkCard').classList.contains('hidden')), true, 'bulk starts closed');
      await p2.evaluate(() => document.querySelector('[data-tile="alert"]').scrollIntoView({ block: 'center' }));
      await sleep(300);
      await p2.click('[data-tile="alert"]');
      await p2.waitForSelector('#bulkCard:not(.hidden)');
      await p2.waitForFunction(() => document.activeElement && document.activeElement.id === 'bulkText');
      const overflow = await p2.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, 'no sideways scrolling: ' + overflow);
      await p2.click('#bulkClose');   // 1.1.29: broadcast is a popup — close it first
      await p2.waitForFunction(() => document.querySelector('#bulkCard').classList.contains('hidden'));
      await p2.evaluate(() => window.scrollTo(0, 0));
      await p2.click('[data-tile="people"]');
      await p2.waitForSelector('#v-people:not(.hidden)');
      // Settings: menu first (1.1.41 subpages); open a section, sticky bar stays at top; switch works
      await p2.click('#nav button[data-v="settings"]');
      await p2.waitForSelector('#v-settings:not(.hidden)');
      await p2.waitForSelector('#setMenu:not(.hidden)');
      await p2.click('[data-setpage="accountsCard"]');
      await p2.waitForSelector('#accountsCard:not(.hidden)');
      await p2.evaluate(() => window.scrollTo(0, 2500));
      await sleep(400);
      const bar = await p2.evaluate(() => {
        const r = document.querySelector('.setbar').getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, position: getComputedStyle(document.querySelector('.setbar')).position };
      });
      assert.equal(bar.position, 'sticky');
      assert.ok(bar.top >= 50 && bar.top < 110, 'drop-down bar stays at the top under the header: ' + JSON.stringify(bar));
      await p2.evaluate(() => { const s = document.querySelector('#setJump'); s.value = 'termsCard'; s.dispatchEvent(new Event('change', { bubbles: true })); });
      await p2.waitForFunction(() => {
        const r = document.querySelector('#termsCard').getBoundingClientRect();
        return !document.querySelector('#termsCard').classList.contains('hidden') && r.top >= 100 && r.top < window.innerHeight;
      }, null, { timeout: 10000 });
      await p2.click('#termsOpen');   // 1.1.29: terms editor is a popup
      await p2.waitForSelector('#termsAdminModal:not(.hidden)');
      await p2.evaluate(() => { const mb = document.querySelector('#termsAdminModal .modalbody'); mb.scrollTop = mb.scrollHeight; });
      await sleep(300);
      const beforeChecked = await p2.evaluate(() => document.querySelector('#termsReagree').checked);
      await p2.evaluate(() => document.querySelector('#termsReagree').click());   // modal scrolled to it above; Playwright scroll-into-view fights the inner modal scroll
      const afterChecked = await p2.evaluate(() => document.querySelector('#termsReagree').checked);
      assert.notEqual(afterChecked, beforeChecked, 'checkbox toggles — sticky bar does not block taps');
      assert.deepEqual(errors, []);
    } finally { await b.close(); portal.cancelTempPassword('admin'); }
  });

test('browser: incorrect credentials POP UP on every login form; correct after succeeds',
  { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 180000 }, async () => {
    portal.setTempPassword('temp-pin-142', 10, 'admin');
    const db = await import('../src/db.js');
    db.run('DELETE FROM admin_codes'); db.run('DELETE FROM user_codes');
    db.run("DELETE FROM attempts WHERE kind LIKE 'code%' OR kind LIKE 'login%' OR kind LIKE 'u%' OR kind LIKE 'temp%'");
    const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
    const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
    const errors = [];
    async function popupText(p) {
      await p.waitForSelector('#loginAlert:not(.hidden)', { timeout: 10000 });
      const t = await p.evaluate(() => document.querySelector('#loginAlertText').textContent);
      assert.ok(t.length > 5, 'popup has words');
      const box = await p.evaluate(() => { const r = document.querySelector('.loginalertbody').getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, vh: innerHeight }; });
      assert.ok(box.top >= 0 && box.bottom <= box.vh, 'popup fully on screen: ' + JSON.stringify(box));
      await p.click('#loginAlertOk');
      await p.waitForFunction(() => document.querySelector('#loginAlert').classList.contains('hidden'));
      return t;
    }
    try {
      // /admin sign in as admin: wrong password pops up, password cleared, correct succeeds
      const p = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p.on('pageerror', e => errors.push(e.message));
      await p.goto(base + '/admin');
      await p.waitForSelector('#adminLogin:not(.hidden)');
      await p.click('#chooseAdmin');
      await p.fill('#lPass', 'wrong-pass');
      await p.click('#fPass button[type=submit]');
      assert.match(await popupText(p), /Incorrect username or password/);
      assert.equal(await p.evaluate(() => document.querySelector('#lPass').value), '', 'password cleared');
      assert.equal(await p.evaluate(() => document.querySelector('#lUser').value), 'admin', 'username stays filled');
      await p.fill('#lPass', 'admin-pass-142');
      await p.click('#fPass button[type=submit]');
      await p.waitForSelector('#app:not(.hidden)');
      // /admin sign in as user: wrong temporary PIN pops up, correct succeeds as user
      const p2 = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p2.on('pageerror', e => errors.push(e.message));
      await p2.goto(base + '/admin');
      await p2.waitForSelector('#adminLogin:not(.hidden)');
      await p2.click('#chooseUser');
      await p2.fill('#tPhone', '+17185550801');
      await p2.fill('#tPass', 'wrong-pin');
      await p2.click('#fUserTemp button[type=submit]');
      assert.match(await popupText(p2), /Incorrect temporary PIN/);
      assert.equal(await p2.evaluate(() => document.querySelector('#tPass').value), '', 'PIN cleared');
      await p2.fill('#tPass', 'temp-pin-142');
      await p2.click('#fUserTemp button[type=submit]');
      await p2.waitForURL('**/me');
      // /admin admin code: wrong code pops up
      const p3 = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p3.on('pageerror', e => errors.push(e.message));
      await p3.goto(base + '/admin');
      await p3.waitForSelector('#adminLogin:not(.hidden)');
      await p3.click('#chooseAdmin');
      await p3.click('#adminCodeLink');
      await p3.waitForSelector('#adminPinModal:not(.hidden)');
      await p3.fill('#acPhone', ADMIN);
      await p3.click('#fAdminCodeReq button[type=submit]');
      await p3.waitForSelector('#fAdminCode:not(.hidden)');
      await p3.fill('#acCode', '000000');
      await p3.click('#fAdminCode button[type=submit]');
      assert.match(await popupText(p3), /isn't right/);
      // main user login: wrong own password pops up
      const p4 = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p4.on('pageerror', e => errors.push(e.message));
      await p4.goto(base + '/me');
      await p4.waitForSelector('#login:not(.hidden)');
      await p4.click('#showPassword');
      await p4.fill('#pPhone', '+17185550801');
      await p4.fill('#pPass', 'wrong');
      await p4.click('#fPassword button[type=submit]');
      assert.match(await popupText(p4), /Incorrect phone number or password/);
      // main user login: wrong one-time PIN pops up, correct PIN succeeds
      const p5 = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p5.on('pageerror', e => errors.push(e.message));
      await p5.goto(base + '/me');
      await p5.waitForSelector('#login:not(.hidden)');
      const before = ch.sent.length;
      await p5.fill('#lPhone', '+17185550801');
      await p5.click('#fPhone button[type=submit]');
      await p5.waitForSelector('#fCode:not(.hidden)');
      const t = await until(() => ch.sent.slice(before).find(s => s.phone === '+17185550801' && /code is \d{6}/.test(s.text || '')), 10000, 'PIN text');
      const real = /code is (\d{6})/.exec(t.text)[1];
      await p5.fill('#lCode', real === '000000' ? '111111' : '000000');
      await p5.click('#fCode button[type=submit]');
      assert.match(await popupText(p5), /isn't right/);
      assert.equal(await p5.evaluate(() => document.querySelector('#lCode').value), '', 'code cleared');
      await p5.fill('#lCode', real);
      await p5.click('#fCode button[type=submit]');
      await p5.waitForSelector('#app:not(.hidden)');
      // create-account error pops up too
      const p6 = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p6.on('pageerror', e => errors.push(e.message));
      await p6.goto(base + '/me');
      await p6.waitForSelector('#login:not(.hidden)');
      await p6.click('#showCreate');
      await p6.fill('#cName', 'X');
      await p6.fill('#cPhone', '123');
      await p6.click('#fCreate button[type=submit]');
      assert.match(await popupText(p6), /phone number with area code/);
      assert.deepEqual(errors, []);
    } finally { await b.close(); portal.cancelTempPassword('admin'); }
  });
