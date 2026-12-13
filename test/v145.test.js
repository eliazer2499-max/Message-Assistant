// 1.1.31: SimpleSender texting + credits + email sign-in.
// Fake SimpleSender (documented shapes), fake form mail handler, fake SMTP.
// Live SimpleSender / live mail remain untested until FLS pastes a real key
// and a real mail setup — the check: paste key -> test ✓ -> text the number.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---- fake SimpleSender + fake form mail handler (one server) ----
const SS = { sent: [], uploads: [], inbound: [], mailPosts: [] };
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  let raw = ''; for await (const c of req) raw += c;
  if (url.pathname === '/mail-form') { SS.mailPosts.push({ ct: req.headers['content-type'], raw }); return json(200, { ok: true }); }
  if (url.pathname === '/mail-form-needs-form') {
    SS.mailPosts.push({ ct: req.headers['content-type'], raw });
    if ((req.headers['content-type'] || '').includes('json')) return json(400, { error: 'form fields please' });
    return json(200, { ok: true });
  }
  if (url.pathname === '/img.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(Buffer.from([137, 80, 78, 71])); }
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (tok !== 'ss-good-key-145') return json(401, { message: 'Invalid API key' });
  let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch {}
  if (req.method === 'GET' && url.pathname === '/v1/messages/credits')
    return json(200, { billingType: 'credits', creditsRemaining: 4321, balanceRemaining: 12.5, expiresAt: null });
  if (req.method === 'GET' && url.pathname === '/v1/messages/dedicated-numbers')
    return json(200, { numbers: [{ tollFreeNumberId: 7, phoneNumber: '+18005550145', name: 'Main', isDefault: true }] });
  if (req.method === 'POST' && url.pathname === '/v1/messages/send') {
    SS.sent.push(b);
    return json(200, { id: 'out-' + SS.sent.length, status: 'queued', to: b.to });
  }
  if (req.method === 'POST' && url.pathname === '/v1/messages/upload-image') {
    SS.uploads.push(raw);
    if (!/name="file"/.test(raw)) return json(400, { message: 'file field missing' });
    return json(200, { url: 'https://cdn.example.test/pic-' + SS.uploads.length + '.png', publicId: 'p' + SS.uploads.length });
  }
  if (req.method === 'GET' && url.pathname === '/v1/messages')
    return json(200, { messages: SS.inbound, page: 1, pageSize: 50 });
  return json(404, { message: 'unknown path ' + url.pathname });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

// ---- fake SMTP (no TLS, AUTH LOGIN) ----
const SMTP = { mail: [], auth: [] };
const smtpSrv = net.createServer((sock) => {
  sock.write('220 fake ESMTP\r\n');
  let buf = '', mode = '';
  sock.on('data', (d) => {
    buf += d.toString();
    for (;;) {
      const i = buf.indexOf('\r\n'); if (i < 0) break;
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (mode === 'data') {
        if (line === '.') { mode = ''; sock.write('250 queued\r\n'); }
        else SMTP.mail.push(line);
        continue;
      }
      if (mode === 'user') { SMTP.auth.push(Buffer.from(line, 'base64').toString()); mode = 'pass'; sock.write('334 UGFzc3dvcmQ6\r\n'); continue; }
      if (mode === 'pass') { SMTP.auth.push(Buffer.from(line, 'base64').toString()); mode = ''; sock.write('235 ok\r\n'); continue; }
      const cmd = line.split(' ')[0].toUpperCase();
      if (cmd === 'EHLO') sock.write('250-fake\r\n250 AUTH LOGIN\r\n');
      else if (cmd === 'AUTH') { mode = 'user'; sock.write('334 VXNlcm5hbWU6\r\n'); }
      else if (cmd === 'MAIL' || cmd === 'RCPT') sock.write('250 ok\r\n');
      else if (cmd === 'DATA') { mode = 'data'; sock.write('354 go\r\n'); }
      else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
      else sock.write('250 ok\r\n');
    }
  });
});
await new Promise(r => smtpSrv.listen(0, '127.0.0.1', r));
const SMTP_PORT = smtpSrv.address().port;

const ADMIN = '+16465550145';
setupEnv('v145', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: ADMIN,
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
const { enqueueText } = await import('../src/outbox.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); stub.close(); smtpSrv.close(); });
const A = '+17185550451', B = '+17185550452';
auth.setPassword('admin-pass-145', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-145' });
const auditText = () => db.all('SELECT action, detail FROM audit').map(x => x.action + ' ' + x.detail).join('\n');
const ssTexts = (to) => SS.sent.filter(s => s.to === to).map(s => s.message || '');
const hook = (payload, headers = {}) => fetch(base + '/webhooks/simplesender', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });

test('segments: GSM-7 160/153, extension chars count 2, Unicode 70/67', () => {
  assert.deepEqual(CREDITS.segments('hello'), { segments: 1, unicode: false, units: 5 });
  assert.equal(CREDITS.segments('a'.repeat(160)).segments, 1);
  assert.equal(CREDITS.segments('a'.repeat(161)).segments, 2);
  assert.equal(CREDITS.segments('a'.repeat(306)).segments, 2);
  assert.equal(CREDITS.segments('a'.repeat(307)).segments, 3);
  assert.equal(CREDITS.segments('{'.repeat(80)).segments, 1, '80 extension chars = 160 septets');
  assert.equal(CREDITS.segments('{'.repeat(81)).segments, 2);
  assert.equal(CREDITS.segments('שלום').unicode, true);
  assert.equal(CREDITS.segments('א'.repeat(70)).segments, 1);
  assert.equal(CREDITS.segments('א'.repeat(71)).segments, 2);
  assert.equal(CREDITS.segments('😀'.repeat(35)).segments, 1, 'emoji = 2 units each');
  assert.equal(CREDITS.segments('😀'.repeat(36)).segments, 2);
  assert.equal(CREDITS.costOf('hi').cost, 1);
  assert.equal(CREDITS.costOf('', { mms: true }).cost, 3, 'MMS default 3');
});

test('key test on entry: refusal shown plainly, then connected with credits + numbers', async () => {
  const badSave = await adm.post('/api/simplesender', { enabled: true, api_key: 'ss-bad-key' });
  assert.equal(badSave.data.simplesender.test.ok, false);
  assert.match(badSave.data.simplesender.test.error, /refused the key \(401\)/);
  assert.ok(!JSON.stringify(badSave.data).includes('ss-bad-key'), 'key never shown back');
  const good = await adm.post('/api/simplesender', { enabled: true, api_key: 'ss-good-key-145' });
  assert.equal(good.data.simplesender.test.ok, true, JSON.stringify(good.data));
  assert.match(good.data.simplesender.test.message, /Connected ✓/);
  assert.match(good.data.simplesender.test.message, /4321/);
  assert.equal(good.data.simplesender.number, '+18005550145', 'default dedicated number picked');
  assert.equal(good.data.simplesender.credits.creditsRemaining, 4321);
  assert.ok(!auditText().includes('ss-good-key-145'), 'key never in Activity');
  const again = await adm.post('/api/simplesender/test');
  assert.equal(again.data.simplesender.test.ok, true, 'Test connection anytime');
});

test('webhook: unknown shape logged, wrong secret refused, absent secret accepted + flagged', async () => {
  const unk = await hook({ something: 'else', nested: { x: 1 } });
  assert.equal(unk.status, 200);
  assert.match(auditText(), /simplesender\.unknown_shape/);
  const gen = await adm.post('/api/simplesender/webhook-secret');
  const secret = gen.data.simplesender.webhook_secret;
  assert.ok(secret.length >= 16);
  const wrong = await hook({ from: A, message: 'hi', id: 'w-wrong' }, { 'x-webhook-secret': 'nope' });
  assert.equal(wrong.status, 401);
  assert.match(auditText(), /simplesender\.webhook_refused/);
  // correct secret works (message from A: pending -> waiting reply by SimpleSender)
  const ok = await hook({ from: A, message: 'hello there', id: 'w-1' }, { 'x-webhook-secret': secret });
  assert.equal(ok.status, 200);
  await until(() => ssTexts(A).some(t => /waiting for approval/.test(t)), 5000, 'waiting reply by SimpleSender');
  assert.match(auditText(), /simplesender\.webhook_received/);
});

test('chat via SimpleSender: approve -> welcome there, echo reply, credits in+out, BALANCE free', async () => {
  const ua = users.userByPhone(A);
  await adm.post(`/api/users/${ua.id}/approve`);
  await until(() => ssTexts(A).some(t => /You are approved/.test(t)), 5000, 'welcome by SimpleSender');
  const before = CREDITS.balanceOf(users.userById(ua.id));
  await hook({ sender: A, text: 'hello', messageId: 'w-2' });   // alternate spellings, no secret
  await until(() => ssTexts(A).some(t => t === 'echo: hello'), 5000, 'brain reply by SimpleSender');
  const after = CREDITS.balanceOf(users.userById(ua.id));
  assert.equal(before - after, 2, '1 segment in + 1 segment out');
  const job = db.get("SELECT channel FROM jobs WHERE user_id=? ORDER BY id DESC LIMIT 1", ua.id);
  assert.equal(job.channel, 'simplesender', 'channel recorded for analytics');
  const msgRow = db.get("SELECT channel, credit_cost FROM messages WHERE user_id=? AND role='user' ORDER BY id DESC LIMIT 1", ua.id);
  assert.equal(msgRow.channel, 'simplesender'); assert.equal(msgRow.credit_cost, 1, 'cost in history');
  await hook({ from: A, body: 'BALANCE', id: 'w-3' });
  const bal = await until(() => ssTexts(A).find(t => /credit balance is/.test(t)), 5000, 'BALANCE answer');
  assert.match(bal, new RegExp('balance is ' + after + ' credits'));
  assert.equal(CREDITS.balanceOf(users.userById(ua.id)), after, 'BALANCE is free');
  assert.match(auditText(), /no shared secret/, 'absent secret flagged in Activity');
});

test('MMS in (picture heard/seen pipeline) and out (upload-image); audio file refused in plain words, never a link', async () => {
  const ua = users.userByPhone(A);
  const before = CREDITS.balanceOf(users.userById(ua.id));
  await hook({ from: A, message: 'look at this', id: 'w-4', imageUrl: STUB + '/img.png' });
  await until(() => ssTexts(A).some(t => /echo: look at this/.test(t)), 5000, 'MMS answered');
  const mid = CREDITS.balanceOf(users.userById(ua.id));
  assert.equal(before - mid, 3 + 1, 'MMS in = 3 flat, reply 1 segment out');
  // outgoing picture
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msa-ss-'));
  const pic = path.join(dir, 'pic.png'); fs.writeFileSync(pic, Buffer.from([137, 80, 78, 71]));
  enqueueText({ userId: ua.id, channel: 'simplesender', text: 'your picture', media: pic, mediaUrl: '/m/x/pic.png' });
  const sentPic = await until(() => SS.sent.find(s => s.imageUrl), 5000, 'MMS out');
  assert.match(sentPic.imageUrl, /cdn\.example\.test/);
  assert.equal(sentPic.dedicatedNumber, '+18005550145');
  assert.equal(mid - CREDITS.balanceOf(users.userById(ua.id)), 3, 'MMS out = 3');
  assert.ok(SS.uploads.length >= 1 && /name="file"/.test(SS.uploads[0]), 'uploaded as multipart file');
  // outgoing audio: plain notice, no link, no charge for the notice
  const balBefore = CREDITS.balanceOf(users.userById(ua.id));
  const mp3 = path.join(dir, 'voice.mp3'); fs.writeFileSync(mp3, Buffer.from([1, 2, 3]));
  enqueueText({ userId: ua.id, channel: 'simplesender', text: ' ', media: mp3, mediaUrl: '/m/x/voice.mp3' });
  const note = await until(() => ssTexts(A).find(t => /only send pictures and words/.test(t)), 5000, 'plain-words media notice');
  assert.ok(!/https?:\/\//.test(note), 'never a link');
  assert.equal(CREDITS.balanceOf(users.userById(ua.id)), balBefore, 'notice is free');
});

test('out of credits: crossing message served, next recorded + one free notice, grant restores', async () => {
  const ua = users.userByPhone(A);
  const set = await adm.post(`/api/users/${ua.id}/credits`, { set: 1 });
  assert.equal(set.data.balance, 1);
  assert.match(auditText(), /credits\.set/);
  const long = 'a'.repeat(200);   // 2 segments in, crosses zero
  await hook({ from: A, message: long, id: 'w-5' });
  await until(() => ssTexts(A).some(t => t.startsWith('echo: aaaa')), 5000, 'crossing message still served');
  assert.ok(CREDITS.balanceOf(users.userById(ua.id)) < 0);
  const jobsBefore = db.get('SELECT COUNT(*) AS n FROM jobs WHERE user_id=?', ua.id).n;
  await hook({ from: A, message: 'are you there', id: 'w-6' });
  await until(() => ssTexts(A).some(t => /out of credits/.test(t)), 5000, 'out-of-credits notice');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM jobs WHERE user_id=?', ua.id).n, jobsBefore, 'no brain job while out');
  assert.ok(db.get("SELECT id FROM messages WHERE user_id=? AND text='are you there'", ua.id), 'incoming recorded');
  const notices = ssTexts(A).filter(t => /out of credits/.test(t)).length;
  await hook({ from: A, message: 'hello again', id: 'w-7' });
  await sleep(300);
  assert.equal(ssTexts(A).filter(t => /out of credits/.test(t)).length, notices, 'notice rate-limited');
  const grant = await adm.post(`/api/users/${ua.id}/credits`, { add: 50 });
  assert.ok(grant.data.balance > 40);
  assert.match(auditText(), /credits\.grant/);
  await hook({ from: A, message: 'back again', id: 'w-8' });
  await until(() => ssTexts(A).some(t => t === 'echo: back again'), 5000, 'served again after top-up');
  // admin number exempt
  const adminUser = users.arrive({ phone: ADMIN, name: 'Admin', text: 'hi' }).user;
  users.approve(adminUser.id, 'test');
  const balA = CREDITS.balanceOf(users.userById(adminUser.id));
  await hook({ from: ADMIN, message: 'admin hello', id: 'w-9' });
  await until(() => ssTexts(ADMIN).some(t => /echo: admin hello/.test(t)), 5000, 'admin answered');
  assert.equal(CREDITS.balanceOf(users.userById(adminUser.id)), balA, 'admin exempt from credits');
});

test('polling fallback + dedupe vs webhook', async () => {
  SS.inbound = [
    { id: 'p-1', from: A, message: 'from polling', direction: 'inbound', createdAt: new Date().toISOString() },
    { id: 'p-out', from: '+18005550145', to: A, message: 'our own send', direction: 'outbound', createdAt: new Date().toISOString() },
  ];
  const r = await SSAPI.pollOnce();
  assert.equal(r.handled, 1, 'only the inbound one handled');
  await until(() => ssTexts(A).some(t => t === 'echo: from polling'), 5000, 'poll reply');
  const again = await SSAPI.pollOnce();
  assert.equal(again.handled, 0, 'poll dedupe');
  const dup = await hook({ from: A, message: 'from polling', id: 'p-1' });
  assert.equal(dup.status, 200);
  await sleep(300);
  assert.equal(ssTexts(A).filter(t => t === 'echo: from polling').length, 1, 'webhook dedupe vs poll');
  SS.inbound = [];
});

test('OTP source SimpleSender: PIN by SimpleSender, no credit cost; broken -> fallback + Activity', async () => {
  await adm.post('/api/settings', { otp_source: 'simplesender' });
  const ua = users.userByPhone(A);
  const bal = CREDITS.balanceOf(users.userById(ua.id));
  db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
  const c = client(base);
  const before = SS.sent.length;
  await c.post('/api/u/login/code', { phone: A, via: 'text' });
  const pinMsg = await until(() => SS.sent.slice(before).find(s => s.to === A && /code is \d{6}/.test(s.message)), 5000, 'PIN by SimpleSender');
  const code = /(\d{6})/.exec(pinMsg.message)[1];
  const v = await c.post('/api/u/login/verify', { phone: A, code });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal(CREDITS.balanceOf(users.userById(ua.id)), bal, 'PIN never deducts credits');
  const me = (await c.get('/api/u/me')).data;
  assert.equal(me.credits.balance, bal, 'balance on account page');
  assert.equal(me.simplesender.number, '+18005550145');
  // break the key: PIN falls back to Google Messages (mock channel)
  await adm.post('/api/simplesender', { api_key: 'ss-broken-key' });
  db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
  const gmBefore = ch.sent.length;
  await client(base).post('/api/u/login/code', { phone: A, via: 'text' });
  await until(() => ch.sent.slice(gmBefore).some(s => s.phone === A && /code is \d{6}/.test(s.text || '')), 5000, 'fallback PIN by Google Messages');
  assert.match(auditText(), /otp\.simplesender_failed_fallback/);
  // admin PIN also via OTP source (still broken -> fallback, never lost)
  db.run('DELETE FROM admin_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'code%'");
  const gm2 = ch.sent.length;
  await client(base).post('/api/login/code', { phone: ADMIN });
  await until(() => ch.sent.slice(gm2).some(s => s.phone === ADMIN && /admin code is \d{6}/.test(s.text || '')), 5000, 'admin PIN fallback');
  // restore
  await adm.post('/api/simplesender', { api_key: 'ss-good-key-145' });
  await adm.post('/api/settings', { otp_source: 'google' });
});

test('bulk + analytics gain SimpleSender and credits', async () => {
  const prev = await adm.post('/api/bulk/preview', { text: 'hello everyone', channel: 'simplesender' });
  assert.ok(prev.data.by_channel.simplesender >= 1, JSON.stringify(prev.data));
  assert.ok(prev.data.recipients.some(r => r.channel === 'simplesender'));
  const an = (await adm.get('/api/analytics?range=7')).data;
  assert.ok(an.by_channel.some(x => x.label === 'SimpleSender' && x.value >= 1));
  assert.ok(an.credits.used > 0 && an.credits.by_user.length >= 1 && an.credits.per_day.length === 7);
  assert.ok(an.credits.simplesender_in >= 1 && an.credits.simplesender_out >= 1);
});

test('email: off hides everything; form mail + on -> create/verify/sign-in/reset; duplicate refused', async () => {
  let me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.email, false, 'email off: no email sign-in');
  assert.equal(me.login.google, false);
  const mailSave = await adm.post('/api/email', { method: 'form', form_url: STUB + '/mail-form' });
  assert.equal(mailSave.data.email.configured, true);
  me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.email, false, 'mail set up but switch off: still hidden');
  await adm.post('/api/settings', { email_login_enabled: '1', new_accounts_approval: '0' });
  me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.email, true); assert.equal(me.login.email_password, true); assert.equal(me.login.email_code, true);
  // create with email + phone + password: both codes needed
  const c = client(base);
  SS.mailPosts.length = 0;
  const gmBefore = ch.sent.length;
  const created = await c.post('/api/u/create-account',
    { name: 'Bee', phone: B, email: 'bee@example.com', password: 'bee-password-145' });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.needs_email_code, true);
  assert.equal(created.data.needs_phone_code, true, 'phone must be verified (admin setting)');
  const mailPost = JSON.parse(SS.mailPosts.at(-1).raw);
  assert.equal(mailPost.to, 'bee@example.com');
  assert.match(mailPost.code, /^\d{6}$/, 'code field for the form handler');
  const pinText = await until(() => ch.sent.slice(gmBefore).find(s => s.phone === B && /code is \d{6}/.test(s.text || '')), 5000, 'phone PIN');
  const verified = await c.post('/api/u/create-account/verify',
    { phone: B, email_code: mailPost.code, phone_code: /(\d{6})/.exec(pinText.text)[1] });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  const meB = (await c.get('/api/u/me')).data;
  assert.equal(meB.email.address, 'bee@example.com'); assert.equal(meB.email.verified, true);
  // duplicate email for another phone -> designed error
  const dup = await client(base).post('/api/u/create-account',
    { name: 'Copy', phone: '+17185550453', email: 'bee@example.com', password: 'copy-password-1' });
  assert.equal(dup.status, 409); assert.match(dup.data.error, /already used by another account/);
  // sign in email + password; wrong password refused
  const c2 = client(base);
  assert.equal((await c2.post('/api/u/login/email-password', { email: 'bee@example.com', password: 'wrong-password' })).status, 401);
  assert.equal((await c2.post('/api/u/login/email-password', { email: 'bee@example.com', password: 'bee-password-145' })).status, 200);
  // sign in with emailed code
  SS.mailPosts.length = 0;
  const c3 = client(base);
  await c3.post('/api/u/login/email-code', { email: 'bee@example.com' });
  const codePost = JSON.parse(SS.mailPosts.at(-1).raw);
  assert.equal((await c3.post('/api/u/login/email-code/verify', { email: 'bee@example.com', code: codePost.code })).status, 200);
  // password reset by email
  SS.mailPosts.length = 0;
  await client(base).post('/api/u/password-reset', { email: 'bee@example.com' });
  const resetPost = JSON.parse(SS.mailPosts.at(-1).raw);
  const reset = await client(base).post('/api/u/password-reset/confirm',
    { email: 'bee@example.com', code: resetPost.code, password: 'bee-new-password' });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  assert.equal((await client(base).post('/api/u/login/email-password',
    { email: 'bee@example.com', password: 'bee-new-password' })).status, 200);
  assert.ok(!auditText().includes(mailPost.code), 'email codes never in Activity');
});

test('SMTP: save tests on entry, test-send mails; form fallback to form-encoded', async () => {
  const save = await adm.post('/api/email', { method: 'smtp', smtp_host: '127.0.0.1', smtp_port: String(SMTP_PORT),
    smtp_secure: 'none', smtp_from: 'assistant@example.com', smtp_user: 'assistant@example.com', smtp_password: 'smtp-pass-145' });
  assert.equal(save.data.email.test.ok, true, JSON.stringify(save.data));
  assert.ok(!JSON.stringify(save.data).includes('smtp-pass-145'), 'SMTP password never shown back');
  assert.deepEqual(SMTP.auth, ['assistant@example.com', 'smtp-pass-145']);
  SMTP.mail.length = 0;
  const t = await adm.post('/api/email/test', { to: 'fls@example.com' });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  // 1.1.32: designed test mail — subject is UTF-8 encoded-word (✓), body multipart/alternative
  assert.ok(SMTP.mail.some(l => /^Subject: (=\?UTF-8\?B\?|.*Message Assistant)/.test(l)), 'test mail sent by SMTP');
  assert.ok(SMTP.mail.some(l => /multipart\/alternative/.test(l)), 'designed HTML + text parts');
  assert.match(auditText(), /email\.sent/);
  // form handler that refuses JSON -> form-encoded fallback with same fields
  SS.mailPosts.length = 0;
  await adm.post('/api/email', { method: 'form', form_url: STUB + '/mail-form-needs-form' });
  const t2 = await adm.post('/api/email/test', { to: 'fls@example.com' });
  assert.equal(t2.status, 200, JSON.stringify(t2.data));
  assert.equal(SS.mailPosts.length, 2, 'JSON first, then form-encoded');
  assert.match(SS.mailPosts[1].ct, /x-www-form-urlencoded/);
  assert.match(SS.mailPosts[1].raw, /to=fls%40example\.com/);
});

test('Google only when email on + mail set up + key saved; email off hides fields again', async () => {
  await adm.post('/api/integrations/google', { client_id: '123456-test.apps.googleusercontent.com', client_secret: 'test-secret-145' });
  await adm.post('/api/settings', { login_google_enabled: '1' });
  let me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.google, true, 'email on + mail + key -> Google shows');
  await adm.post('/api/settings', { email_login_enabled: '0' });
  me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.email, false);
  assert.equal(me.login.google, false, 'email off -> no Google button');
  const start = await client(base).post('/api/u/login/google');
  assert.equal(start.status, 409);
  await adm.post('/api/settings', { email_login_enabled: '1', login_google_enabled: '0' });
});
