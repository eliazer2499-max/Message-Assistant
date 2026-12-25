// 1.1.48: Juliet connector channel (FLS: "Lets add this connector too to chat with").
// Fake Juliet Agent API with the documented shapes (docs fetched 2026-12-25):
// GET /me, GET /messages?after&wait&limit {messages,last_id}, POST /messages
// {text,reply_to} or multipart file+caption, POST /typing, webhook HMAC
// sha256=<HMAC "<timestamp>.<raw body>" with whsec_>. No real jul_ key exists
// here — live shapes prove on FLS's key; Activity juliet.* lines are the evidence.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---- fake Juliet ----
const GOOD = 'jul_goodkey123456', GOOD_B = 'jul_beekey1234567', DEAD = 'jul_deadkey123456';
const WHSEC = 'whsec_testsecret123';
const agents = new Map();   // key -> state
const agentOf = (key) => {
  if (!agents.has(key)) agents.set(key, { seq: 0, messages: [], sent: [], typing: 0, polls: 0,
    garbage: false, failSend: false,
    me: key === GOOD_B ? { agent_name: 'Bee Helper', person_name: 'Bee', chat_id: 43, agent_id: 8 }
      : { agent_name: 'Helper', person_name: 'Ay', chat_id: 42, agent_id: 7 } });
  return agents.get(key);
};
const pushMsg = (key, m) => { const a = agentOf(key); const msg = { id: ++a.seq, from: 'user', kind: 'text', text: '', media_url: null, media_name: null, reply_to: null, created_at: new Date().toISOString(), ...m }; a.messages.push(msg); return msg; };
const mediaFiles = new Map([
  ['voice.mp3', { buf: Buffer.from('fake-mp3-bytes'), mime: 'audio/mpeg' }],
  ['pic.png', { buf: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), mime: 'image/png' }],
  ['doc.pdf', { buf: Buffer.from('%PDF-1.4 fake'), mime: 'application/pdf' }],
]);
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (url.pathname.startsWith('/media/')) {
    const f = mediaFiles.get(url.pathname.slice(7));
    if (!f) return json(404, { error: 'no' });
    res.writeHead(200, { 'Content-Type': f.mime }); return res.end(f.buf);
  }
  const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (![GOOD, GOOD_B].includes(key)) return json(401, { error: 'Invalid or removed agent key.' });
  const a = agentOf(key);
  const raw = await new Promise(r => { const c = []; req.on('data', x => c.push(x)); req.on('end', () => r(Buffer.concat(c))); });
  if (req.method === 'GET' && url.pathname === '/agent-api/v1/me') return json(200, a.me);
  if (req.method === 'GET' && url.pathname === '/agent-api/v1/messages') {
    a.polls++;
    if (a.garbage) return json(200, { weird: true });
    const after = Number(url.searchParams.get('after') || 0);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 100)));
    const list = after === 0 ? a.messages.slice(-limit) : a.messages.filter(m => m.id > after).slice(0, limit);
    return json(200, { messages: list, last_id: a.seq });
  }
  if (req.method === 'POST' && url.pathname === '/agent-api/v1/typing') { a.typing++; return json(200, { ok: true }); }
  if (req.method === 'POST' && url.pathname === '/agent-api/v1/messages') {
    if (a.failSend) return json(500, { error: 'juliet is down (stub)' });
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('multipart/form-data')) {
      const text = raw.toString('latin1');
      const filename = (/filename="([^"]+)"/.exec(text) || [])[1] || '';
      const caption = (/name="text"\r\n\r\n([^\r]*)/.exec(text) || [])[1] || '';
      const replyTo = (/name="reply_to"\r\n\r\n([^\r]*)/.exec(text) || [])[1] || null;
      a.sent.push({ multipart: true, filename, caption, reply_to: replyTo, bytes: raw.length });
      pushMsg(key, { from: 'agent', kind: 'file', text: caption, media_name: filename });
      return json(200, { ok: true, id: a.seq });
    }
    let b = {}; try { b = JSON.parse(raw.toString('utf8')); } catch {}
    a.sent.push({ text: b.text || '', reply_to: b.reply_to ?? null });
    pushMsg(key, { from: 'agent', kind: 'text', text: b.text || '', reply_to: b.reply_to ?? null });
    return json(200, { ok: true, id: a.seq });
  }
  return json(404, { error: 'unknown path ' + url.pathname });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const stubBase = `http://127.0.0.1:${stub.address().port}`;
const sentTexts = (key = GOOD) => agentOf(key).sent.filter(s => s.text).map(s => s.text);

setupEnv('v164', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550164',
  MSA_JULIET_BASE: stubBase + '/agent-api/v1', MSA_JULIET_POLL_WAIT: '0', MSA_ALLOW_LOCAL: '1' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const db = await import('../src/db.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const portal = await import('../src/portal.js');
const JULIET = await import('../src/juliet.js');
const { enqueueText } = await import('../src/outbox.js');
const { approveAndWelcome } = await import('../src/router.js');
const { TOOLS } = await import('../src/tools/index.js');
const runTool = (name, args, ctx) => TOOLS.find(x => x.name === name).run(args, ctx);
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.48');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); stub.close(); });
const A = '+17185550401', B = '+17185550402';
const texts = (p) => ch.sent.filter(s => s.phone === p && s.text).map(s => s.text);
async function makeUser(phone, name) {
  ch.inject({ phone, text: 'hi' });
  const u = await until(() => users.userByPhone(phone));
  approveAndWelcome(u.id);
  await until(() => texts(phone).some(t => /approved/i.test(t)));
  db.run("DELETE FROM user_codes"); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
  const c = client(base);
  const before = texts(phone).length;
  await c.post('/api/u/login/code', { phone });
  const t = await until(() => texts(phone).slice(before).find(x => /web chat code is \d{6}/.test(x)), 5000, 'PIN text');
  const v = await c.post('/api/u/login/verify', { phone, code: /(\d{6})/.exec(t)[1] });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  return { u: users.userByPhone(phone), c };
}
auth.setPassword('admin-pass-164', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-164' });
let ua, ca, webhookPath = '';
pushMsg(GOOD, { text: 'old history do not answer' });   // id 1, before connect

test('dead key refused + not saved; good key tested on entry, names shown, hi sent, history skipped, secrets never echoed', async () => {
  ({ u: ua, c: ca } = await makeUser(A, 'Ay'));
  const dead = await ca.post('/api/u/juliet', { key: DEAD });
  assert.equal(dead.data.juliet.test.ok, false);
  assert.match(dead.data.juliet.test.error, /refused the key|not saved/i);
  assert.equal(dead.data.juliet.connected, false, 'dead key not saved');
  const badShape = await ca.post('/api/u/juliet', { key: 'not-a-key' });
  assert.equal(badShape.status, 400);
  const r = await ca.post('/api/u/juliet', { key: GOOD, webhook_secret: WHSEC });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const j = r.data.juliet;
  assert.equal(j.test.ok, true, JSON.stringify(j.test));
  assert.match(j.test.message, /Helper/); assert.match(j.test.message, /Ay/);
  assert.equal(j.connected, true); assert.equal(j.state, 'connected');
  assert.equal(j.agent_name, 'Helper'); assert.equal(j.person_name, 'Ay');
  assert.ok(j.masked_key.endsWith(GOOD.slice(-4)) && !j.masked_key.includes('goodkey'));
  assert.equal(j.has_webhook_secret, true);
  assert.match(j.webhook_url, /\/webhooks\/juliet\/[A-Za-z0-9_-]{16,}/);
  webhookPath = new URL(j.webhook_url).pathname;
  const flat = JSON.stringify(r.data);
  assert.ok(!flat.includes(GOOD) && !flat.includes(WHSEC), 'key/secret never in the response');
  await until(() => sentTexts().some(t => /Connected ✓/.test(t)), 5000, 'Connected hi in Juliet');
  await sleep(400);
  assert.ok(!sentTexts().some(t => /old history/.test(t)), 'old chat history is not answered');
  assert.equal(users.userById(ua.id).juliet_cursor >= 1, true, 'cursor primed past history');
  const auditFlat = JSON.stringify(db.all("SELECT detail FROM audit WHERE action LIKE 'juliet.%'"));
  assert.ok(!auditFlat.includes(GOOD) && !auditFlat.includes(WHSEC), 'key/secret never in Activity');
  const me = (await ca.get('/api/u/me')).data;
  assert.equal(me.juliet.connected, true, 'me() carries juliet status');
  assert.ok(!JSON.stringify(me).includes(GOOD));
});

const hook = (bodyObj, { secret = WHSEC, ts = Math.floor(Date.now() / 1000), path: p = webhookPath, sign = true } = {}) => {
  const raw = JSON.stringify(bodyObj);
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
  return fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json',
    'X-Juliet-Agent': '7', 'X-Juliet-Timestamp': String(ts), ...(sign ? { 'X-Juliet-Signature': sig } : {}) }, body: raw });
};

test('webhook: HMAC good answers in Juliet with reply_to + typing; dedupe; bad sig/stale/unknown token/chat mismatch refused', async () => {
  const msg = pushMsg(GOOD, { text: 'hello from juliet webhook' });
  const body = { event: 'message', agent_id: 7, chat_id: 42, message: msg };
  const badSig = await hook(body, { secret: 'whsec_wrongsecret99' });
  assert.equal(badSig.status, 401, 'bad signature refused');
  const stale = await hook(body, { ts: Math.floor(Date.now() / 1000) - 3600 });
  assert.equal(stale.status, 401, 'stale timestamp refused');
  const unknown = await hook(body, { path: '/webhooks/juliet/unknownunknownunknown1' });
  assert.equal(unknown.status, 401, 'unknown token refused');
  const wrongChat = await hook({ ...body, chat_id: 999 });
  assert.equal(wrongChat.status, 403, 'chat mismatch refused');
  const ok = await hook(body);
  assert.equal(ok.status, 200);
  await until(() => agentOf(GOOD).sent.some(s => /echo: hello from juliet webhook/.test(s.text || '')), 8000, 'webhook answer in Juliet');
  const answer = agentOf(GOOD).sent.find(s => /echo: hello from juliet webhook/.test(s.text || ''));
  assert.equal(Number(answer.reply_to), msg.id, 'reply_to carries the Juliet message id');
  await until(() => agentOf(GOOD).typing >= 1, 5000, 'typing indicator shown');
  const n = sentTexts().filter(t => /hello from juliet webhook/.test(t)).length;
  const again = await hook(body);
  assert.equal(again.status, 200);
  await sleep(600);
  assert.equal(sentTexts().filter(t => /hello from juliet webhook/.test(t)).length, n, 'webhook/poll dedupe: answered once');
  assert.ok(!texts(A).some(t => /hello from juliet/.test(t)), 'answer stayed in Juliet, not text');
  const row = db.get("SELECT channel FROM messages WHERE user_id=? AND text LIKE '%hello from juliet%' ORDER BY id DESC", ua.id);
  assert.ok(row, 'inbound recorded in history');
});

test('polling fallback: inbound answered, own agent messages skipped, garbage + unparsed hold the cursor', async () => {
  const m1 = pushMsg(GOOD, { text: 'poll question one' });
  await until(() => sentTexts().some(t => /echo: poll question one/.test(t)), 8000, 'poll answer');
  await until(() => users.userById(ua.id).juliet_cursor >= m1.id, 5000, 'cursor advanced');
  const own = pushMsg(GOOD, { from: 'agent', text: 'my own words' });
  await until(() => users.userById(ua.id).juliet_cursor >= own.id, 5000, 'own message skipped, cursor moves');
  assert.ok(!sentTexts().some(t => /echo: my own words/.test(t)));
  // garbage answer shape: cursor held, nothing lost
  agentOf(GOOD).garbage = true;
  const m2 = pushMsg(GOOD, { text: 'after garbage' });
  await sleep(700);
  assert.ok(users.userById(ua.id).juliet_cursor < m2.id, 'garbage response does not advance cursor');
  assert.ok(db.get("SELECT 1 AS x FROM audit WHERE action='juliet.unknown_shape'"), 'unknown shape audited');
  agentOf(GOOD).garbage = false;
  await until(() => sentTexts().some(t => /echo: after garbage/.test(t)), 8000, 'message delivered after garbage clears');
  // unparsed item blocks the queue until readable (never skipped)
  const sticker = pushMsg(GOOD, { kind: 'sticker', text: '' });
  const after = pushMsg(GOOD, { text: 'behind sticker' });
  await sleep(700);
  assert.ok(users.userById(ua.id).juliet_cursor < sticker.id, 'unparsed item holds cursor');
  assert.ok(!sentTexts().some(t => /behind sticker/.test(t)), 'later message not answered out of order past unparsed');
  sticker.kind = 'text'; sticker.text = 'sticker fixed words';
  // both arrive together -> one combined answer (batching), neither lost
  await until(() => sentTexts().some(t => /behind sticker/.test(t)), 8000, 'fixed + queued messages answered');
  assert.ok(db.get("SELECT 1 AS x FROM messages WHERE user_id=? AND text LIKE '%sticker fixed words%'", ua.id), 'fixed item in history');
  assert.ok(users.userById(ua.id).juliet_cursor >= after.id);
});

test('incoming media: voice/image/file enter the pipeline, play in web chat, not My Stuff; SSRF media fails plainly', async () => {
  pushMsg(GOOD, { kind: 'audio', media_url: stubBase + '/media/voice.mp3', media_name: 'voice.mp3' });
  await until(() => sentTexts().some(t => /echo: \[Voice note\]/.test(t)), 8000, 'voice note heard + answered');
  pushMsg(GOOD, { kind: 'image', text: 'look at this picture', media_url: stubBase + '/media/pic.png', media_name: 'pic.png' });
  await until(() => sentTexts().some(t => /look at this picture/.test(t)), 8000, 'image + caption answered');
  pushMsg(GOOD, { kind: 'file', text: 'here is the document', media_url: stubBase + '/media/doc.pdf', media_name: 'doc.pdf' });
  await until(() => sentTexts().some(t => /here is the document/.test(t)), 8000, 'file answered');
  const stuff = JSON.stringify(portal.myStuff(ua.id));
  assert.ok(!stuff.includes('voice.mp3') && !stuff.includes('doc.pdf'), 'incoming media not saved to My Stuff');
  pushMsg(GOOD, { kind: 'audio', media_url: 'http://localhost:9/evil.ogg', media_name: 'evil.ogg' });
  await until(() => db.get("SELECT 1 AS x FROM audit WHERE action='juliet.media_failed'"), 8000, 'SSRF media refused + audited');
  await until(() => sentTexts().some(t => /could not be opened/.test(t)), 8000, 'person told plainly (echo carries the note)');
});

test('outbound: file as multipart itself with caption, long text chunked, pace math under 30/min', async () => {
  const tmp = path.join(os.tmpdir(), 'juliet-out-' + Date.now() + '.png');
  fs.writeFileSync(tmp, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]));
  enqueueText({ userId: ua.id, channel: 'juliet', kind: 'reply', text: 'here is your picture',
    media: tmp, mediaUrl: '/m/x/mypic.png', julietReplyTo: '5' });
  const got = await until(() => agentOf(GOOD).sent.find(s => s.multipart && s.filename === 'mypic.png'), 8000, 'multipart file sent');
  assert.equal(got.caption, 'here is your picture');
  assert.equal(String(got.reply_to), '5');
  fs.rmSync(tmp, { force: true });
  const before = agentOf(GOOD).sent.length;
  await JULIET.sendText(ua.id, 'x'.repeat(9000));
  const parts = agentOf(GOOD).sent.slice(before).filter(s => s.text);
  assert.equal(parts.length, 3, '9000 chars chunked under the cap');
  assert.ok(parts.every(p => p.text.length <= 4000));
  assert.equal(JULIET.chunkText('hello').length, 1);
  const nowMs = Date.now();
  assert.equal(JULIET.paceWaitMs([], nowMs), 0);
  assert.ok(JULIET.paceWaitMs(Array(30).fill(nowMs - 1000), nowMs) > 0, '31st send in a minute waits');
  assert.equal(JULIET.SENDS_PER_MINUTE, 30);
});

test('YES confirmation stays on Juliet (order_confirm -> YES in Juliet -> job + answer in Juliet, never text)', async () => {
  const r = await runTool('order_confirm',
    { summary: '2x milk 1L', store: 'Example Store', price: '$4.00', delivery: '$2.00', total: '$6.00' },
    { userId: ua.id, channel: 'juliet', julietReplyTo: '77' });
  assert.match(r.note, /Confirmation question sent/);
  await until(() => sentTexts().some(t => /milk/.test(t) && /YES/.test(t)), 8000, 'confirmation question in Juliet');
  assert.ok(!texts(A).some(t => /milk/.test(t)), 'question not sent by text');
  pushMsg(GOOD, { text: 'YES' });
  await until(() => sentTexts().some(t => /confirmed order/.test(t)), 8000, 'YES handled, order job answered in Juliet');
  assert.ok(!texts(A).some(t => /confirmed order/.test(t)), 'order answer not sent by text');
  const job = db.get("SELECT channel FROM jobs WHERE user_id=? AND text LIKE '%confirmed order%' ORDER BY id DESC", ua.id);
  assert.equal(job.channel, 'juliet', 'job channel is juliet');
});

test('admin: list masked only, disable stops poll/send, enable resumes; global switch hides + queues wait', async () => {
  const list = (await adm.get('/api/juliet')).data;
  assert.equal(list.enabled, true);
  const mine = list.people.find(p => p.id === ua.id);
  assert.ok(mine && mine.state === 'connected' && mine.agent_name === 'Helper');
  assert.ok(!JSON.stringify(list).includes(GOOD) && !JSON.stringify(list).includes(WHSEC)
    && !JSON.stringify(list).includes(webhookPath.split('/').pop()), 'admin never sees key/secret/webhook token');
  const dis = await adm.post('/api/juliet/' + ua.id + '/disable', { disabled: true });
  assert.equal(dis.data.people.find(p => p.id === ua.id).state, 'disabled');
  const polls0 = agentOf(GOOD).polls;
  pushMsg(GOOD, { text: 'while disabled' });
  await sleep(700);
  assert.ok(!sentTexts().some(t => /while disabled/.test(t)), 'disabled: nothing answered');
  assert.ok(agentOf(GOOD).polls - polls0 <= 1, 'disabled: polling stopped');
  await adm.post('/api/juliet/' + ua.id + '/disable', { disabled: false });
  await until(() => sentTexts().some(t => /echo: while disabled/.test(t)), 8000, 're-enabled: queued message answered');
  // global switch off
  await adm.post('/api/settings', { juliet_enabled: '0' });
  const st = (await ca.get('/api/u/juliet')).data.juliet;
  assert.equal(st.enabled, false); assert.equal(st.state, 'off');
  const me = (await ca.get('/api/u/me')).data;
  assert.equal(me.juliet.enabled, false, 'user card hidden by admin switch (enabled=false)');
  const sent0 = agentOf(GOOD).sent.length;
  const rowId = enqueueText({ userId: ua.id, channel: 'juliet', kind: 'reply', text: 'queued while off' });
  await sleep(600);
  assert.equal(agentOf(GOOD).sent.length, sent0, 'off: nothing sends');
  assert.equal(db.get('SELECT status FROM outbox WHERE id=?', rowId).status, 'queued', 'queued reply waits, not lost');
  await adm.post('/api/settings', { juliet_enabled: '1' });
  await until(() => sentTexts().some(t => t === 'queued while off'), 8000, 'back on: queued reply drains');
});

test('same key on two records: one poller, shared status, answered once', async () => {
  const { u: ub, c: cb } = await makeUser(B, 'Bee');
  const r = await cb.post('/api/u/juliet', { key: GOOD });
  assert.equal(r.data.juliet.test.ok, true, JSON.stringify(r.data.juliet.test));
  assert.equal(r.data.juliet.shared_key, true, 'second record knows the key is shared');
  assert.ok(!JULIET._loops().includes(ub.id), 'no second poller for the same key');
  assert.ok(JULIET._loops().includes(ua.id), 'primary poller running');
  pushMsg(GOOD, { text: 'shared key question' });
  await until(() => sentTexts().some(t => /echo: shared key question/.test(t)), 8000, 'answered');
  await sleep(600);
  assert.equal(sentTexts().filter(t => /echo: shared key question/.test(t)).length, 1, 'answered exactly once');
  const d = await cb.post('/api/u/juliet/disconnect');
  assert.equal(d.data.juliet.connected, false);
  assert.ok(JULIET._loops().includes(ua.id), 'primary still polling after shared disconnect');
});

test('user + admin Juliet UI in real Chromium (screenshots)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const cookie = ca.state().cookie;   // msa_uid=...
    await ctx.addCookies([{ name: 'msa_uid', value: cookie.split('=')[1], url: base }]);
    const page = await ctx.newPage();
    await page.goto(base + '/me#accounts');
    await page.waitForSelector('#julietCard:not(.hidden)', { timeout: 15000 });
    await page.waitForTimeout(800);
    const card = await page.locator('#julietCard').innerText();
    assert.match(card, /Juliet/); assert.match(card, /Connect your own agent/);
    assert.match(card, /Connected ✓/); assert.match(card, /webhook/i);
    assert.ok(!card.includes(GOOD) && !card.includes(WHSEC), 'card never shows key/secret');
    await page.locator('#julietCard').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, 'user-juliet-card-phone.png'), fullPage: true });
    const page2 = await browser.newPage({ viewport: { width: 420, height: 900 } });
    await page2.goto(base + '/admin');
    await page2.waitForSelector('#login:not(.hidden)');
    await page2.click('#chooseAdmin');
    await page2.fill('#lUser', 'admin'); await page2.fill('#lPass', 'admin-pass-164');
    await page2.click('#fPass button[type=submit]');
    await page2.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await page2.click('#nav button[data-v="settings"]');
    await page2.waitForSelector('#v-settings:not(.hidden)');
    await page2.waitForTimeout(600);
    assert.equal(await page2.evaluate(() => document.querySelectorAll('#setMenu [data-setpage]').length), 13, '13 Settings sections');
    await page2.locator('[data-setpage="julietCard"]').click();
    await page2.waitForSelector('#julietCard:not(.hidden)');
    await page2.waitForTimeout(800);
    const adminCard = await page2.locator('#julietCard').innerText();
    assert.match(adminCard, /Juliet — connect/); assert.match(adminCard, /connected/);
    assert.ok(!adminCard.includes(GOOD), 'admin card never shows the key');
    await page2.screenshot({ path: path.join(SHOTS, 'admin-juliet-settings-phone.png'), fullPage: true });
  } finally { await browser.close(); }
});

test('disconnect removes key + secret, stops poller, queued sends fail plainly', async () => {
  agentOf(GOOD).failSend = true;
  const rowId = enqueueText({ userId: ua.id, channel: 'juliet', kind: 'reply', text: 'will not go' });
  await sleep(300);
  const d = await ca.post('/api/u/juliet/disconnect');
  assert.equal(d.data.juliet.connected, false);
  assert.ok(!db.secret('juliet_key_' + ua.id) && !db.hasSecret('juliet_key_' + ua.id), 'key removed');
  assert.ok(!db.secret('juliet_webhook_secret_' + ua.id) && !db.hasSecret('juliet_webhook_secret_' + ua.id), 'webhook secret removed');
  assert.ok(!JULIET._loops().includes(ua.id), 'poller stopped');
  const row = db.get('SELECT status, error FROM outbox WHERE id=?', rowId);
  assert.ok(row.status === 'failed' || row.status === 'queued', 'queued row not silently sent');
  if (row.status === 'failed') assert.match(row.error || '', /Juliet/);
  const hookAfter = await hook({ event: 'message', agent_id: 7, chat_id: 42,
    message: { id: 9999, from: 'user', kind: 'text', text: 'after disconnect' } });
  assert.equal(hookAfter.status, 401, 'webhook token dead after disconnect');
  agentOf(GOOD).failSend = false;
});
