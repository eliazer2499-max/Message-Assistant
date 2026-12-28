// 1.1.52: admin-set temporary PIN per user for regular sign-in without the
// sent OTP (FLS: "Allow admin to set a tmp pin for a user where he can login
// regular without the real sent otp"). Distinct from the global temporary PIN
// at /admin Sign in as user (unchanged).
import { setupEnv, until, sleep, client } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
const HERE = path.dirname(new URL(import.meta.url).pathname);
setupEnv('v168', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550168' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const portal = await import('../src/portal.js');
const SEC = await import('../src/security.js');
const router = await import('../src/router.js');
const agent = await import('../src/agent.js');
const { cfg } = await import('../src/config.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.52');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });

const ADMIN = '+16465550168';
const A = '+17185550681', B = '+17185550682', C = '+17185550683', D = '+17185550684';
const approved = (phone, name) => users.approve(users.arrive({ phone, name, text: 'hi' }).user.id);
const ua = approved(A, 'Ay'), ub = approved(B, 'Bee'), uc = approved(C, 'Cee'), ud = approved(D, 'Dee');
auth.setPassword('admin-pass-168', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-168' });
const raw = async (p, body, ip) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(ip ? { 'X-Forwarded-For': ip } : {}) },
    body: JSON.stringify(body || {}) });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data, cookie: r.headers.get('set-cookie') || '' };
};
const clearAttempts = () => db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
const setPin = (id, body) => adm.post(`/api/users/${id}/temp-pin`, body);

test('admin sets a per-person PIN: validation, hashed, status never shows it', async () => {
  for (const bad of ['1111', '1234', '4321', '12', '123456789', 'abcd', '']) {
    const r = await setPin(ua.id, { pin: bad });
    assert.equal(r.status, 400, `PIN ${JSON.stringify(bad)} refused: ` + JSON.stringify(r.data));
  }
  const badExpiry = await setPin(ua.id, { pin: '2468', expiry: '30d' });
  assert.equal(badExpiry.status, 400);
  const r = await setPin(ua.id, { pin: '2468' });   // default expiry 24h, not one-time
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.temp_pin.active, true);
  assert.equal(r.data.temp_pin.one_time, false);
  assert.ok(r.data.temp_pin.expires > Date.now() + 23 * 3600000 && r.data.temp_pin.expires < Date.now() + 25 * 3600000, 'default 24 hours');
  assert.ok(!JSON.stringify(r.data).includes('2468'), 'typed PIN never returned');
  const row = db.get('SELECT * FROM user_temp_pins WHERE user_id=?', ua.id);
  assert.match(row.pin_hash, /^scrypt\$/, 'scrypt hash stored');
  assert.ok(!row.pin_hash.includes('2468'));
  const detail = await adm.get('/api/users/' + ua.id);
  assert.equal(detail.data.temp_pin.active, true);
  assert.ok(!JSON.stringify(detail.data).includes('2468'), 'person detail never shows the PIN');
  const auditRows = db.all("SELECT detail FROM audit WHERE action LIKE 'login.user_temp_pin%'");
  assert.ok(auditRows.length >= 1 && auditRows.every(x => !String(x.detail).includes('2468')), 'audit has no PIN value');
  // non-admin cannot set one
  const anon = await raw(`/api/users/${ua.id}/temp-pin`, { pin: '9999' });
  assert.equal(anon.status, 401);
});

test('offer only when active for that account; login without any OTP sent', async () => {
  clearAttempts(); db.run('DELETE FROM user_codes');
  const chkA = await raw('/api/u/login/code', { phone: A, via: 'tmp-check' }, '203.0.113.1');
  assert.equal(chkA.data.tmp_pin, true);
  const chkB = await raw('/api/u/login/code', { phone: B, via: 'tmp-check' }, '203.0.113.1');
  assert.equal(chkB.data.tmp_pin, false, 'no PIN set = no offer');
  const chkX = await raw('/api/u/login/code', { phone: '+17185550999', via: 'tmp-check' }, '203.0.113.1');
  assert.equal(chkX.data.tmp_pin, false, 'unknown number = no offer');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM user_codes').n, 0, 'tmp-check sends no OTP');
  const askA = await raw('/api/u/login/code', { phone: A }, '203.0.113.2');
  assert.equal(askA.data.tmp_pin, true, 'offer alongside OTP channels');
  const askB = await raw('/api/u/login/code', { phone: B }, '203.0.113.2');
  assert.equal(askB.data.tmp_pin, false);
  const askX = await raw('/api/u/login/code', { phone: '+17185550998' }, '203.0.113.2');
  assert.equal(askX.data.tmp_pin, undefined, 'unknown number answer unchanged');
  assert.equal(askX.data.message, portal.SAME);
  // regular sign-in with phone + tmp PIN: no OTP code created, user session only
  clearAttempts(); db.run('DELETE FROM user_codes');
  const wrong = await raw('/api/u/login/user-temp-pin', { phone: A, pin: '0000' }, '203.0.113.3');
  assert.equal(wrong.status, 401);
  const ok = await raw('/api/u/login/user-temp-pin', { phone: A, pin: '2468' }, '203.0.113.3');
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.match(ok.cookie, /msa_uid=/);
  assert.doesNotMatch(ok.cookie, /msa_sid=/, 'never an admin cookie');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM user_codes').n, 0, 'no OTP was sent for tmp PIN login');
  const uid = /msa_uid=([^;]+)/.exec(ok.cookie)[1];
  const me = await fetch(base + '/api/u/me', { headers: { Cookie: 'msa_uid=' + uid } }).then(r => r.json());
  assert.equal(me.signed_in, true); assert.equal(me.phone, A);
  const ov = await fetch(base + '/api/overview', { headers: { Cookie: 'msa_uid=' + uid } });
  assert.equal(ov.status, 401, 'user session never opens admin');
  const st = portal.userTempPinStatus(ua.id);
  assert.ok(st.last_used_at > 0, 'last used recorded');
  assert.equal(st.failed_tries, 0, 'success clears wrong tries');
});

test('generate returns PIN once; expiry, remove, one-time all enforced', async () => {
  const gen = await setPin(ub.id, { generate: true, expiry: '1h' });
  assert.equal(gen.status, 200, JSON.stringify(gen.data));
  assert.match(gen.data.generated_pin, /^\d{6}$/);
  assert.ok(gen.data.temp_pin.expires < Date.now() + 3600000 + 60000, '1 hour expiry');
  clearAttempts();
  const okGen = await raw('/api/u/login/user-temp-pin', { phone: B, pin: gen.data.generated_pin }, '203.0.113.4');
  assert.equal(okGen.status, 200, 'generated PIN signs in');
  const detail = await adm.get('/api/users/' + ub.id);
  assert.ok(!JSON.stringify(detail.data).includes(gen.data.generated_pin), 'generated PIN not shown again');
  // expired
  db.run('UPDATE user_temp_pins SET expires=? WHERE user_id=?', Date.now() - 1000, ub.id);
  clearAttempts();
  const expired = await raw('/api/u/login/user-temp-pin', { phone: B, pin: gen.data.generated_pin }, '203.0.113.4');
  assert.equal(expired.status, 401); assert.match(expired.data.error, /expired/i);
  assert.equal(portal.userTempPinStatus(ub.id).expired, true);
  assert.equal((await raw('/api/u/login/code', { phone: B, via: 'tmp-check' }, '203.0.113.4')).data.tmp_pin, false, 'expired = no offer');
  // until removed + remove
  const never = await setPin(uc.id, { pin: '1357', expiry: 'never' });
  assert.equal(never.data.temp_pin.expires, null);
  const rem = await adm.post(`/api/users/${uc.id}/temp-pin/remove`);
  assert.equal(rem.data.temp_pin.set, false);
  clearAttempts();
  const removed = await raw('/api/u/login/user-temp-pin', { phone: C, pin: '1357' }, '203.0.113.5');
  assert.equal(removed.status, 401, 'removed PIN refused');
  // one-time use
  await setPin(ud.id, { pin: '8642', expiry: '7d', one_time: true });
  clearAttempts();
  assert.equal((await raw('/api/u/login/user-temp-pin', { phone: D, pin: '8642' }, '203.0.113.6')).status, 200);
  assert.equal(portal.userTempPinStatus(ud.id).set, false, 'one-time PIN gone after use');
  clearAttempts();
  assert.equal((await raw('/api/u/login/user-temp-pin', { phone: D, pin: '8642' }, '203.0.113.6')).status, 401, 'second use refused');
});

test("admin's own number: tmp PIN opens only their user page, never admin", async () => {
  const adminUser = portal.adminUser(ADMIN);
  await setPin(adminUser.id, { pin: '9753', expiry: '24h' });
  clearAttempts();
  const ok = await raw('/api/u/login/user-temp-pin', { phone: ADMIN, pin: '9753' }, '203.0.113.7');
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.match(ok.cookie, /msa_uid=/); assert.doesNotMatch(ok.cookie, /msa_sid=/);
  const uid = /msa_uid=([^;]+)/.exec(ok.cookie)[1];
  const ov = await fetch(base + '/api/overview', { headers: { Cookie: 'msa_uid=' + uid } });
  assert.equal(ov.status, 401, 'admin number + tmp PIN is still not admin');
});

test('10 wrong tries lock the PIN until admin sets a new one', async () => {
  await setPin(ua.id, { pin: '9753', expiry: '24h' });
  for (let i = 0; i < 10; i++) {
    clearAttempts();   // simulate time passing past the 15-min rate window
    const r = await raw('/api/u/login/user-temp-pin', { phone: A, pin: '0000' }, '203.0.113.' + (20 + i));
    assert.equal(r.status, 401, 'wrong try ' + (i + 1));
  }
  const st = portal.userTempPinStatus(ua.id);
  assert.equal(st.locked, true); assert.equal(st.active, false);
  clearAttempts();
  const correct = await raw('/api/u/login/user-temp-pin', { phone: A, pin: '9753' }, '203.0.113.40');
  assert.equal(correct.status, 401); assert.match(correct.data.error, /locked/i);
  assert.equal((await raw('/api/u/login/code', { phone: A, via: 'tmp-check' }, '203.0.113.40')).data.tmp_pin, false, 'locked = no offer');
  await setPin(ua.id, { pin: '8642', expiry: '24h' });   // admin reset clears the lock
  clearAttempts();
  assert.equal((await raw('/api/u/login/user-temp-pin', { phone: A, pin: '8642' }, '203.0.113.41')).status, 200);
});

test('wrong tries count toward the IP block; this path is not exempt', async () => {
  await setPin(uc.id, { pin: '2468', expiry: '24h' });
  const ip = '203.0.113.50';
  SEC.unblock(ip); clearAttempts();
  for (let i = 0; i < 10; i++)
    await raw('/api/u/login/user-temp-pin', { phone: C, pin: '0000' }, ip);
  assert.ok(SEC.blockedUntil(ip) > Date.now(), 'IP blocked after 10 wrong tries (default limit)');
  const correctBlocked = await raw('/api/u/login/user-temp-pin', { phone: C, pin: '2468' }, ip);
  assert.equal(correctBlocked.status, 403, 'even the right PIN is refused from a blocked IP');
  clearAttempts();
  const correctOther = await raw('/api/u/login/user-temp-pin', { phone: C, pin: '2468' }, '203.0.113.51');
  assert.equal(correctOther.status, 200, 'same PIN works from another address (not locked: only 5 counted tries)');
  SEC.unblock(ip);
});

test('PIN sign-in off: tmp PIN still offered and works; others unchanged', async () => {
  db.setSetting('login_otp_enabled', '0');
  try {
    clearAttempts();
    const ask = await raw('/api/u/login/code', { phone: A }, '203.0.113.60');
    assert.equal(ask.data.tmp_pin, true);
    assert.match(ask.data.message, /temporary PIN/i);
    const ok = await raw('/api/u/login/user-temp-pin', { phone: A, pin: '8642' }, '203.0.113.60');
    assert.equal(ok.status, 200);
    const unknown = await raw('/api/u/login/code', { phone: '+17185550997' }, '203.0.113.60');
    assert.equal(unknown.status, 403, 'unknown number still gets PIN-off refusal');
  } finally { db.setSetting('login_otp_enabled', '1'); clearAttempts(); }
});

test('Done guard units: question without "?" is a question; search is not an action', () => {
  assert.equal(agent.isQuestionTurn('what time is shabbos this week'), true);
  assert.equal(agent.isQuestionTurn('remind me at 5'), false);
  assert.equal(agent.bareDoneReply('Done ✓ — that is taken care of.'), true);
  assert.equal(agent.bareDoneReply('Done.'), true);
  assert.equal(agent.bareDoneReply(''), true);
  assert.equal(agent.bareDoneReply('Shabbos ends 5:28 PM'), false);
  assert.equal(agent.isActionTool('web_search'), false);
  assert.equal(agent.isActionTool('reminder_add'), true);
});

test('REGRESSION (FLS screenshot): "what time is shabbos this week" read-tool->empty->retry answers with times', async () => {
  const u = approved('+17185550685', 'Shabbos');
  const before = db.get("SELECT COUNT(*) AS n FROM audit WHERE action='brain.empty_reply_retry'").n;
  await router.handleIncoming({ phone: u.phone, text: 'what time is shabbos this week', extId: 'v168-shabbos-1' });
  const t = await until(() => {
    const x = db.all('SELECT text FROM outbox WHERE user_id=? ORDER BY id', u.id).map(r => r.text).join('\n');
    return /candle lighting/i.test(x) ? x : null;
  }, 30000, 'shabbos times answer');
  assert.match(t, /4:12 PM/); assert.match(t, /5:28 PM/);
  assert.doesNotMatch(t, /taken care of/, 'completed-action fallback never answers a question');
  assert.ok(db.get("SELECT COUNT(*) AS n FROM audit WHERE action='brain.empty_reply_retry'").n > before, 'retry audited');
});

test('REGRESSION: shabbos question, Done on retry too -> honest plain, never taken-care-of', async () => {
  const u = approved('+17185550686', 'ShabbosJerusalem');
  await router.handleIncoming({ phone: u.phone, text: 'what time is shabbos this week in jerusalem', extId: 'v168-shabbos-2' });
  const t = await until(() => {
    const x = db.all('SELECT text FROM outbox WHERE user_id=? ORDER BY id', u.id).map(r => r.text).join('\n');
    return /did not get a proper answer/i.test(x) ? x : null;
  }, 30000, 'honest plain answer');
  assert.doesNotMatch(t, /taken care of/);
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='brain.empty_reply_replaced'"), 'replaced audited');
});

test('action actually completed + empty final still gets Done ✓', async () => {
  const u = approved('+17185550687', 'Actor');
  await router.handleIncoming({ phone: u.phone, text: 'remember empty-done test fact', extId: 'v168-action-1' });
  const t = await until(() => {
    const x = db.all('SELECT text FROM outbox WHERE user_id=? ORDER BY id', u.id).map(r => r.text).join('\n');
    return /taken care of/.test(x) ? x : null;
  }, 15000, 'Done taken care of');
  assert.match(t, /Done ✓ — that is taken care of\./);
});

test('login URLs come from the configured public base (overview + settings)', async () => {
  const ov = await adm.get('/api/overview');
  assert.deepEqual(ov.data.urls, { main: cfg.publicUrl + '/', me: cfg.publicUrl + '/me', admin: cfg.publicUrl + '/admin' });
  const st = await adm.get('/api/settings');
  assert.deepEqual(st.data.urls, ov.data.urls);
});

test('UI in real Chromium: admin person PIN section + login offer on phone (screenshots)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    // admin: People -> person -> Temporary sign-in PIN, set one in the UI
    const actx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const apage = await actx.newPage();
    await apage.goto(base + '/admin');
    await apage.waitForSelector('#login:not(.hidden)', { timeout: 15000 });
    await apage.click('#chooseAdmin');
    await apage.fill('#lUser', 'admin'); await apage.fill('#lPass', 'admin-pass-168');
    await apage.click('#fPass button[type=submit]');
    await apage.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await apage.click('#nav button[data-v="people"]');
    await apage.waitForSelector('#v-people:not(.hidden)', { timeout: 15000 });
    await apage.waitForTimeout(800);
    await apage.evaluate(() => {
      const items = [...document.querySelectorAll('#people .item')];
      const mine = items.find(i => i.textContent.includes('Ay'));
      mine.querySelectorAll('button').forEach(b => { if (b.textContent === 'Settings') b.click(); });
    });
    await apage.waitForSelector('#uTempPin', { timeout: 15000 });
    await apage.waitForTimeout(500);
    const sheetText = await apage.locator('#sheetContent').innerText();
    assert.match(sheetText, /Temporary sign-in PIN/);
    assert.match(sheetText, /no one-time PIN is sent/i);
    await apage.fill('#uTempPin', '8642');
    await apage.evaluate(() => document.querySelector('#uTempPinState').scrollIntoView({ block: 'start' }));
    await apage.waitForTimeout(400);
    await apage.screenshot({ path: path.join(SHOTS, 'admin-person-temp-pin-phone.png') });
    await apage.click('#uTempPinSet');
    await apage.waitForSelector('#loginAlert:not(.hidden)', { timeout: 15000 });
    assert.match(await apage.locator('#loginAlertText').innerText(), /regular sign-in page/);
    await apage.click('#loginAlertOk');
    await apage.waitForTimeout(400);
    assert.match(await apage.locator('#uTempPinState').innerText(), /ON/);
    // 1.1.52 Help / Integrations page: all 9 (1.1.53 +Yiddish voice), Juliet detail, login URLs + copy
    await apage.click('#sheetClose').catch(() => {});
    await apage.click('#nav button[data-v="help"]');
    await apage.waitForSelector('#v-help:not(.hidden)', { timeout: 15000 });
    await apage.waitForSelector('[data-help-card="juliet"]', { timeout: 15000 });
    const cards = await apage.$$eval('#helpList [data-help-card]', els => els.map(e => e.dataset.helpCard));
    assert.deepEqual(cards, ['juliet', 'whatsapp', 'simplesender', 'google', 'vault', 'guestbrowser', 'yiddishvoice', 'email', 'aikeys']);
    const urlText = await apage.locator('#helpUrlRows').innerText();
    assert.ok(urlText.includes(cfg.publicUrl + '/'), 'main sign-in URL shown: ' + urlText);
    assert.ok(urlText.includes(cfg.publicUrl + '/me'), 'user page URL shown');
    assert.ok(urlText.includes(cfg.publicUrl + '/admin'), 'admin URL shown');
    await apage.click('[data-help-card="juliet"] summary');
    await apage.waitForTimeout(400);
    const julText = await apage.locator('[data-help-card="juliet"]').innerText();
    assert.match(julText, /Settings → Agents → Connect your own agent/);
    assert.match(julText, /jul_/);
    assert.match(julText, /Admin switch:/);
    assert.match(julText, /juliet\.\* line in Activity/);
    await apage.evaluate(() => document.querySelector('[data-help-card="juliet"]').scrollIntoView());
    await apage.waitForTimeout(300);
    await apage.screenshot({ path: path.join(SHOTS, 'help-juliet-phone.png') });
    await apage.evaluate(() => document.querySelector('#helpUrls').scrollIntoView());
    await apage.click('#helpUrlRows [data-copy-url$="/admin"]');
    await apage.waitForSelector('#loginAlert:not(.hidden)', { timeout: 15000 });
    assert.match(await apage.locator('#loginAlertText').innerText(), /\/admin/);
    await apage.click('#loginAlertOk');
    // Home login-address card too
    await apage.click('#nav button[data-v="home"]');
    await apage.waitForSelector('#homeUrlRows .copyrow', { timeout: 15000 });
    assert.ok((await apage.locator('#homeUrlRows').innerText()).includes(cfg.publicUrl + '/me'));
    await actx.close();
    // user: /me on phone — offer appears only for the account with a PIN
    const uctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const upage = await uctx.newPage();
    await upage.goto(base + '/me');
    await upage.waitForSelector('#fPhone:not(.hidden)', { timeout: 15000 });
    await upage.fill('#lPhone', '+17185550996');
    await upage.waitForTimeout(1200);
    assert.equal(await upage.locator('#tmpPinOffer').evaluate(e => e.classList.contains('hidden')), true, 'unknown number: no offer');
    clearAttempts();
    await upage.fill('#lPhone', A);
    await upage.waitForSelector('#tmpPinOffer:not(.hidden)', { timeout: 15000 });
    await upage.screenshot({ path: path.join(SHOTS, 'login-tmp-pin-phone.png'), fullPage: true });
    await upage.click('#showUserTempPin');
    await upage.waitForSelector('#fUserTempPin:not(.hidden)', { timeout: 15000 });
    await upage.fill('#utPin', '8642');
    clearAttempts();
    await upage.click('#fUserTempPin button[type=submit]');
    await upage.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    // 1.1.52 user Connected accounts: How it works / setup steps expandables
    await upage.click('#meNav button[data-v="accounts"]');
    await upage.waitForSelector('#v-accounts:not(.hidden)', { timeout: 15000 });
    await upage.waitForTimeout(800);
    for (const id of ['google', 'whatsapp', 'juliet', 'simplesender']) {
      const slot = upage.locator(`.help-slot[data-help="${id}"] details.help`);
      assert.equal(await slot.count(), 1, id + ' help expandable present');
    }
    await upage.click('.help-slot[data-help="juliet"] summary');
    await upage.waitForTimeout(300);
    const uJul = await upage.locator('.help-slot[data-help="juliet"]').innerText();
    assert.match(uJul, /Connect your own agent/);
    assert.match(uJul, /one-time PIN to Juliet/);
    assert.doesNotMatch(uJul, /Admin switch:/, 'user version has no admin switch line');
    await upage.evaluate(() => document.querySelector('#julietCard').scrollIntoView());
    await upage.waitForTimeout(300);
    await upage.screenshot({ path: path.join(SHOTS, 'user-juliet-help-phone.png') });
    await uctx.close();
  } finally { await browser.close(); }
});
