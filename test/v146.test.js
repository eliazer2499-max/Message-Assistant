// 1.1.32: designed emails (HTML + plain text everywhere) and login PINs
// coming FROM the SimpleSender number people text (otp_source), verified
// for user PIN + admin PIN + phone verification; Google source unchanged.
import { setupEnv, until, client } from './helpers.js';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

const SS = { sent: [], mailPosts: [] };
const WA = { sent: [], failSend: null, rejectUserForm: false };
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  let raw = ''; for await (const c of req) raw += c;
  if (url.pathname === '/mail-form') { SS.mailPosts.push({ ct: req.headers['content-type'], raw }); return json(200, { ok: true }); }
  if (url.pathname.startsWith('/agent/v1/')) {
    let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch {}
    if (req.method === 'GET' && url.pathname === '/agent/v1/updates') { res.writeHead(204); return res.end(); }
    if (req.method === 'POST' && url.pathname === '/agent/v1/messages') {
      // LIVE 131009 x2: messaging_product AND to are required on every send
      if (b.messaging_product !== 'whatsapp')
        return json(400, { error: { message: "violated JSON schema constraint 'required' for the JSON field 'messaging_product'", code: 131009 } });
      if (!b.to)
        return json(400, { error: { message: "violated JSON schema constraint 'required' for the JSON field 'to'", code: 131009 } });
      // 1.1.33 LIVE EVIDENCE #3: participant format + creator-only
      if (!/^(agent|user):\d+$/.test(String(b.to)))
        return json(400, { error: { message: 'Invalid participant format; expected "<type>:<int id>", where type = agent|user', code: 131009 } });
      if (b.to !== 'user:50972923564215')
        return json(400, { error: { message: 'Invalid participant: not the creator of this agent', code: 131009 } });
      if (WA.failSend) return json(400, { error: { message: WA.failSend, code: 131009 } });
      WA.sent.push(b);
      return json(200, { messages: [{ id: 'wamid.146.' + WA.sent.length }] });
    }
    if (req.method === 'POST' && url.pathname === '/agent/v1/statuses') return json(200, { success: true });
    return json(404, { error: { message: 'unknown wa path' } });
  }
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (tok !== 'ss-good-key-146') return json(401, { message: 'Invalid API key' });
  let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch {}
  if (req.method === 'GET' && url.pathname === '/v1/messages/credits')
    return json(200, { billingType: 'credits', creditsRemaining: 999, balanceRemaining: null, expiresAt: null });
  if (req.method === 'GET' && url.pathname === '/v1/messages/dedicated-numbers')
    return json(200, { numbers: [{ tollFreeNumberId: 7, phoneNumber: '+18005550146', name: 'Main', isDefault: true }] });
  if (req.method === 'POST' && url.pathname === '/v1/messages/send') {
    SS.sent.push(b); return json(200, { id: 'out-' + SS.sent.length, status: 'queued', to: b.to });
  }
  if (req.method === 'GET' && url.pathname === '/v1/messages')
    return json(200, { messages: [], page: 1, pageSize: 50 });
  return json(404, { message: 'unknown path ' + url.pathname });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

// fake SMTP capturing the DATA block
const SMTP = { mail: [] };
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
      if (mode === 'user') { mode = 'pass'; sock.write('334 UGFzc3dvcmQ6\r\n'); continue; }
      if (mode === 'pass') { mode = ''; sock.write('235 ok\r\n'); continue; }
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

const ADMIN = '+16465550146';
setupEnv('v146', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: ADMIN,
  MSA_SIMPLESENDER_BASE: STUB, MSA_SIMPLESENDER_POLL_MS: '60000',
  MSA_WHATSAPP_BASE: STUB + '/agent/v1', MSA_WHATSAPP_POLL_SECONDS: '1', MSA_WHATSAPP_POLL_GAP_MS: '20', MSA_WHATSAPP_BACKOFF_MS: '50' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const MAIL = await import('../src/mail.js');
const WAAPI = await import('../src/whatsapp.js');
const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); stub.close(); smtpSrv.close(); });
const A = '+17185550461';
auth.setPassword('admin-pass-146', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-146' });

test('renderEmail: designed HTML + plain text, code in both, no external resources, RTL-safe', () => {
  db.setSetting('assistant_name', 'שלום Assistant');
  const { html, text } = MAIL.renderEmail({ subject: 'Your sign-in code — Message Assistant',
    heading: 'Your sign-in code', intro: 'Here is your one-time sign-in code.', code: '123456' });
  assert.match(html, /#0f172a/, 'navy header like the app');
  assert.match(html, /123456/, 'code in HTML');
  assert.match(text, /Your code is 123456/, 'code in plain text');
  assert.match(html, /10 minutes/); assert.match(text, /10 minutes/);
  assert.match(html, /dir="auto"/, 'RTL-safe');
  assert.ok(!/<img|src=|href=|@import|url\(|https?:\/\//.test(html), 'no external images/fonts/links');
  assert.ok(html.includes('שלום Assistant'), 'assistant name from settings');
  const noCode = MAIL.renderEmail({ subject: 'Hi', heading: 'Email works ✓', intro: 'Test.', body: 'All good.' });
  assert.ok(!/letter-spacing:8px/.test(noCode.html), 'no code box without a code');
  assert.match(noCode.text, /All good/);
  db.setSetting('assistant_name', 'Message Assistant');
});

test('form handler payload carries html + text + code (designed verification mail)', async () => {
  await adm.post('/api/email', { method: 'form', form_url: STUB + '/mail-form' });
  await adm.post('/api/settings', { email_login_enabled: '1', new_accounts_approval: '0' });
  SS.mailPosts.length = 0;
  const created = await client(base).post('/api/u/create-account',
    { name: 'Dee', phone: '+17185550462', email: 'dee@example.com', password: 'dee-password-146' });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const post = JSON.parse(SS.mailPosts.at(-1).raw);
  assert.match(post.code, /^\d{6}$/);
  assert.ok(post.html && post.html.includes(post.code), 'html field carries designed mail with code');
  assert.match(post.html, /#0f172a/);
  assert.ok(post.text.includes(post.code) && post.body.includes(post.code), 'plain-text fallback carries code');
  assert.ok(!/<img|src=|https?:\/\//.test(post.html), 'no external resources in form html');
});

test('SMTP sends multipart/alternative: text part + designed HTML part', async () => {
  await adm.post('/api/email', { method: 'smtp', smtp_host: '127.0.0.1', smtp_port: String(SMTP_PORT),
    smtp_secure: 'none', smtp_from: 'assistant@example.com', smtp_user: 'assistant@example.com', smtp_password: 'smtp-pass-146' });
  SMTP.mail.length = 0;
  const t = await adm.post('/api/email/test', { to: 'fls@example.com' });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  const raw = SMTP.mail.join('\n');
  assert.match(raw, /Content-Type: multipart\/alternative; boundary=/);
  assert.match(raw, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(raw, /Content-Type: text\/html; charset=utf-8/);
  const parts = [...raw.matchAll(/Content-Transfer-Encoding: base64\n\n([A-Za-z0-9+/=\n]+)/g)]
    .map(m => Buffer.from(m[1].replace(/\n/g, ''), 'base64').toString('utf8'));
  assert.equal(parts.length, 2, 'two base64 parts');
  assert.match(parts[0], /Email works/, 'plain-text part');
  assert.match(parts[1], /<!DOCTYPE html>/, 'HTML part');
  assert.match(parts[1], /#0f172a/, 'designed navy header in HTML part');
  assert.ok(!/<img|src=|https?:\/\//.test(parts[1]), 'no external resources');
});

test('OTP from SimpleSender number: user PIN + admin PIN + phone verify all carry dedicatedNumber', async () => {
  const save = await adm.post('/api/simplesender', { enabled: true, api_key: 'ss-good-key-146' });
  assert.equal(save.data.simplesender.test.ok, true, JSON.stringify(save.data));
  assert.equal(save.data.simplesender.number, '+18005550146');
  await adm.post('/api/settings', { otp_source: 'simplesender' });
  // approved user
  const ua = users.arrive({ phone: A, name: 'Ay', text: 'hi' }).user;
  users.approve(ua.id, 'test');
  const clear = () => { db.run('DELETE FROM user_codes'); db.run('DELETE FROM admin_codes');
    db.run("DELETE FROM attempts WHERE kind LIKE 'u%' OR kind LIKE 'code%'"); };
  // 1) user login PIN
  clear(); SS.sent.length = 0;
  await client(base).post('/api/u/login/code', { phone: A, via: 'text' });
  const userPin = await until(() => SS.sent.find(s => s.to === A && /code is \d{6}/.test(s.message)), 5000, 'user PIN by SimpleSender');
  assert.equal(userPin.dedicatedNumber, '+18005550146', 'user PIN comes FROM the number people text');
  // 2) admin PIN
  clear(); SS.sent.length = 0;
  await client(base).post('/api/login/code', { phone: ADMIN });
  const adminPin = await until(() => SS.sent.find(s => s.to === ADMIN && /admin code is \d{6}/.test(s.message)), 5000, 'admin PIN by SimpleSender');
  assert.equal(adminPin.dedicatedNumber, '+18005550146', 'admin PIN comes FROM the number people text');
  // 3) phone verification (create account with email, phone verify required)
  await adm.post('/api/email', { method: 'form', form_url: STUB + '/mail-form' });
  await adm.post('/api/settings', { email_phone_verify_required: '1' });
  clear(); SS.sent.length = 0;
  const B = '+17185550463';
  const created = await client(base).post('/api/u/create-account',
    { name: 'Bee', phone: B, email: 'bee146@example.com', password: 'bee-password-146' });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.needs_phone_code, true);
  const verifyPin = await until(() => SS.sent.find(s => s.to === B && /code is \d{6}/.test(s.message)), 5000, 'phone-verify PIN by SimpleSender');
  assert.equal(verifyPin.dedicatedNumber, '+18005550146', 'verification PIN comes FROM the number people text');
});

test('OTP from Google Messages: PIN goes by the paired phone, not SimpleSender', async () => {
  await adm.post('/api/settings', { otp_source: 'google' });
  db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
  SS.sent.length = 0;
  const gmBefore = ch.sent.length;
  await client(base).post('/api/u/login/code', { phone: A, via: 'text' });
  await until(() => ch.sent.slice(gmBefore).some(s => s.phone === A && /code is \d{6}/.test(s.text || '')),
    5000, 'PIN by Google Messages');
  assert.equal(SS.sent.filter(s => /code is \d{6}/.test(s.message || '')).length, 0,
    'no PIN by SimpleSender when source is Google');
});


test('WhatsApp 1.1.33: no inbound = waiting, no send; learned recipient = confirmation; failure = error', async () => {
  const ua = users.userByPhone(A);
  WA.sent.length = 0; WA.failSend = null;
  db.run('UPDATE users SET whatsapp_recipient=NULL WHERE id=?', ua.id);
  const r = await WAAPI.connect(ua.id, 'wa-token-146-good');
  assert.equal(r.test.ok, true, JSON.stringify(r.test));
  assert.equal(r.test.waiting, true, 'token validated by poll, waiting for first hi');
  assert.match(r.test.message, /Token works/);
  assert.equal(WA.sent.length, 0, 'NO confirmation send attempted before any inbound (live participant-format)');
  assert.equal(WAAPI.status(ua.id).state, 'waiting');
  assert.equal(WAAPI.isConnected(ua.id), false, 'cannot send yet — PIN/bulk must fall back');
  // recipient learned (as an inbound would teach it): test sends Connected to user:<id>
  db.run("UPDATE users SET whatsapp_recipient='user:50972923564215' WHERE id=?", ua.id);
  const good = await WAAPI.testConnection(ua.id);
  assert.equal(good.ok, true, JSON.stringify(good));
  const conf = WA.sent.find(x => /Connected/.test(x.text?.body || ''));
  assert.ok(conf, 'confirmation sent once recipient known');
  assert.equal(conf.to, 'user:50972923564215');
  assert.equal(conf.messaging_product, 'whatsapp');
  assert.equal(WAAPI.status(ua.id).state, 'connected');
  // failed test send: status must be error with full reason, not Connected
  db.run('UPDATE users SET whatsapp_hi_sent_at=NULL WHERE id=?', ua.id);   // 1.1.37 dedupe: allow this press to attempt the send
  WA.failSend = "violated JSON schema constraint 'required' for the JSON field 'messaging_product', please check the JSON schema";
  const bad = await WAAPI.testConnection(ua.id);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /messaging_product/);
  const st = WAAPI.status(ua.id);
  assert.equal(st.state, 'error', 'card must not claim Connected when the send failed');
  assert.equal(WAAPI.isConnected(ua.id), false);
  WA.failSend = null;
  db.run('UPDATE users SET whatsapp_hi_sent_at=NULL WHERE id=?', ua.id);
  const good2 = await WAAPI.testConnection(ua.id);
  assert.equal(good2.ok, true);
  assert.equal(WAAPI.status(ua.id).state, 'connected', 'success restores Connected');
  WAAPI.disconnect(ua.id);
});
