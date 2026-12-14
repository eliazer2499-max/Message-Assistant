// 1.1.34/1.1.35: WhatsApp inbound diagnosis. Fake Meta follows whagent-documented
// behavior: offset=0 replays retained; omitted offset = head/new-only (204, no cursor)
// — the 1.1.34 omit-offset form that left FLS polling empty forever live.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const agents = new Map();
const agentOf = (tok) => {
  if (!agents.has(tok)) agents.set(tok, { seq: 100, queue: [], sent: [], polls: [], creator: 'user:50972923564215', envelope: 'plain' });
  return agents.get(tok);
};
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const a = agentOf(tok);
  let raw = ''; for await (const c of req) raw += c;
  let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch {}
  if (req.method === 'GET' && url.pathname === '/agent/v1/updates') {
    a.polls.push(Object.fromEntries(url.searchParams));
    const offParam = url.searchParams.get('offset');
    if (offParam === null) { res.writeHead(204); return res.end(); }   // omitted = head/new-only: retained invisible (1.1.34 live symptom)
    const off = Number(offParam);
    const fresh = a.queue.filter(u => u.seq > off);
    if (!fresh.length) { res.writeHead(204); return res.end(); }
    const messages = fresh.flatMap(u => u.payload.messages || []);
    const next_offset = fresh[fresh.length - 1].seq;
    if (a.envelope === 'data') return json(200, { data: { messages, statuses: [], next_offset } });
    if (a.envelope === 'updates') return json(200, { updates: messages, next_offset });
    return json(200, { object: 'whatsapp_business_account', entry: [{ id: '555', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: '1' }, contacts: [], messages: messages, statuses: [] } }] }], next_offset: next_offset });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/messages') {
    if (b.messaging_product !== 'whatsapp' || !/^(agent|user):\d+$/.test(String(b.to || '')) || b.to !== a.creator)
      return json(400, { error: { message: 'Invalid participant format; expected "<type>:<int id>", where type = agent|user', code: 131009 } });
    a.sent.push(b); return json(200, { messages: [{ id: 'wamid.out' + a.sent.length }] });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/statuses') return json(200, { success: true });
  return json(404, { error: { message: 'unknown path', code: 100 } });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${stub.address().port}/agent/v1`;
const pushMsg = (tok, text, id) => { const a = agentOf(tok);
  a.queue.push({ seq: ++a.seq, payload: { messages: [{ from: a.creator, id: id || ('wamid.' + a.seq),
    timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }); };
setupEnv('v148', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550148',
  MSA_WHATSAPP_BASE: BASE, MSA_WHATSAPP_POLL_SECONDS: '1', MSA_WHATSAPP_POLL_GAP_MS: '20', MSA_WHATSAPP_BACKOFF_MS: '50' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const WA = await import('../src/whatsapp.js');
const { approveAndWelcome } = await import('../src/router.js');
const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
test.after(async () => { await app.stop(); stub.close(); });
async function makeUser(phone) {
  ch.inject({ phone, text: 'hi' });
  const u = await until(() => users.userByPhone(phone));
  approveAndWelcome(u.id); await sleep(50);
  return users.userById(u.id);
}
const auditText = () => db.all('SELECT action, detail FROM audit').map(x => x.action + ' ' + x.detail).join('\n');

test('first poll sends offset=0; retained hi arrives, answered, hi sent on connect', async () => {
  const u = await makeUser('+17185550481');
  const TOK = 'wa-token-148-a';
  pushMsg(TOK, 'hi retained', 'wamid.148a');
  const r = await WA.connect(u.id, TOK);
  assert.ok(agentOf(TOK).polls.length >= 1);
  assert.equal(agentOf(TOK).polls[0].offset, '0', 'first poll replays retained with offset=0');
  assert.equal(agentOf(TOK).polls[0].limit, '50');
  assert.equal(r.state, 'connected');
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi retained'), 8000, 'retained hi answered');
  assert.ok(agentOf(TOK).sent.some(s => /Hi! Connected ✓/.test(s.text?.body || '')), 'hi sent on connect once recipient known');
  assert.match(auditText(), /whatsapp\.poll_result.*HTTP 200, 1 message\(s\).*offset 0 -> 101, recipient known, params offset=0 limit=50 timeout=0/);
});

test('offset=0 row: check-now replays retained', async () => {
  const u = await makeUser('+17185550482');
  const TOK = 'wa-token-148-b';
  await WA.connect(u.id, TOK);                       // waiting, no message yet
  assert.equal(WA.status(u.id).state, 'waiting');
  db.run("UPDATE users SET whatsapp_offset='0' WHERE id=?", u.id);   // simulate <=1.1.33 row
  WA.stopLoop(u.id); await sleep(150);   // background loop must not consume it first
  pushMsg(TOK, 'hi after legacy offset', 'wamid.148b');
  const r = await WA.checkNow(u.id);
  assert.equal(r.test.ok, true);
  assert.match(r.test.message, /1 new WhatsApp message received/);
  assert.ok(agentOf(TOK).polls.some(p => p.offset === '0'), 'offset=0 replay sent to Meta');
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi after legacy offset'), 8000, 'hi answered');
  assert.equal(WA.status(u.id).state, 'connected');
});

test('check now with nothing new: plain 0 count + poll_result line', async () => {
  const u = await makeUser('+17185550483');
  const TOK = 'wa-token-148-c';
  await WA.connect(u.id, TOK);
  const r = await WA.checkNow(u.id);
  assert.match(r.test.message, /Checked ✓ 0 new messages/);
  assert.match(auditText(), /whatsapp\.poll_result.*HTTP 204, 0 message\(s\)/);
});

test('envelope variants parse: data.messages and updates list', async () => {
  for (const [phone, tok, env] of [['+17185550484', 'wa-token-148-d', 'data'], ['+17185550485', 'wa-token-148-e', 'updates']]) {
    const u = await makeUser(phone);
    agentOf(tok).envelope = env;
    pushMsg(tok, 'hi ' + env, 'wamid.148' + env);
    const r = await WA.connect(u.id, tok);
    assert.equal(r.state, 'connected', env + ' envelope learned recipient');
    await until(() => agentOf(tok).sent.some(s => s.text?.body === 'echo: hi ' + env), 8000, env + ' answered');
  }
  assert.equal(WA.parseEnvelope({ weird: 1 }).recognized, false, 'unknown envelope flagged');
  assert.equal(WA.parseEnvelope({ statuses: [], next_offset: 5 }).recognized, true);
});

test('re-read retained: dedupe prevents double answer', async () => {
  const u = await makeUser('+17185550486');
  const TOK = 'wa-token-148-f';
  pushMsg(TOK, 'hi once', 'wamid.148f');
  await WA.connect(u.id, TOK);
  await until(() => agentOf(TOK).sent.filter(s => s.text?.body === 'echo: hi once').length === 1, 8000, 'answered once');
  const r = await WA.reread(u.id);
  assert.equal(r.test.ok, true);
  await sleep(300);
  assert.equal(agentOf(TOK).sent.filter(s => s.text?.body === 'echo: hi once').length, 1, 'no double answer on re-read');
  assert.match(auditText(), /whatsapp\.reread/);
  assert.match(auditText(), /duplicates 1/);
});
