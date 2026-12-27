// 1.1.24: user accounts + WhatsApp agent connect + temporary login password + PIN channel choice.
// The WhatsApp side runs against a FAKE agent API (a local stub implementing /updates, /messages,
// /statuses, /media) — no live WhatsApp token exists here, so the real Meta route is untested live.
// The evidence that settles it: FLS creates an agent in WhatsApp, pastes the token, says hi there.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---- fake WhatsApp agent API ----
const agents = new Map();   // token -> { seq, updates:[], sent:[], statuses:[], polls:[], conflict, failMedia }
const agentOf = (tok) => {
  if (!agents.has(tok)) agents.set(tok, { seq: 0, updates: [], sent: [], statuses: [], polls: [], conflict: false, failMedia: false });
  return agents.get(tok);
};
const mediaFiles = new Map();   // id -> { buf, mime, name, authSeen }
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
  if (url.pathname.startsWith('/mediafile/')) {
    const f = mediaFiles.get(url.pathname.slice(11));
    if (!f) return json(404, { error: 'no' });
    f.authSeen = req.headers.authorization || '';
    res.writeHead(200, { 'Content-Type': f.mime }); return res.end(f.buf);
  }
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!tok) return json(401, { error: { message: 'no token' } });
  const a = agentOf(tok);
  const body = await new Promise(r => { let d = ''; req.on('data', c => d += c); req.on('end', () => r(d)); });
  let b = {}; try { b = body ? JSON.parse(body) : {}; } catch { b = {}; }
  if (req.method === 'GET' && url.pathname === '/agent/v1/updates') {
    a.polls.push(url.searchParams.get('offset') || '');
    if (a.conflict) return json(409, { error: { message: 'another poller' } });
    const off = Number(url.searchParams.get('offset') || 0);
    const fresh = a.updates.filter(u => u.seq > off);
    if (!fresh.length) { res.writeHead(204); return res.end(); }
    // 1.1.30: REAL Meta shape {messages:[{from,id,type,text:{body}}], statuses, next_offset}
    const messages = fresh.map(u => { const o = u.obj;
      if (o.media_id) return { from: 'user:50972923564215', id: o.id, timestamp: String(Math.floor(Date.now()/1000)), type: o.type, [o.type]: { id: o.media_id, mime_type: o.mime_type } };
      return { from: 'user:50972923564215', id: o.id, timestamp: String(Math.floor(Date.now()/1000)), type: 'text', text: { body: o.text } }; });
    return json(200, { object: 'whatsapp_business_account', entry: [{ id: '123', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: '1' }, contacts: [{ wa_id: 'user:50972923564215' }], messages: messages, statuses: [] } }] }], next_offset: fresh[fresh.length - 1].seq });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/media') {
    if (a.failMedia) return json(400, { error: { message: 'media refused (stub)' } });
    a.lastUpload = (/filename="([^"]+)"/.exec(body) || [])[1] || '';
    return json(200, { id: 'up-' + (++a.seq) });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/messages') {
    // 1.1.31 LIVE EVIDENCE: real Meta refuses sends without messaging_product (400, code 131009)
    if (b.messaging_product !== 'whatsapp')
      return json(400, { error: { message: "Your request has violated JSON schema constraint 'required' for the JSON field 'messaging_product', please check the JSON schema", code: 131009 } });
    // 1.1.32 LIVE EVIDENCE #2: 'to' is required on EVERY send too (same 131009)
    if (!b.to)
      return json(400, { error: { message: "Your request has violated JSON schema constraint 'required' for the JSON field 'to', please check the JSON schema", code: 131009 } });
    // 1.1.33 LIVE EVIDENCE #3: 'to' must be "<type>:<int id>" (agent|user) — bare phone refused
    if (!/^(agent|user):\d+$/.test(String(b.to)))
      return json(400, { error: { message: 'Invalid participant format; expected "<type>:<int id>", where type = agent|user', code: 131009 } });
    if (b.to !== 'user:50972923564215')
      return json(400, { error: { message: 'Invalid participant: not the creator of this agent', code: 131009 } });
    // normalize real shape {to,type,text:{body}} / {type,image:{id}} for the assertions below
    const norm = { ...b, text: b.text && typeof b.text === 'object' ? b.text.body : b.text,
      media: b[b.type] && b.type !== 'text' ? { data: 'x', filename: b[b.type].filename || a.lastUpload || '', id: b[b.type].id } : undefined };
    a.sent.push(norm); return json(200, { messages: [{ id: 'wamid.sent' + a.sent.length }], contacts: [{ wa_id: 'user:50972923564215' }] });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/statuses') {
    if (b.messaging_product !== 'whatsapp')
      return json(400, { error: { message: "Your request has violated JSON schema constraint 'required' for the JSON field 'messaging_product'", code: 131009 } });
    a.statuses.push(b); return json(200, { ok: true }); }
  if (req.method === 'GET' && url.pathname.startsWith('/agent/v1/media/')) {
    const id = decodeURIComponent(url.pathname.slice(16));
    const f = mediaFiles.get(id);
    if (!f) return json(404, { error: { message: 'no media' } });
    return json(200, { url: `http://localhost:${stub.address().port}/mediafile/${id}`, mime_type: f.mime, filename: f.name });
  }
  return json(404, { error: { message: 'unknown path ' + url.pathname } });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const pushUpdate = (tok, obj) => { const a = agentOf(tok); a.updates.push({ seq: ++a.seq, obj }); };

const ADMIN = '+16465550100';
setupEnv('v137', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: ADMIN,
  MSA_WHATSAPP_BASE: `http://127.0.0.1:${stub.address().port}/agent/v1`,
  MSA_WHATSAPP_POLL_SECONDS: '1', MSA_WHATSAPP_POLL_GAP_MS: '20', MSA_WHATSAPP_BACKOFF_MS: '50' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const db = await import('../src/db.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const portal = await import('../src/portal.js');
const WA = await import('../src/whatsapp.js');
const { enqueueText } = await import('../src/outbox.js');
const { approveAndWelcome } = await import('../src/router.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); stub.close(); });
const A = '+17185550301', B = '+17185550302', C = '+17185550303', D = '+17185550304', E = '+17185550305';
const texts = (p) => ch.sent.filter(s => s.phone === p && s.text).map(s => s.text);
const clearCodes = () => { db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%' OR kind LIKE 'temp%'"); };
async function signIn(phone) {
  clearCodes();
  const c = client(base);
  const before = texts(phone).length;
  await c.post('/api/u/login/code', { phone });
  const t = await until(() => texts(phone).slice(before).find(x => /web chat code is \d{6}/.test(x)), 5000, 'PIN text');
  const v = await c.post('/api/u/login/verify', { phone, code: /(\d{6})/.exec(t)[1] });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  return c;
}
auth.setPassword('admin-pass-123', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-123' });
let ua, ca;

test('setup: an existing texter with history and a note', async () => {
  ch.inject({ phone: A, text: 'hi' });
  ua = await until(() => users.userByPhone(A));
  approveAndWelcome(ua.id);
  await until(() => texts(A).some(t => /approved/i.test(t)));
  db.run('INSERT INTO memory(user_id, fact, ts) VALUES(?,?,?)', ua.id, 'likes tea', Date.now());
  ca = await signIn(A);
});

test('create account links the existing person — history and notes preserved', async () => {
  const msgs = db.get('SELECT COUNT(*) AS n FROM messages WHERE user_id=?', ua.id).n;
  const r = await client(base).post('/api/u/create-account', { phone: A, name: 'Ay' });
  assert.equal(r.status, 200); assert.equal(r.data.status, 'approved');
  assert.equal(users.userByPhone(A).id, ua.id, 'same row, not a duplicate');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM messages WHERE user_id=?', ua.id).n, msgs);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory WHERE user_id=?', ua.id).n, 1);
  const chat = (await ca.get('/api/u/chat')).data.items;
  assert.ok(chat.length >= 1, 'chat in the app still shows the old conversation');
});

test('approval ON: a new account waits, cannot sign in, then admin approves', async () => {
  const r = await client(base).post('/api/u/create-account', { phone: C, name: 'Cee' });
  assert.equal(r.data.status, 'pending');
  assert.match(r.data.message, /waiting for the admin/);
  const c = client(base); clearCodes();
  const code = await c.post('/api/u/login/code', { phone: C });
  assert.equal(code.data.message, portal.SAME);
  await sleep(150);
  assert.equal(texts(C).filter(t => /code/.test(t)).length, 0, 'no PIN while pending');
  const uc = users.userByPhone(C);
  const list = (await adm.get('/api/users?status=pending')).data.users;
  assert.ok(list.some(u => u.id === uc.id), 'pending account shows in People');
  await adm.post(`/api/users/${uc.id}/approve`);
  const cc = await signIn(C);
  assert.equal((await cc.get('/api/u/me')).data.phone, C);
});

test('approval OFF: new account and first text are in right away; existing people unchanged', async () => {
  await adm.post('/api/settings', { new_accounts_approval: '0' });
  const r = await client(base).post('/api/u/create-account', { phone: D, name: 'Dee' });
  assert.equal(r.data.status, 'approved');
  const cd = await signIn(D);
  assert.equal((await cd.get('/api/u/me')).data.signed_in, true);
  ch.inject({ phone: E, text: 'hello first time' });
  await until(() => texts(E).some(t => t === 'echo: hello first time'), 5000, 'auto-approved texter answered');
  assert.equal(users.userByPhone(A).status, 'approved');
  await adm.post('/api/settings', { new_accounts_approval: '1' });
});

test('temporary password: any number, wrong, expired, audited, never stored in plain text', async () => {
  const set = await adm.post('/api/temp-login', { password: 'temp-pass-99', minutes: 10 });
  assert.equal(set.data.temp.active, true); assert.ok(set.data.temp.minutes_left >= 9);
  for (const phone of [A, D]) {   // any number, not only the admin's
    const c = client(base);
    const r = await c.post('/api/u/login/temp', { phone, password: 'temp-pass-99' });
    assert.equal(r.status, 200, phone + ' ' + JSON.stringify(r.data));
    assert.equal((await c.get('/api/u/me')).data.phone, phone);
  }
  const wrong = await client(base).post('/api/u/login/temp', { phone: A, password: 'nope-nope' });
  assert.equal(wrong.status, 401);
  db.setSetting('temp_login_expires', String(Date.now() - 1000));   // expired
  const expired = await client(base).post('/api/u/login/temp', { phone: A, password: 'temp-pass-99' });
  assert.equal(expired.status, 401);
  assert.equal((await adm.get('/api/temp-login')).data.temp.active, false);
  const audit = db.all('SELECT action, detail FROM audit').map(x => x.action + ' ' + x.detail).join('\n');
  assert.match(audit, /login\.temp_set/); assert.match(audit, /login\.temp_used/); assert.match(audit, /login\.temp_failed/);
  assert.ok(!audit.includes('temp-pass-99'), 'password never in Activity');
  assert.ok(!JSON.stringify(db.all('SELECT * FROM secrets')).includes('temp-pass-99'), 'only a sealed hash is stored');
  await adm.post('/api/temp-login/cancel');
});

const TOK_A = 'wa-token-aaaaaaaaaaaa', TOK_B = 'wa-token-bbbbbbbbbbbb';
test('WhatsApp connect: token sealed, never shown back; poll → brain → reply round trip', async () => {
  const r = await ca.post('/api/u/whatsapp', { token: TOK_A });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // 1.1.33: token alone = waiting (no recipient known until the first inbound); no send attempted
  assert.equal(r.data.whatsapp.state, 'waiting');
  assert.equal(r.data.whatsapp.test.waiting, true);
  assert.match(r.data.whatsapp.test.message, /Token works/);
  assert.equal(agentOf(TOK_A).sent.length, 0, 'no doomed confirmation send before first inbound');
  assert.ok(!JSON.stringify(r.data).includes(TOK_A));
  const me = await ca.get('/api/u/me');
  assert.equal(me.data.whatsapp.state, 'waiting');
  assert.ok(!JSON.stringify(me.data).includes(TOK_A), 'token never shown back');
  const adminList = await adm.get('/api/whatsapp');
  assert.ok(adminList.data.people.some(u => u.id === ua.id && u.state === 'waiting'));
  assert.ok(!JSON.stringify(adminList.data).includes(TOK_A), 'admin sees status only');

  const beforeTexts = texts(A).length;
  pushUpdate(TOK_A, { id: 'm1', type: 'text', text: 'hello from whatsapp' });
  const sent = await until(() => agentOf(TOK_A).sent.find(s => s.text === 'echo: hello from whatsapp'), 8000, 'WhatsApp reply');
  assert.equal(sent.type, 'text');
  assert.equal(sent.to, 'user:50972923564215', 'reply to the learned user:<id>');
  assert.equal((await ca.get('/api/u/whatsapp')).data.whatsapp.state, 'connected', 'first inbound flips waiting -> connected');
  await sleep(200);
  assert.equal(texts(A).length, beforeTexts, 'the answer went on WhatsApp, not by text');
  assert.ok(agentOf(TOK_A).statuses.some(s => s.status === 'read' && s.message_id === 'm1'), 'read tick after handling');
  const chat = (await ca.get('/api/u/chat')).data.items;
  assert.ok(chat.some(i => i.who === 'me' && i.text === 'hello from whatsapp'), 'shows in the app chat');
  assert.ok(chat.some(i => i.who === 'bot' && i.text === 'echo: hello from whatsapp'));
  // offset persisted + 204s do not re-deliver
  await until(() => agentOf(TOK_A).polls.includes('1'), 5000, 'next poll carries the offset');
  await sleep(300);
  assert.equal(agentOf(TOK_A).sent.filter(s => s.text === 'echo: hello from whatsapp').length, 1, 'no duplicate reply');
  assert.equal(users.userById(ua.id).whatsapp_offset, '1');
});

test('WhatsApp voice note goes through the incoming-media pipeline', async () => {
  mediaFiles.set('vn1', { buf: Buffer.from('fake-mp3-bytes'), mime: 'audio/mpeg', name: 'voice-note.mp3', authSeen: null });
  pushUpdate(TOK_A, { id: 'm2', type: 'audio', media_id: 'vn1', mime_type: 'audio/mpeg' });
  await until(() => agentOf(TOK_A).sent.some(s => s.text === 'echo: [Voice note]'), 8000, 'voice note heard and answered');
  assert.equal(mediaFiles.get('vn1').authSeen, '', 'token not sent to the download address');
});

test('chunking under 4096 and pacing under 12/minute', async () => {
  assert.deepEqual(WA.chunkText('x'.repeat(9000)).map(s => s.length <= 4096), [true, true, true]);
  assert.equal(WA.paceWaitMs(Array(11).fill(Date.now()), Date.now()), 0);
  assert.ok(WA.paceWaitMs(Array(12).fill(Date.now()), Date.now()) > 0);
  const before = agentOf(TOK_A).sent.length;
  enqueueText({ userId: ua.id, channel: 'whatsapp', kind: 'notice', text: 'y'.repeat(9000) });
  await until(() => agentOf(TOK_A).sent.length >= before + 3, 8000, 'three chunks sent');
  for (const s of agentOf(TOK_A).sent.slice(before)) assert.ok(s.text.length <= 4096);
});

test('outgoing picture goes as media; a refused file gets plain words, never a link', async () => {
  const pic = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'msa-wa-')), 'pic.png');
  fs.writeFileSync(pic, Buffer.from([137, 80, 78, 71]));
  enqueueText({ userId: ua.id, channel: 'whatsapp', kind: 'reply', text: ' ', media: pic, mediaUrl: 'https://x/m/abc/pic.png' });
  const media = await until(() => agentOf(TOK_A).sent.find(s => s.type === 'image' && s.media?.filename === 'pic.png'), 8000, 'picture as media');   // 1.1.40: contact icon image may precede it
  assert.ok(media.media.data.length > 0); assert.equal(media.media.filename, 'pic.png');
  agentOf(TOK_A).failMedia = true;
  const before = agentOf(TOK_A).sent.length;
  enqueueText({ userId: ua.id, channel: 'whatsapp', kind: 'reply', text: ' ', media: pic, mediaUrl: 'https://x/m/abc/pic.png' });
  const note = await until(() => agentOf(TOK_A).sent.slice(before).find(s => /would not go through/.test(s.text || '')), 8000, 'plain-words notice');
  assert.ok(!/https?:\/\//.test(note.text), 'never a link fallback');
  agentOf(TOK_A).failMedia = false;
});

test('PIN choice: both channels → asked; WhatsApp PIN and text PIN both work; one channel → no ask', async () => {
  clearCodes();
  const c = client(base);
  const ask = await c.post('/api/u/login/code', { phone: A });
  assert.deepEqual(ask.data.choose, ['text', 'whatsapp']); // 1.1.49 connected-only picker order
  assert.match(ask.data.message, /Receive one-time PIN on Text or WhatsApp\?/);
  const beforeWa = agentOf(TOK_A).sent.length, beforeText = texts(A).length;
  const sentWa = await c.post('/api/u/login/code', { phone: A, via: 'whatsapp' });
  assert.equal(sentWa.data.channel, 'whatsapp');
  const pinMsg = await until(() => agentOf(TOK_A).sent.slice(beforeWa).find(s => /one-time PIN is \d{6}/.test(s.text || '')), 8000, 'PIN on WhatsApp');
  assert.equal(texts(A).length, beforeText, 'PIN did not also go by text');
  const v = await c.post('/api/u/login/verify', { phone: A, code: /(\d{6})/.exec(pinMsg.text)[1] });
  assert.equal(v.status, 200);
  clearCodes();
  const c2 = client(base);
  await c2.post('/api/u/login/code', { phone: A });           // asked again
  const sentText = await c2.post('/api/u/login/code', { phone: A, via: 'text' });
  assert.equal(sentText.data.channel, 'text');
  await until(() => texts(A).slice(beforeText).some(t => /web chat code is \d{6}/.test(t)), 5000, 'PIN by text');
  // D has no WhatsApp: no choice, same answer as always
  clearCodes();
  const askD = await client(base).post('/api/u/login/code', { phone: D });
  assert.equal(askD.data.choose, undefined);
  assert.equal(askD.data.message, portal.SAME);
});

test('409 conflict stops the loop and surfaces; resume works; disconnect removes the token', async () => {
  ch.inject({ phone: B, text: 'hi' });
  const ub = await until(() => users.userByPhone(B));
  approveAndWelcome(ub.id);
  const cb = await signIn(B);
  agentOf(TOK_B).conflict = true;
  await cb.post('/api/u/whatsapp', { token: TOK_B });
  await until(async () => (await cb.get('/api/u/whatsapp')).data.whatsapp.state === 'conflict', 8000, 'conflict state');
  assert.match((await cb.get('/api/u/whatsapp')).data.whatsapp.error, /only one/);
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action='whatsapp.conflict'"), 'conflict in Activity');
  assert.ok((await adm.get('/api/whatsapp')).data.people.some(u => u.id === ub.id && u.state === 'conflict'), 'admin sees it');
  agentOf(TOK_B).conflict = false;
  await cb.post('/api/u/whatsapp/resume');
  pushUpdate(TOK_B, { id: 'b1', text: 'hi again' });
  await until(() => agentOf(TOK_B).sent.some(s => s.text === 'echo: hi again'), 8000, 'reply after resume');
  const dis = await cb.post('/api/u/whatsapp/disconnect');
  assert.equal(dis.data.whatsapp.connected, false);
  assert.ok(!db.get("SELECT 1 AS x FROM secrets WHERE k=?", 'whatsapp_token_' + ub.id), 'token deleted');
  const polls = agentOf(TOK_B).polls.length;
  await sleep(400);
  assert.ok(agentOf(TOK_B).polls.length <= polls + 1, 'polling stopped');
});

test('admin WhatsApp switch off: card gone, connect refused, loops stopped; on again resumes', async () => {
  await adm.post('/api/settings', { whatsapp_connect_enabled: '0' });
  const st = (await ca.get('/api/u/whatsapp')).data.whatsapp;
  assert.equal(st.enabled, false); assert.equal(st.state, 'off');
  const r = await ca.post('/api/u/whatsapp', { token: 'wa-token-cccccccccccc' });
  assert.equal(r.status, 403);
  const polls = agentOf(TOK_A).polls.length;
  await sleep(400);
  assert.ok(agentOf(TOK_A).polls.length <= polls + 1, 'poll loop stopped');
  await adm.post('/api/settings', { whatsapp_connect_enabled: '1' });
  pushUpdate(TOK_A, { id: 'm9', text: 'back again' });
  await until(() => agentOf(TOK_A).sent.some(s => s.text === 'echo: back again'), 8000, 'polling resumed');
});
