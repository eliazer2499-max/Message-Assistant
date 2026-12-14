// 1.1.33: WhatsApp recipient fix from live evidence #3 (FLS screenshot 2026-12-13,
// on 1.1.32): Meta 400 code 131009 'Invalid participant format; expected
// "<type>:<int id>", where type = agent|user'. Bare phone / user:<phone> are refused;
// 'to' is only ever the opaque user:<id> learned from an inbound message. Before the
// first inbound: token validated by polling, honest 'waiting' state, NO send attempted.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---- fake Meta agent API enforcing the REAL rules proven live ----
const agents = new Map();   // token -> { seq, queue:[payload], sent:[], polls:0, creator }
const agentOf = (tok) => {
  if (!agents.has(tok)) agents.set(tok, { seq: 0, queue: [], sent: [], statuses: [], polls: 0, creator: 'user:50972923564215' });
  return agents.get(tok);
};
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!tok || tok.startsWith('bad-token')) return json(401, { error: { message: 'Invalid OAuth access token', code: 190 } });
  const a = agentOf(tok);
  let raw = ''; for await (const c of req) raw += c;
  let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch {}
  if (req.method === 'GET' && url.pathname === '/agent/v1/updates') {
    a.polls++;
    const off = Number(url.searchParams.get('offset') || 0);
    const fresh = a.queue.filter(u => u.seq > off);
    if (!fresh.length) { res.writeHead(204); return res.end(); }
    const messages = [], statuses = [], contacts = [];
    for (const u of fresh) {
      if (u.payload.messages) messages.push(...u.payload.messages);
      if (u.payload.statuses) statuses.push(...u.payload.statuses);
      if (u.payload.contacts) contacts.push(...u.payload.contacts);
    }
    return json(200, { object: 'whatsapp_business_account', entry: [{ id: '777', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: '1' }, contacts: contacts, messages: messages, statuses: statuses } }] }], next_offset: fresh[fresh.length - 1].seq });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/messages') {
    if (b.messaging_product !== 'whatsapp')
      return json(400, { error: { message: "violated JSON schema constraint 'required' for the JSON field 'messaging_product'", code: 131009 } });
    if (!b.to)
      return json(400, { error: { message: "violated JSON schema constraint 'required' for the JSON field 'to'", code: 131009 } });
    if (!/^(agent|user):\d+$/.test(String(b.to)))
      return json(400, { error: { message: 'Invalid participant format; expected "<type>:<int id>", where type = agent|user', code: 131009 } });
    if (b.to !== a.creator)
      return json(400, { error: { message: 'Invalid participant: not the creator of this agent', code: 131009 } });
    a.sent.push(b);
    return json(200, { messages: [{ id: 'wamid.out' + a.sent.length }] });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/statuses') { a.statuses.push(b); return json(200, { success: true }); }
  if (req.method === 'POST' && url.pathname === '/agent/v1/media') return json(200, { id: 'media-up-1' });
  return json(404, { error: { message: 'unknown path', code: 100 } });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${stub.address().port}/agent/v1`;
const pushMsg = (tok, text, id) => {
  const a = agentOf(tok);
  a.queue.push({ seq: ++a.seq, payload: { messages: [{ from: a.creator, id: id || ('wamid.' + a.seq),
    timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } });
};
const pushPayload = (tok, payload) => { const a = agentOf(tok); a.queue.push({ seq: ++a.seq, payload }); };

const ADMIN = '+16465550147';
setupEnv('v147', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: ADMIN,
  MSA_WHATSAPP_BASE: BASE, MSA_WHATSAPP_POLL_SECONDS: '1', MSA_WHATSAPP_POLL_GAP_MS: '20', MSA_WHATSAPP_BACKOFF_MS: '50' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const WA = await import('../src/whatsapp.js');
const bulk = await import('../src/bulk.js');
const { enqueueText } = await import('../src/outbox.js');
const { approveAndWelcome } = await import('../src/router.js');
const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); stub.close(); });
auth.setPassword('admin-pass-147', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-147' });
const A = '+17185550471', B = '+17185550472', C = '+17185550473';
async function makeUser(phone) {
  ch.inject({ phone, text: 'hi' });
  const u = await until(() => users.userByPhone(phone));
  approveAndWelcome(u.id);
  await sleep(50);
  return users.userById(u.id);
}
const auditText = () => db.all('SELECT action, detail FROM audit').map(x => x.action + ' ' + x.detail).join('\n');

test('fake Meta enforces the live rules: messaging_product, to, participant format, creator only', async () => {
  const send = (body) => fetch(BASE + '/messages', { method: 'POST',
    headers: { Authorization: 'Bearer wa-rules-token', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  for (const [body, why] of [
    [{ to: 'user:50972923564215', type: 'text', text: { body: 'x' } }, 'missing messaging_product'],
    [{ messaging_product: 'whatsapp', type: 'text', text: { body: 'x' } }, 'missing to'],
    [{ messaging_product: 'whatsapp', to: '17185550471', type: 'text', text: { body: 'x' } }, 'bare phone (FLS live error)'],
    [{ messaging_product: 'whatsapp', to: 'user:17185550471', type: 'text', text: { body: 'x' } }, 'user:<phone> is not the creator'],
    [{ messaging_product: 'whatsapp', to: 'user:111', type: 'text', text: { body: 'x' } }, 'wrong user id'],
  ]) {
    const r = await send(body);
    assert.equal(r.status, 400, why);
    assert.equal((await r.json()).error.code, 131009, why);
  }
  const ok = await send({ messaging_product: 'whatsapp', to: 'user:50972923564215', type: 'text', text: { body: 'x' } });
  assert.equal(ok.status, 200, 'learned creator id accepted');
});

let ua;
test('token save, no inbound yet: waiting state, token proven by poll, NO send attempted', async () => {
  ua = await makeUser(A);
  const TOK = 'wa-token-147-a';
  const r = await WA.connect(ua.id, TOK);
  assert.equal(r.state, 'waiting');
  assert.equal(r.test.ok, true);
  assert.equal(r.test.waiting, true);
  assert.match(r.test.message, /Token works ✓ — now say hi in your WhatsApp agent chat/);
  assert.ok(agentOf(TOK).polls >= 1, 'token validated by polling /updates');
  assert.equal(agentOf(TOK).sent.length, 0, 'no doomed confirmation send');
  assert.equal(WA.isConnected(ua.id), false, 'cannot send yet');
  // Test connection again while waiting: still waiting, still no send
  const t = await WA.testConnection(ua.id);
  assert.equal(t.waiting, true);
  assert.equal(agentOf(TOK).sent.length, 0);
  // PIN: no WhatsApp choice offered while waiting — PIN goes by text
  db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
  const before = ch.sent.length;
  const ask = await client(base).post('/api/u/login/code', { phone: A });
  assert.equal(ask.data.choose, undefined, 'no WhatsApp PIN choice while waiting');
  await until(() => ch.sent.slice(before).some(s => s.phone === A && /code is \d{6}/.test(s.text || '')), 5000, 'PIN by text');
  // bulk: whatsapp-only excludes waiting; connected-channel uses text for them
  assert.ok(!bulk.recipients('whatsapp').some(x => x.user.id === ua.id), 'bulk whatsapp-only skips waiting');
  assert.equal(bulk.recipients('connected').find(x => x.user.id === ua.id)?.channel, 'text');
  // outbox WhatsApp row while waiting: fails plainly at once, not queued for retries
  const rowId = enqueueText({ userId: ua.id, channel: 'whatsapp', kind: 'reply', text: 'hello?' });
  await until(() => db.get('SELECT status FROM outbox WHERE id=?', rowId).status === 'failed', 5000, 'waiting outbox row failed');
  assert.match(db.get('SELECT error FROM outbox WHERE id=?', rowId).error, /say hi in your WhatsApp agent chat/);
  assert.equal(agentOf(TOK).sent.length, 0, 'still nothing sent to Meta');
});

test('first inbound hi: recipient learned (masked in Activity), answered, connected; test sends Connected', async () => {
  const TOK = 'wa-token-147-a';
  pushMsg(TOK, 'hello whatsapp', 'wamid.hi147');
  const reply = await until(() => agentOf(TOK).sent.find(s => s.text?.body === 'echo: hello whatsapp'), 8000, 'reply to first hi');
  assert.equal(reply.to, 'user:50972923564215');
  assert.equal(WA.status(ua.id).state, 'connected');
  assert.equal(WA.isConnected(ua.id), true);
  const audit = auditText();
  assert.match(audit, /whatsapp\.recipient_learned/);
  assert.ok(!audit.includes('user:50972923564215'), 'full recipient id never in Activity (masked last-4)');
  assert.match(audit, /user:…4215/);
  const t = await WA.testConnection(ua.id);
  assert.equal(t.ok, true); assert.equal(t.waiting, undefined);
  assert.ok(agentOf(TOK).sent.some(s => /Connected ✓/.test(s.text?.body || '') && s.to === 'user:50972923564215'),
    'Test connection now sends Connected ✓ to the learned recipient');
});

test('retained hi before connect: poll learns recipient, confirmation + answer both go out', async () => {
  const ub = await makeUser(B);
  const TOK = 'wa-token-147-b';
  pushMsg(TOK, 'hi before connect', 'wamid.ret147');
  const r = await WA.connect(ub.id, TOK);
  assert.equal(r.test.ok, true);
  assert.equal(r.test.waiting, undefined, 'retained message taught the recipient during the test poll');
  assert.equal(r.state, 'connected');
  assert.ok(agentOf(TOK).sent.some(s => /Connected ✓/.test(s.text?.body || '')), 'confirmation sent');
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi before connect'), 8000, 'retained hi answered');
  assert.ok(agentOf(TOK).sent.every(s => s.to === 'user:50972923564215'), 'every send to the learned id only');
});

test('defensive learning: recipient from statuses/contacts payload, no message needed', async () => {
  const uc = await makeUser(C);
  const TOK = 'wa-token-147-c';
  pushPayload(TOK, { statuses: [{ id: 'wamid.old', status: 'delivered', recipient_id: 'user:50972923564215' }],
    contacts: [{ wa_id: 'user:50972923564215' }] });
  const r = await WA.connect(uc.id, TOK);
  assert.equal(r.state, 'connected', 'learned from statuses/contacts');
  assert.ok(agentOf(TOK).sent.some(s => /Connected ✓/.test(s.text?.body || '') && s.to === 'user:50972923564215'));
});

test('id changed: participant refusal clears recipient -> waiting; next inbound re-learns', async () => {
  const TOK = 'wa-token-147-a';
  // Meta now says the creator id is different (number change / re-register)
  agentOf(TOK).creator = 'user:77700011122233';
  await assert.rejects(() => WA.sendText(ua.id, 'are you there?'), /[Ss]ay hi in your WhatsApp agent chat/);
  assert.equal(WA.status(ua.id).state, 'waiting', 'back to waiting after id-change refusal');
  assert.equal(users.userById(ua.id).whatsapp_recipient, null, 'stale recipient cleared');
  assert.match(auditText(), /whatsapp\.recipient_cleared/);
  // a queued PIN while waiting falls back to text, never lost
  db.run('DELETE FROM user_codes');
  const before = ch.sent.length;
  enqueueText({ userId: ua.id, channel: 'whatsapp', kind: 'code', text: 'Your one-time PIN is 123456. It works for 10 minutes.' });
  await until(() => ch.sent.slice(before).some(s => s.phone === A && /PIN is 123456/.test(s.text || '')), 5000, 'PIN fallback by text');
  assert.match(auditText(), /whatsapp\.pin_fallback/);
  // next inbound from the new id re-teaches and gets answered
  pushMsg(TOK, 'new number hi', 'wamid.new147');
  const reply = await until(() => agentOf(TOK).sent.find(s => s.text?.body === 'echo: new number hi'), 8000, 'reply after re-learn');
  assert.equal(reply.to, 'user:77700011122233');
  assert.equal(WA.status(ua.id).state, 'connected');
});
