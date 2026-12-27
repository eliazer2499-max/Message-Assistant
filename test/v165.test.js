// 1.1.49: Juliet sign-in PIN + connected-only OTP picker; Secure Vault own
// section (connect/edit/test/disconnect); admin show/hide SimpleSender main
// number; private SimpleSender owner settings (anyone vs specific list,
// not-on-list choice, credits left + refresh, low-credit reminder).
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const HERE = path.dirname(new URL(import.meta.url).pathname);

// ---- fake Juliet ----
const JUL = 'jul_goodkey165456';
const julSent = [];
const julStub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (key !== JUL) return json(401, { error: 'bad key' });
  let raw = ''; for await (const c of req) raw += c;
  if (req.method === 'GET' && url.pathname.endsWith('/me'))
    return json(200, { agent_name: 'Helper165', person_name: 'Ay', chat_id: 165, agent_id: 9 });
  if (req.method === 'GET' && url.pathname.endsWith('/messages'))
    return json(200, { messages: [], last_id: 0 });
  if (req.method === 'POST' && url.pathname.endsWith('/typing')) return json(200, { ok: true });
  if (req.method === 'POST' && url.pathname.endsWith('/messages')) {
    let b = {}; try { b = JSON.parse(raw || '{}'); } catch {}
    julSent.push(b.text || ''); return json(200, { ok: true, id: julSent.length });
  }
  return json(404, { error: 'no' });
});
await new Promise(r => julStub.listen(0, '127.0.0.1', r));

// ---- fake SimpleSender ----
const SYS_KEY = 'ss-system-key-165', OWNER_KEY = 'ss-owner-key-165';
const SYSNUM = '+18005550165', PRIVNUM = '+18005550265';
const ACCTS = {
  [SYS_KEY]: { credits: 5000, numbers: [{ phoneNumber: SYSNUM, isDefault: true }], inbound: [] },
  [OWNER_KEY]: { credits: 321, numbers: [{ phoneNumber: PRIVNUM, isDefault: true }], inbound: [] },
};
const SENT = [];
const ssStub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  let raw = ''; for await (const c of req) raw += c;
  const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const acct = ACCTS[tok]; if (!acct) return json(401, { message: 'Invalid API key' });
  let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch {}
  if (url.pathname === '/v1/messages/credits') return json(200, { creditsRemaining: acct.credits, balanceRemaining: null });
  if (url.pathname === '/v1/messages/dedicated-numbers') return json(200, { numbers: acct.numbers });
  if (req.method === 'POST' && url.pathname === '/v1/messages/send') {
    SENT.push({ key: tok, to: b.to, message: b.message || '', dedicatedNumber: b.dedicatedNumber || null });
    return json(200, { id: 'o' + SENT.length, status: 'queued', to: b.to, creditsRemaining: acct.credits });
  }
  if (req.method === 'GET' && url.pathname === '/v1/messages') return json(200, { messages: acct.inbound });
  return json(404, { message: 'unknown' });
});
await new Promise(r => ssStub.listen(0, '127.0.0.1', r));

setupEnv('v165', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550165',
  MSA_JULIET_BASE: `http://127.0.0.1:${julStub.address().port}/agent-api/v1`, MSA_JULIET_POLL_WAIT: '0',
  MSA_SIMPLESENDER_BASE: `http://127.0.0.1:${ssStub.address().port}`, MSA_SIMPLESENDER_POLL_MS: '60000' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const portal = await import('../src/portal.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.49');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); julStub.close(); ssStub.close(); });

const A = '+17185550651', B = '+17185550652', C = '+17185550653', OWNER = '+17185550654';
const approved = (phone, name) => users.approve(users.arrive({ phone, name, text: 'hi' }).user.id);
const ua = approved(A, 'Ay'), ub = approved(B, 'Bee'), uc = approved(C, 'Cee'), owner = approved(OWNER, 'Owner');
auth.setPassword('admin-pass-165', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-165' });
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
const ca = userClient(ua), ownerC = userClient(owner);
const clearCodes = () => { db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'"); };
const texts = (p) => ch.sent.filter(s => s.phone === p && s.text).map(s => s.text);

test('Juliet OTP: picker shows only connected channels; PIN lands in Juliet and signs in', async () => {
  const conn = await ca.post('/api/u/juliet', { key: JUL });
  assert.equal(conn.data.juliet.test.ok, true, JSON.stringify(conn.data));
  await until(() => julSent.some(t => /Connected/.test(t)), 5000, 'connected hi');
  clearCodes();
  const anon = client(base);
  const pick = await anon.post('/api/u/login/code', { phone: A });
  assert.deepEqual(pick.data.choose, ['text', 'juliet'], 'text (mock connected) + Juliet only, no WhatsApp/email: ' + JSON.stringify(pick.data));
  // spoofed unconnected channel: picker again, nothing sent
  const before = julSent.length, beforeText = texts(A).length;
  const spoof = await anon.post('/api/u/login/code', { phone: A, via: 'whatsapp' });
  assert.deepEqual(spoof.data.choose, ['text', 'juliet']);
  assert.equal(julSent.length, before); assert.equal(texts(A).length, beforeText);
  const sent = await anon.post('/api/u/login/code', { phone: A, via: 'juliet' });
  assert.equal(sent.data.channel, 'juliet'); assert.match(sent.data.message, /Juliet/);
  const pinMsg = await until(() => julSent.find(t => /one-time PIN is \d{6}/.test(t)), 5000, 'PIN in Juliet');
  const v = await anon.post('/api/u/login/verify', { phone: A, code: /(\d{6})/.exec(pinMsg)[1] });
  assert.equal(v.status, 200, JSON.stringify(v.data));
});

test('text hidden when text route not connected; Juliet-only sends without picker; no channel = plain, spoof refused', async () => {
  // B connects Juliet too (same key shares primary) — then text route goes down
  const cb = userClient(ub);
  await cb.post('/api/u/juliet', { key: JUL });
  ch.setState('disconnected');
  try {
    clearCodes();
    const anon = client(base);
    const r = await anon.post('/api/u/login/code', { phone: B });
    assert.equal(r.data.choose, undefined, 'single connected channel: no picker');
    assert.equal(r.data.channel, 'juliet', 'text not offered/used while disconnected: ' + JSON.stringify(r.data));
    clearCodes();
    const none = await anon.post('/api/u/login/code', { phone: C });
    assert.equal(none.data.no_channel, true, JSON.stringify(none.data));
    assert.match(none.data.message, /No connected way/);
    const spoof = await anon.post('/api/u/login/code', { phone: C, via: 'text' });
    assert.equal(spoof.data.no_channel, true, 'spoofed text choice never honored');
  } finally { ch.setState('connected'); }
});

test('admin juliet_otp switch off removes Juliet from picker', async () => {
  await adm.post('/api/settings', { settings: { juliet_otp_enabled: '0' } });
  try {
    clearCodes();
    const anon = client(base);
    const r = await anon.post('/api/u/login/code', { phone: A });
    assert.equal(r.data.choose, undefined);
    assert.equal(r.data.channel, 'text', 'only text remains');
  } finally { await adm.post('/api/settings', { settings: { juliet_otp_enabled: '1' } }); }
});

test('Secure Vault section API: connect/edit/test/disconnect, secret never shown, other user cannot touch', async () => {
  const add = await ca.post('/api/u/vault', { kind: 'token', label: 'Cloudflare', site: 'dash.cloudflare.com', username: 'me', secret: 'tok-secret-165' });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const id = add.data.entry.id;
  assert.ok(!JSON.stringify(add.data).includes('tok-secret-165'));
  const list = await ca.get('/api/u/vault');
  assert.equal(list.data.entries.find(e => e.id === id).has_secret, true);
  assert.ok(!JSON.stringify(list.data).includes('tok-secret-165'));
  const t = await ca.post(`/api/u/vault/${id}/test`);
  assert.equal(t.data.test.ok, true); assert.ok(!JSON.stringify(t.data).includes('tok-secret-165'));
  const upd = await ca.post(`/api/u/vault/${id}/update`, { label: 'Cloudflare main', site: 'dash.cloudflare.com', username: 'me2', secret: 'tok-secret-165b' });
  assert.equal(upd.data.entry.label, 'Cloudflare main');
  assert.ok(!JSON.stringify(upd.data).includes('tok-secret'));
  const cb = userClient(ub);
  assert.ok((await cb.post(`/api/u/vault/${id}/test`)).status >= 400, 'other user cannot test');
  assert.ok((await cb.post(`/api/u/vault/${id}/update`, { label: 'hacked' })).status >= 400, 'other user cannot edit');
  assert.ok((await cb.post(`/api/u/vault/${id}/remove`)).status >= 400, 'other user cannot disconnect');
  const card = await ca.post('/api/u/vault', { kind: 'card', name: 'Ay', number: '4242 4242 4242 4242', expiry: '08/30', cvc: '123', label: 'My Visa' });
  assert.equal(card.data.entry.card_last4, '4242');
  const ct = await ca.post(`/api/u/vault/${card.data.entry.id}/test`);
  assert.equal(ct.data.test.ok, true);
  const rm = await ca.post(`/api/u/vault/${id}/remove`);
  assert.equal(rm.data.ok, true);
  assert.ok(!(await ca.get('/api/u/vault')).data.entries.some(e => e.id === id), 'disconnected entry gone');
});

test('admin hide main SimpleSender number: users do not see it, admin does, texting still works', async () => {
  const sys = await adm.post('/api/simplesender', { enabled: true, mode: 'both', api_key: SYS_KEY, number: SYSNUM });
  assert.equal(sys.data.simplesender.test.ok, true, JSON.stringify(sys.data));
  let mine = (await ownerC.get('/api/u/simplesender')).data.simplesender;
  assert.equal(mine.system.number, SYSNUM, 'shown by default (as before)');
  const hide = await adm.post('/api/simplesender', { show_main_number: false });
  assert.equal(hide.data.simplesender.show_main_number, false);
  assert.equal(hide.data.simplesender.number, SYSNUM, 'admin still sees it');
  mine = (await ownerC.get('/api/u/simplesender')).data.simplesender;
  assert.equal(mine.system.number, '', 'hidden from user');
  assert.equal(mine.system.number_hidden, true);
  assert.ok(!JSON.stringify(mine.system).includes(SYSNUM));
  const me = (await ownerC.get('/api/u/me')).data;
  assert.ok(!JSON.stringify(me.simplesender.system).includes(SYSNUM), 'hidden in me() too');
  await adm.post('/api/simplesender', { show_main_number: true });
  mine = (await ownerC.get('/api/u/simplesender')).data.simplesender;
  assert.equal(mine.system.number, SYSNUM, 'shown again when admin turns it back on');
});

test('private owner settings: anyone vs list, not-on-list choice, credits left + refresh + reminder', async () => {
  const good = await ownerC.post('/api/u/simplesender', { api_key: OWNER_KEY, number: PRIVNUM, enabled: true, low_threshold: 100, who_can_text: 'list', unknown_mode: 'silence' });
  assert.equal(good.data.simplesender.test.ok, true, JSON.stringify(good.data));
  assert.equal(good.data.simplesender.private.who_can_text, 'list');
  assert.equal(good.data.simplesender.private.balance_value, 321, 'credits left shown');
  const hookPath = new URL(good.data.simplesender.private.webhook_url).pathname;
  const hook = (payload) => fetch(base + hookPath, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const STRANGER = '+17185550660', STRANGER2 = '+17185550661';
  // list mode + owner silence: stranger gets nothing
  await hook({ from: STRANGER, to: PRIVNUM, message: 'hi stranger', id: 's165-1' });
  await sleep(400);
  assert.equal(SENT.filter(s => s.to === STRANGER).length, 0, 'silence for not-on-list');
  // owner switches not-on-list to reply_once
  await ownerC.post('/api/u/simplesender', { unknown_mode: 'reply_once' });
  await hook({ from: STRANGER2, to: PRIVNUM, message: 'hi stranger2', id: 's165-2' });
  await until(() => SENT.some(s => s.to === STRANGER2 && /not on the owner/.test(s.message) && s.key === OWNER_KEY), 5000, 'not-allowed reply on owner key');
  // anyone mode: stranger is a scoped guest, answered on owner credits/key
  const any = await ownerC.post('/api/u/simplesender', { who_can_text: 'anyone' });
  assert.equal(any.data.simplesender.private.who_can_text, 'anyone');
  const ANYONE = '+17185550662';
  await hook({ from: ANYONE, to: PRIVNUM, message: 'hello anyone', id: 's165-3' });
  await until(() => SENT.some(s => s.to === ANYONE && s.key === OWNER_KEY && !/not on the owner/.test(s.message)), 8000, 'anyone answered');
  const guest = db.get('SELECT * FROM users WHERE phone=?', `ssguest:${owner.id}:${ANYONE}`);
  assert.ok(guest, 'scoped guest created'); assert.equal(guest.account, 0);
  // refresh credits live
  ACCTS[OWNER_KEY].credits = 222;
  const ref = await ownerC.post('/api/u/simplesender/refresh-credits');
  assert.equal(ref.data.simplesender.test.ok, true);
  assert.equal(ref.data.simplesender.private.balance_value, 222, 'live credits left');
  assert.ok(ref.data.simplesender.private.credits_checked_at > 0);
  // low-credit reminder: threshold above balance -> one notice, rearm on top-up
  await ownerC.post('/api/u/simplesender', { low_threshold: 300 });
  let st = (await ownerC.get('/api/u/simplesender')).data.simplesender.private;
  assert.equal(st.low_notice.active, true, 'reminder active below threshold');
  ACCTS[OWNER_KEY].credits = 900;
  await ownerC.post('/api/u/simplesender/refresh-credits');
  st = (await ownerC.get('/api/u/simplesender')).data.simplesender.private;
  assert.equal(st.low_notice.active, false, 're-armed after top-up');
  // back to list
  const back = await ownerC.post('/api/u/simplesender', { who_can_text: 'list' });
  assert.equal(back.data.simplesender.private.who_can_text, 'list');
});

test('UI in real Chromium: signin picker, Secure Vault section, private settings (screenshots)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(base + '/me');
    await page.waitForSelector('#fPhone:not(.hidden)', { timeout: 15000 });
    clearCodes();
    await page.fill('#lPhone', A);
    await page.click('#fPhone button[type=submit]');
    await page.waitForSelector('#pinChoose:not(.hidden)', { timeout: 15000 });
    const btns = await page.$$eval('#pinChooseBtns button', els => els.map(e => e.textContent));
    assert.deepEqual(btns, ['Text', 'Juliet'], 'picker buttons = connected only');
    await page.screenshot({ path: path.join(SHOTS, 'signin-picker-phone.png'), fullPage: true });
    // signed-in vault + private settings
    const cookie = ca.session.id;
    await ctx.addCookies([{ name: 'msa_uid', value: cookie, url: base }]);
    await page.goto(base + '/me'); await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 }); await page.click('#meNav button[data-v="vault"]');
    await page.waitForSelector('#v-vault:not(.hidden)', { timeout: 15000 });
    await page.waitForTimeout(700);
    const vaultText = await page.locator('#v-vault').innerText();
    assert.match(vaultText, /Secure Vault/); assert.match(vaultText, /My Visa|4242/);
    assert.ok(!vaultText.includes('tok-secret'));
    await page.screenshot({ path: path.join(SHOTS, 'secure-vault-phone.png'), fullPage: true });
    const octx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await octx.addCookies([{ name: 'msa_uid', value: ownerC.session.id, url: base }]);
    const opage = await octx.newPage();
    await opage.goto(base + '/me'); await opage.waitForSelector('#app:not(.hidden)', { timeout: 15000 }); await opage.click('#meNav button[data-v="accounts"]');
    await opage.waitForSelector('#ssPrivateBox:not(.hidden)', { timeout: 15000 });
    await opage.waitForTimeout(700);
    const ssText = await opage.locator('#ssPrivateBox').innerText();
    assert.match(ssText, /Who can text my private number/);
    assert.match(ssText, /Credits left/);
    assert.match(ssText, /Refresh credits left/);
    await opage.locator('#ssPrivateBox').scrollIntoViewIfNeeded();
    await opage.screenshot({ path: path.join(SHOTS, 'private-simplesender-settings-phone.png'), fullPage: true });
  } finally { await browser.close(); }
});
