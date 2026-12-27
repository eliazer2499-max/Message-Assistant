// 1.1.46: SimpleSender system/general + private per user.
// Fake SimpleSender with several accounts (system + two private owners):
// mode gating, private key test/sealed/masked, routing by dedicated number,
// allowlist (existing account vs scoped guest), unknown-number behaviour,
// system credits only on the general number, low-credit notify once + re-arm,
// admin visibility/disable, OTP + bulk never on a private key, UI screenshots.
// Live SimpleSender remains unproven until a real key + webhook are used.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const HERE = path.dirname(new URL(import.meta.url).pathname);

const SYS_KEY = 'ss-system-key-162', OWNER_KEY = 'ss-owner-key-162', SECOND_KEY = 'ss-second-key-162';
const SYSNUM = '+18005550162', PRIVNUM = '+18005550262', SECONDNUM = '+18005550362';
const ACCTS = {
  [SYS_KEY]: { credits: 5000, numbers: [{ phoneNumber: SYSNUM, name: 'General', isDefault: true }], inbound: [] },
  [OWNER_KEY]: { credits: 800, numbers: [{ phoneNumber: PRIVNUM, name: 'Mine', isDefault: true }], inbound: [] },
  [SECOND_KEY]: { credits: 600, numbers: [{ phoneNumber: SECONDNUM, name: 'Second', isDefault: true }], inbound: [] },
};
const SENT = [];   // {key,to,message,dedicatedNumber}
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  let raw = ''; for await (const c of req) raw += c;
  const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const acct = ACCTS[tok];
  if (!acct) return json(401, { message: 'Invalid API key' });
  let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch {}
  if (req.method === 'GET' && url.pathname === '/v1/messages/credits')
    return json(200, { billingType: 'credits', creditsRemaining: acct.credits, balanceRemaining: null, expiresAt: null });
  if (req.method === 'GET' && url.pathname === '/v1/messages/dedicated-numbers')
    return json(200, { numbers: acct.numbers });
  if (req.method === 'POST' && url.pathname === '/v1/messages/send') {
    SENT.push({ key: tok, to: b.to, message: b.message || '', dedicatedNumber: b.dedicatedNumber || null, imageUrl: b.imageUrl || null });
    return json(200, { id: 'out-' + SENT.length, status: 'queued', to: b.to, creditsRemaining: acct.credits });
  }
  if (req.method === 'POST' && url.pathname === '/v1/messages/upload-image')
    return json(200, { url: 'https://cdn.example.test/pic.png', publicId: 'p1' });
  if (req.method === 'GET' && url.pathname === '/v1/messages')
    return json(200, { messages: acct.inbound, page: 1, pageSize: 50 });
  return json(404, { message: 'unknown path ' + url.pathname });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

const ADMIN = '+16465550162';
setupEnv('v162', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: ADMIN,
  MSA_SIMPLESENDER_BASE: STUB, MSA_SIMPLESENDER_POLL_MS: '60000' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const CREDITS = await import('../src/credits.js');
const SSAPI = await import('../src/simplesender.js');
const portal = await import('../src/portal.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); stub.close(); });

const OWNER = '+17185550621', EXISTING = '+17185550622', GUEST = '+17185550623',
  UNKNOWN = '+17185550625', SYSUSER = '+17185550626', SECOND = '+17185550627',
  UNKNOWN2 = '+17185550628', UNKNOWN3 = '+17185550629';
function approved(phone, name) {
  const { user } = users.arrive({ phone, name, text: 'hi' });
  return users.approve(user.id);
}
const owner = approved(OWNER, 'Owner One');
const existing = approved(EXISTING, 'Existing Person');
const sysuser = approved(SYSUSER, 'System Person');
const second = approved(SECOND, 'Second Owner');

auth.setPassword('admin-pass-162', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-162' });

function userClient(user) {
  const s = portal.openSession(user, '127.0.0.1', 'test');
  let csrf = s.csrf;
  const c = async (method, p, body) => {
    const r = await fetch(base + p, { method,
      headers: { 'Content-Type': 'application/json', Cookie: 'msa_uid=' + s.id, 'X-CSRF-Token': csrf },
      body: body ? JSON.stringify(body) : undefined });
    const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
    if (data && data.csrf) csrf = data.csrf;
    return { status: r.status, data };
  };
  c.get = (p) => c('GET', p); c.post = (p, b = {}) => c('POST', p, b);
  c.session = s;
  return c;
}
const ownerC = userClient(owner);
const auditText = () => db.all('SELECT action, detail FROM audit').map(x => x.action + ' ' + x.detail).join('\n');
const sentTo = (to, key = null) => SENT.filter(s => s.to === to && (!key || s.key === key));
const hook = (payload, headers = {}, p = '/webhooks/simplesender') => fetch(base + p, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
let privHookPath = '';

test('mode gating: system-only hides private; both shows both; private key tested/sealed/masked', async () => {
  const sys = await adm.post('/api/simplesender', { enabled: true, mode: 'system', api_key: SYS_KEY,
    number: SYSNUM, unknown_default: 'reply_once', simplesender_low_threshold: 100,
    simplesender_private_default_low_threshold: 100 });
  assert.equal(sys.data.simplesender.test.ok, true, JSON.stringify(sys.data));
  assert.equal(sys.data.simplesender.mode, 'system');
  assert.equal(sys.data.simplesender.system_allowed, true);
  assert.equal(sys.data.simplesender.private_allowed, false);
  assert.deepEqual(sys.data.simplesender.private_users, []);
  assert.ok(!JSON.stringify(sys.data).includes(SYS_KEY), 'system key never shown back');

  let mine = (await ownerC.get('/api/u/simplesender')).data.simplesender;
  assert.ok(mine.system, 'general option shown');
  assert.equal(mine.system.number, SYSNUM);
  assert.equal(mine.private, null, 'private hidden in system-only mode');
  const refused = await ownerC.post('/api/u/simplesender', { api_key: OWNER_KEY, number: PRIVNUM });
  assert.ok(refused.status >= 400, 'private save refused in system-only mode');
  assert.match(JSON.stringify(refused.data), /Private SimpleSender is turned off by the admin/);

  const both = await adm.post('/api/simplesender', { enabled: true, mode: 'both' });
  assert.equal(both.data.simplesender.private_allowed, true);
  mine = (await ownerC.get('/api/u/simplesender')).data.simplesender;
  assert.ok(mine.system && mine.private, 'both options shown in both mode');
  assert.equal(mine.private.has_key, false);

  // dead key: refused, NOT saved
  const dead = await ownerC.post('/api/u/simplesender', { api_key: 'ss-dead-key-162', number: PRIVNUM, low_threshold: 100 });
  assert.equal(dead.data.simplesender.test.ok, false);
  assert.match(dead.data.simplesender.test.error, /refused the key \(401\)[\s\S]*not saved/i);
  assert.equal(dead.data.simplesender.private.has_key, false);
  assert.ok(!JSON.stringify(dead.data).includes('ss-dead-key-162'));
  assert.ok(!auditText().includes('ss-dead-key-162'), 'dead key never in Activity');

  // good key: sealed, masked, balance + numbers, private webhook URL
  const good = await ownerC.post('/api/u/simplesender', { api_key: OWNER_KEY, number: PRIVNUM, low_threshold: 100, enabled: true });
  assert.equal(good.data.simplesender.test.ok, true, JSON.stringify(good.data));
  assert.match(good.data.simplesender.test.message, /800/);
  const p = good.data.simplesender.private;
  assert.equal(p.ready, true);
  assert.equal(p.number, PRIVNUM);
  assert.equal(p.balance_words, '800 SimpleSender credits left');
  assert.match(p.masked_key, /-162$/);
  assert.ok(!JSON.stringify(good.data).includes(OWNER_KEY), 'private key never shown back');
  assert.ok(!auditText().includes(OWNER_KEY), 'private key never in Activity');
  assert.match(p.webhook_url, /\/webhooks\/simplesender\/private\/[A-Za-z0-9_-]{16,}/);
  privHookPath = new URL(p.webhook_url).pathname;

  // dead replacement does not replace the working key
  const dead2 = await ownerC.post('/api/u/simplesender', { api_key: 'ss-dead-again-162' });
  assert.equal(dead2.data.simplesender.test.ok, false);
  assert.equal(dead2.data.simplesender.private.masked_key, p.masked_key);
  assert.equal(dead2.data.simplesender.private.ready, true);

  // number conflicts: another private owner cannot claim PRIVNUM; system cannot either
  const secondC = userClient(second);
  const claim = await secondC.post('/api/u/simplesender', { api_key: SECOND_KEY, number: PRIVNUM });
  assert.ok(claim.status >= 400, 'claiming another private number refused');
  assert.match(JSON.stringify(claim.data), /already linked/);
  assert.equal((await secondC.get('/api/u/simplesender')).data.simplesender.private.has_key, false, 'nothing saved on a refused number');
  const secondGood = await secondC.post('/api/u/simplesender', { api_key: SECOND_KEY, number: SECONDNUM, enabled: true });
  assert.equal(secondGood.data.simplesender.private.ready, true);
  const sysClaim = await adm.post('/api/simplesender', { number: PRIVNUM });
  assert.ok(sysClaim.status >= 400, 'system cannot claim a private number');
  assert.match(JSON.stringify(sysClaim.data), /already linked as a private/);

  // admin visibility: status/balance/number/masked key, no key/secret/allowlist details
  const st = (await adm.get('/api/simplesender')).data.simplesender;
  assert.equal(st.private_count, 2);
  const row = st.private_users.find(u => u.owner_id === owner.id);
  assert.ok(row, 'owner listed for admin');
  assert.equal(row.number, PRIVNUM);
  assert.equal(row.balance_words, '800 SimpleSender credits left');
  assert.match(row.masked_key, /-162$/);
  assert.equal(row.allowlist_count, 0);
  const stJson = JSON.stringify(st);
  assert.ok(!stJson.includes(OWNER_KEY) && !stJson.includes(SECOND_KEY), 'no private keys for admin');
  assert.ok(!stJson.includes('/webhooks/simplesender/private/'), 'no private webhook URL for admin');
});

test('routing: general uses system key + system credits; private uses owner key, no system credits', async () => {
  CREDITS.ensureBalance(sysuser); CREDITS.ensureBalance(existing);
  assert.equal(CREDITS.balanceOf(users.userById(sysuser.id)), 100);
  assert.equal(CREDITS.balanceOf(users.userById(existing.id)), 100);

  const g = await hook({ from: SYSUSER, to: SYSNUM, message: 'hello general', id: 'sys-1' });
  assert.equal(g.status, 200);
  await until(() => sentTo(SYSUSER, SYS_KEY).some(s => /echo.*hello general/.test(s.message)), 8000, 'general reply');
  const greply = sentTo(SYSUSER, SYS_KEY).find(s => /hello general/.test(s.message));
  assert.equal(greply.dedicatedNumber, SYSNUM, 'general reply from the general number');
  await until(() => CREDITS.balanceOf(users.userById(sysuser.id)) === 98, 8000, 'system credits in+out deducted');

  // allowlist: existing account + guest number
  const add1 = await ownerC.post('/api/u/simplesender/allowlist', { phone: EXISTING, label: 'Existing' });
  assert.equal(add1.data.simplesender.private.allowlist.length, 1);
  assert.match(add1.data.simplesender.private.allowlist[0].words, /own account — their own history/);
  const add2 = await ownerC.post('/api/u/simplesender/allowlist', { phone: GUEST, label: 'Guest One' });
  assert.equal(add2.data.simplesender.private.allowlist.length, 2);
  assert.match(add2.data.simplesender.private.allowlist.find(a => a.phone === GUEST).words, /guest under you/);

  const before = SENT.length;
  const pv = await hook({ from: EXISTING, to: PRIVNUM, message: 'hello private existing', id: 'priv-1' }, {}, privHookPath);
  assert.equal(pv.status, 200);
  await until(() => sentTo(EXISTING, OWNER_KEY).some(s => /echo.*hello private existing/.test(s.message)), 8000, 'private reply on owner key');
  const preply = sentTo(EXISTING, OWNER_KEY).find(s => /hello private existing/.test(s.message));
  assert.equal(preply.dedicatedNumber, PRIVNUM, 'private reply from the private number');
  assert.equal(SENT.slice(before).filter(s => s.key === SYS_KEY).length, 0, 'system key not used for private');
  assert.equal(CREDITS.balanceOf(users.userById(existing.id)), 100, 'no system credits deducted on private');
  assert.ok(users.history(existing.id, 20).some(m => /hello private existing/.test(m.text)), 'existing account keeps own history');

  // guest: scoped account, isolated history, reply to the real phone from private number
  const gv = await hook({ from: GUEST, to: PRIVNUM, message: 'guest secret words xyz', id: 'priv-2' }, {}, privHookPath);
  assert.equal(gv.status, 200);
  await until(() => sentTo(GUEST, OWNER_KEY).some(s => /echo.*guest secret words/.test(s.message)), 8000, 'guest reply');
  const guestRow = db.get("SELECT * FROM users WHERE phone=?", 'ssguest:' + owner.id + ':' + GUEST);
  assert.ok(guestRow, 'scoped guest row exists');
  assert.equal(guestRow.status, 'approved');
  assert.ok(users.history(guestRow.id, 20).some(m => /guest secret words/.test(m.text)), 'guest has own history');
  assert.ok(!users.history(owner.id, 30).some(m => /guest secret words/.test(m.text)), 'owner history untouched by guest');
  assert.ok(!users.history(existing.id, 30).some(m => /guest secret words/.test(m.text)), 'existing history untouched by guest');
  assert.equal(users.isAdminPhone(guestRow.phone), false, 'guest is never admin');

  // owner own phone always allowed
  await hook({ from: OWNER, to: PRIVNUM, message: 'hello my own number', id: 'priv-3' }, {}, privHookPath);
  await until(() => sentTo(OWNER, OWNER_KEY).some(s => /echo.*hello my own number/.test(s.message)), 8000, 'owner reply');

  // BALANCE on private: plain who-pays words, free
  await hook({ from: GUEST, to: PRIVNUM, message: 'BALANCE', id: 'priv-bal' }, {}, privHookPath);
  await until(() => sentTo(GUEST, OWNER_KEY).some(s => /do not use system credits/.test(s.message)), 8000, 'private BALANCE words');
});

test('private webhook auth + polling per key + dedupe; unknown number reply once', async () => {
  // unauthenticated webhook naming the private number is refused
  const sneaky = await hook({ from: GUEST, to: PRIVNUM, message: 'sneaky unauthenticated', id: 'priv-sneak' });
  assert.equal(sneaky.status, 401);
  await sleep(300);
  assert.equal(sentTo(GUEST).filter(s => /sneaky/.test(s.message)).length, 0, 'no reply to unauthenticated private webhook');
  assert.match(auditText(), /simplesender\.webhook_refused/);

  // wrong private token refused
  const wrongTok = await hook({ from: GUEST, to: PRIVNUM, message: 'wrong token words', id: 'priv-wt' }, {}, '/webhooks/simplesender/private/AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(wrongTok.status, 401);

  // polling on the owner's key delivers; second poll dedupes
  ACCTS[OWNER_KEY].inbound = [{ id: 'poll-1', from: GUEST, to: PRIVNUM, message: 'polled hello', direction: 'inbound', createdAt: new Date().toISOString() }];
  await SSAPI.pollOnce();
  await until(() => sentTo(GUEST, OWNER_KEY).filter(s => /polled hello/.test(s.message)).length === 1, 8000, 'polled private reply');
  await SSAPI.pollOnce();
  await sleep(400);
  assert.equal(sentTo(GUEST, OWNER_KEY).filter(s => /polled hello/.test(s.message)).length, 1, 'poll dedupe: still one reply');
  ACCTS[OWNER_KEY].inbound = [];

  // unknown number: one plain reply, then silence for 24h
  await hook({ from: UNKNOWN, to: PRIVNUM, message: 'who is this', id: 'unk-1' }, {}, privHookPath);
  assert.match(auditText(), /simplesender\.private_unknown/, 'unknown audited; outbox=' +
    JSON.stringify(db.all("SELECT id,user_id,to_phone,status,error,ss_account_id,ss_to_phone FROM outbox WHERE text LIKE '%allowed list%'")));
  await sleep(600);
  const unkRows = db.all("SELECT id,user_id,to_phone,status,error,tries,ss_account_id,ss_to_phone,channel,kind FROM outbox WHERE text LIKE '%allowed list%'");
  assert.ok(unkRows.length && unkRows[0].status === 'sent', 'unknown reply row sent: ' + JSON.stringify(unkRows) + ' SENT=' + JSON.stringify(SENT.slice(-3)));
  await until(() => sentTo(UNKNOWN, OWNER_KEY).some(s => /not on the owner's allowed list/.test(s.message)), 8000, 'unknown reply once');
  await hook({ from: UNKNOWN, to: PRIVNUM, message: 'hello again unknown', id: 'unk-2' }, {}, privHookPath);
  await sleep(500);
  assert.equal(sentTo(UNKNOWN, OWNER_KEY).length, 1, 'unknown number answered at most once a day');
  assert.match(auditText(), /simplesender\.private_unknown/);

  // removed allowlist number can no longer chat (gets the plain not-allowed reply, no echo)
  const list = (await ownerC.get('/api/u/simplesender')).data.simplesender.private.allowlist;
  const guestEntry = list.find(a => a.phone === GUEST);
  await ownerC.post(`/api/u/simplesender/allowlist/${guestEntry.id}/remove`);
  await hook({ from: GUEST, to: PRIVNUM, message: 'removed guest words', id: 'priv-removed' }, {}, privHookPath);
  await until(() => sentTo(GUEST, OWNER_KEY).some(s => /not on the owner's allowed list/.test(s.message)), 8000, 'removed guest not-allowed');
  assert.equal(sentTo(GUEST).filter(s => /echo.*removed guest/.test(s.message)).length, 0, 'no assistant reply after removal');
  // re-add for later tests
  await ownerC.post('/api/u/simplesender/allowlist', { phone: GUEST, label: 'Guest One' });
});

test('unknown-number choice: owner choice (1.1.49; admin is only the starting default)', async () => {
  await ownerC.post('/api/u/simplesender', { unknown_mode: 'silence' });
  await hook({ from: UNKNOWN2, to: PRIVNUM, message: 'silence please words', id: 'unk-s1' }, {}, privHookPath);
  await sleep(600);
  assert.equal(sentTo(UNKNOWN2).length, 0, 'silence mode: no reply to unknown');

  await adm.post('/api/simplesender', { unknown_default: 'owner_choice' });
  let mine = (await ownerC.get('/api/u/simplesender')).data.simplesender;
  assert.equal(mine.private.unknown_default, 'owner_choice');
  assert.equal(mine.private.effective_unknown_mode, 'silence', 'owner choice effective');
  await ownerC.post('/api/u/simplesender', { unknown_mode: 'silence' });
  await hook({ from: UNKNOWN3, to: PRIVNUM, message: 'owner silence words', id: 'unk-s2' }, {}, privHookPath);
  await sleep(600);
  assert.equal(sentTo(UNKNOWN3).length, 0, 'owner chose silence');
  await ownerC.post('/api/u/simplesender', { unknown_mode: 'reply_once' });
  await hook({ from: UNKNOWN3, to: PRIVNUM, message: 'owner reply words', id: 'unk-s3' }, {}, privHookPath);
  await until(() => sentTo(UNKNOWN3, OWNER_KEY).some(s => /not on the owner's allowed list/.test(s.message)), 8000, 'owner chose reply once');
  await adm.post('/api/simplesender', { unknown_default: 'reply_once' });
});

test('low credit: private + system notify once per crossing, re-arm on top-up, 0 = off', async () => {
  const lowCount = (who) => db.all('SELECT detail FROM audit WHERE action=?',
    who === 'private' ? 'simplesender.private_low_credit' : 'simplesender.low_credit').length;
  // private
  ACCTS[OWNER_KEY].credits = 90;
  let r = await ownerC.post('/api/u/simplesender/test');
  assert.equal(r.data.simplesender.private.low_notice.active, true, 'private low notice shows in-app');
  assert.match(r.data.simplesender.private.low_notice.text, /90/);
  assert.equal(lowCount('private'), 1);
  assert.ok(users.history(owner.id, 40).some(m => /Low SimpleSender credits/.test(m.text)), 'owner in-app notice in history');
  await until(() => sentTo(OWNER, OWNER_KEY).some(s => /Low SimpleSender credits/.test(s.message)), 8000, 'owner warned by private text');
  r = await ownerC.post('/api/u/simplesender/test');
  assert.equal(lowCount('private'), 1, 'no repeat warning while still low');
  ACCTS[OWNER_KEY].credits = 500;
  r = await ownerC.post('/api/u/simplesender/test');
  assert.equal(r.data.simplesender.private.low_notice.active, false, 'topped up: notice clears + re-arms');
  ACCTS[OWNER_KEY].credits = 80;
  r = await ownerC.post('/api/u/simplesender/test');
  assert.equal(lowCount('private'), 2, 'second crossing warns again');
  // threshold 0 = off
  await ownerC.post('/api/u/simplesender', { low_threshold: 0 });
  ACCTS[OWNER_KEY].credits = 10;
  r = await ownerC.post('/api/u/simplesender/test');
  assert.equal(lowCount('private'), 2, 'threshold 0: no warning');
  assert.equal(r.data.simplesender.private.low_notice.active, false);
  await ownerC.post('/api/u/simplesender', { low_threshold: 100 });
  ACCTS[OWNER_KEY].credits = 800;
  await ownerC.post('/api/u/simplesender/test');

  // system/general
  ACCTS[SYS_KEY].credits = 90;
  let a = await adm.post('/api/simplesender/test');
  assert.equal(a.data.simplesender.low_notice.active, true, 'system low notice for admin');
  assert.equal(lowCount('system'), 1);
  a = await adm.post('/api/simplesender/test');
  assert.equal(lowCount('system'), 1, 'system: no repeat while low');
  ACCTS[SYS_KEY].credits = 5000;
  a = await adm.post('/api/simplesender/test');
  assert.equal(a.data.simplesender.low_notice.active, false, 'system topped up: re-armed');
  ACCTS[SYS_KEY].credits = 90;
  a = await adm.post('/api/simplesender/test');
  assert.equal(lowCount('system'), 2, 'system second crossing warns again');
  ACCTS[SYS_KEY].credits = 5000;
  await adm.post('/api/simplesender/test');
});

test('admin disable stops private; private-only mode hides system + credits; OTP/bulk never private', async () => {
  const dis = await adm.post(`/api/simplesender/private/${owner.id}/disable`, { disabled: true });
  assert.equal(dis.data.simplesender.private_users.find(u => u.owner_id === owner.id).admin_disabled, true);
  const mineOff = (await ownerC.get('/api/u/simplesender')).data.simplesender;
  assert.equal(mineOff.private.admin_disabled, true);
  assert.equal(mineOff.private.ready, false);
  await hook({ from: GUEST, to: PRIVNUM, message: 'disabled private words', id: 'priv-dis' }, {}, privHookPath);
  await sleep(600);
  assert.equal(sentTo(GUEST).filter(s => /disabled private/.test(s.message)).length, 0, 'disabled private: no reply');
  const en = await adm.post(`/api/simplesender/private/${owner.id}/disable`, { disabled: false });
  assert.equal(en.data.simplesender.private_users.find(u => u.owner_id === owner.id).ready, true);
  await hook({ from: GUEST, to: PRIVNUM, message: 'enabled again words', id: 'priv-en' }, {}, privHookPath);
  await until(() => sentTo(GUEST, OWNER_KEY).some(s => /echo.*enabled again/.test(s.message)), 8000, 're-enabled private replies');

  // private-only: user sees no general option, no system credits card data
  await adm.post('/api/simplesender', { mode: 'private', otp_source: 'simplesender' });
  const mine = (await ownerC.get('/api/u/simplesender')).data.simplesender;
  assert.equal(mine.system, null, 'general hidden in private-only mode');
  assert.ok(mine.private, 'private shown in private-only mode');
  const me = (await ownerC.get('/api/u/me')).data;
  assert.equal(me.credits, null, 'no system credits in private-only mode');
  assert.equal(me.simplesender.system, null);

  // login PIN never uses a private key: falls back to Google Messages (mock channel)
  const sentBefore = SENT.length;
  const otp = await SSAPI.sendOtpText({ phone: SYSUSER, text: 'Your code is 123456' });
  assert.equal(otp.channel, 'text', 'PIN fell back to Google Messages text channel');
  assert.equal(SENT.slice(sentBefore).filter(s => /123456/.test(s.message)).length, 0, 'PIN not sent on any SimpleSender key in private-only mode');
  await until(() => ch.sent.some(s => s.phone === SYSUSER && /123456/.test(s.text || '')), 8000, 'PIN fell back to the paired phone');

  // bulk SimpleSender in private-only mode reaches nobody and spends no private credits
  const prev = await adm.post('/api/bulk/preview', { text: 'bulk hello', channel: 'simplesender' });
  assert.equal(prev.data.count ?? prev.data.recipients?.length ?? 0, 0, 'no bulk SimpleSender recipients in private-only mode');

  await adm.post('/api/simplesender', { mode: 'both', otp_source: 'google' });
});

test('private zero balance: plain stop, recovers after top-up', async () => {
  ACCTS[OWNER_KEY].credits = 0;
  await ownerC.post('/api/u/simplesender/test');   // cache the zero
  await hook({ from: GUEST, to: PRIVNUM, message: 'zero balance words', id: 'priv-zero' }, {}, privHookPath);
  await sleep(700);
  assert.equal(sentTo(GUEST).filter(s => /zero balance/.test(s.message)).length, 0, 'no reply while private balance is zero');
  assert.match(auditText(), /simplesender\.private_no_credits/);
  ACCTS[OWNER_KEY].credits = 800;
  await hook({ from: GUEST, to: PRIVNUM, message: 'topped up words', id: 'priv-topup' }, {}, privHookPath);
  await until(() => sentTo(GUEST, OWNER_KEY).some(s => /echo.*topped up words/.test(s.message)), 8000, 'replies again after top-up');
});

const canRun = !!(process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.46');
test('UI: admin mode + private users, user private page (real Chromium)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    await page.goto(base + '/admin');
    await page.waitForSelector('#login:not(.hidden)');
    await page.click('#chooseAdmin');
    await page.fill('#lUser', 'admin'); await page.fill('#lPass', 'admin-pass-162');
    await page.click('#fPass button[type=submit]');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await page.click('#nav button[data-v="settings"]');
    await page.waitForSelector('#v-settings:not(.hidden)');
    await page.waitForTimeout(600);
    await page.locator('[data-setpage="simplesenderCard"]').click();
    await page.waitForTimeout(800);
    let text = await page.locator('#simplesenderCard').innerText();
    assert.match(text, /System \/ general/);
    assert.match(text, /Private per user/);
    assert.match(text, /Both — general number and private per user/);
    assert.match(text, /no system credits are deducted/);
    assert.match(text, /Warn me when system SimpleSender credits/);
    await page.locator('#ssPrivateSeeUsers').scrollIntoViewIfNeeded();
    await page.click('#ssPrivateSeeUsers');
    await page.waitForTimeout(500);
    text = await page.locator('#ssPrivatePeople').innerText();
    assert.match(text, /Owner One/);
    assert.match(text, /800 SimpleSender credits left/);
    assert.match(text, /Disable private/);
    assert.ok(!text.includes(OWNER_KEY), 'admin UI never shows the private key');
    await page.screenshot({ path: path.join(SHOTS, 'settings-simplesender-mode-phone.png'), fullPage: true });

    // user private page
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctx.addCookies([{ name: 'msa_uid', value: ownerC.session.id, url: base }]);
    const upage = await ctx.newPage();
    await upage.goto(base + '/me#accounts');
    await upage.waitForSelector('#ssCard:not(.hidden)', { timeout: 15000 });
    await upage.waitForTimeout(800);
    const utext = await upage.locator('#ssCard').innerText();
    assert.match(utext, /General number/);
    assert.match(utext, /My private SimpleSender account/);
    assert.match(utext, /800 SimpleSender credits left/);
    assert.match(utext, /Allowed numbers/);
    assert.match(utext, /guest under you/);
    assert.match(utext, /My webhook URL/);
    assert.ok(!utext.includes(OWNER_KEY), 'user UI never shows the private key back');
    await upage.locator('#ssCard').scrollIntoViewIfNeeded();
    await upage.screenshot({ path: path.join(SHOTS, 'user-simplesender-private-phone.png'), fullPage: true });
  } finally { await browser.close(); }
});
