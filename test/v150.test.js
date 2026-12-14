// 1.1.36: WhatsApp REAL envelope. Live evidence (FLS, 1.1.35): HTTP 200 keys
// [object,entry,next_offset], offset 0 -> 12, 0 handled — Meta's /updates answer is
// webhook-style entry[].changes[].value.{messages,statuses,contacts}. Fake Meta here
// returns exactly that; unparsed content must hold the offset, never be skipped.
import { setupEnv, until, sleep } from './helpers.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const agents = new Map();
const agentOf = (tok) => {
  if (!agents.has(tok)) agents.set(tok, { seq: 0, queue: [], sent: [], polls: [], creator: 'user:50972923564215', agentId: '987654321' });
  return agents.get(tok);
};
const envelope = (a, messages, statuses, contacts, next) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: a.agentId, changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '15550000000', phone_number_id: '111' },
    contacts, messages, statuses } }] }],
  next_offset: next });
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const a = agentOf(tok);
  let raw = ''; for await (const c of req) raw += c;
  let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch {}
  if (req.method === 'GET' && url.pathname === '/agent/v1/updates') {
    a.polls.push(Object.fromEntries(url.searchParams));
    const off = Number(url.searchParams.get('offset') || 0);
    const timeout = Math.min(25, Math.max(0, Number(url.searchParams.get('timeout') || 0)));
    const deadline = Date.now() + timeout * 1000;
    for (;;) {
      const fresh = a.queue.filter(u => u.seq > off);
      if (fresh.length) {
        const messages = fresh.flatMap(u => u.payload.messages || []);
        const statuses = fresh.flatMap(u => u.payload.statuses || []);
        const contacts = fresh.flatMap(u => u.payload.contacts || []);
        if (a.rawEnvelope) return json(200, a.rawEnvelope(fresh[fresh.length - 1].seq));
        return json(200, envelope(a, messages, statuses, contacts, fresh[fresh.length - 1].seq));
      }
      if (Date.now() >= deadline) { res.writeHead(204); return res.end(); }
      await sleep(25);
    }
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/messages') {
    if (b.messaging_product !== 'whatsapp' || b.to !== a.creator)
      return json(400, { error: { message: 'Invalid participant format; expected "<type>:<int id>", where type = agent|user', code: 131009 } });
    a.sent.push(b); return json(200, { messages: [{ id: 'wamid.out' + a.sent.length }] });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/statuses') return json(200, { success: true });
  return json(404, { error: { message: 'unknown path', code: 100 } });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${stub.address().port}/agent/v1`;
const nowS = () => String(Math.floor(Date.now() / 1000));
const pushMsg = (tok, text, id) => { const a = agentOf(tok);
  a.queue.push({ seq: ++a.seq, payload: { messages: [{ from: a.creator, id: id || ('wamid.' + a.seq),
    timestamp: nowS(), type: 'text', text: { body: text } }],
    contacts: [{ wa_id: a.creator, profile: { name: 'FLS' } }] } }); };
setupEnv('v150', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550150',
  MSA_WHATSAPP_BASE: BASE, MSA_WHATSAPP_POLL_SECONDS: '1', MSA_WHATSAPP_POLL_GAP_MS: '20',
  MSA_WHATSAPP_BACKOFF_MS: '50', MSA_WHATSAPP_PAIR_SECONDS: '2' });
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

test('parseEnvelope: real entry/changes/value + defensive variants + unknown held', () => {
  const real = envelope(agentOf('x'), [{ from: 'user:1', id: 'w1', type: 'text', text: { body: 'hi' } }],
    [{ id: 'w0', status: 'read', recipient_id: 'user:1' }], [{ wa_id: 'user:1' }], 12);
  const env = WA.parseEnvelope(real);
  assert.equal(env.recognized, true);
  assert.equal(env.list.length, 1); assert.equal(env.statuses.length, 1); assert.equal(env.contacts.length, 1);
  assert.equal(env.entries, 1); assert.equal(env.changes, 1); assert.equal(env.next, 12);
  assert.equal(env.agentId, '987654321'); assert.equal(env.unparsedStructure, 0);
  assert.match(env.shape, /value\[messaging_product,metadata,contacts,messages,statuses\]/);
  // variants
  assert.equal(WA.parseEnvelope({ entry: [{ id: '9', messages: [{ id: 'a' }], next_offset: 3 }], next_offset: 3 }).list.length, 1);
  assert.equal(WA.parseEnvelope({ entry: [{ id: '9', value: { messages: [{ id: 'a' }] } }], next_offset: 3 }).list.length, 1);
  assert.equal(WA.parseEnvelope({ messages: [{ id: 'a' }], next_offset: 3 }).list.length, 1, 'legacy top-level still parses');
  const unknown = WA.parseEnvelope({ object: 'x', entry: [{ id: '9', changes: [{ field: 'messages', value: { mystery: [1] } }] }], next_offset: 12 });
  assert.ok(unknown.unparsedStructure > 0, 'unreadable value content flagged');
  assert.match(unknown.shape, /value\[mystery\]/);
  assert.equal(WA.parseEnvelope({ weird: 1, next_offset: 5 }).recognized, false);
});

test('retained hi in real envelope: learned, answered, offset advances (FLS 0->12 case)', async () => {
  const u = await makeUser('+17185550501');
  const TOK = 'wa-token-150-a';
  for (let i = 0; i < 12; i++) pushMsg(TOK, 'hi retained ' + i, 'wamid.150a' + i);
  const r = await WA.connect(u.id, TOK);
  assert.equal(r.state, 'connected');
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi retained 11'), 8000, 'retained answered');
  assert.equal(users.userById(u.id).whatsapp_offset, '12', 'offset advanced after handling all 12');
  assert.match(auditText(), /whatsapp\.poll_result.*12 message\(s\).*1 entry\/1 change\(s\).*1 contact\(s\)|whatsapp\.poll_result.*12 message/);
  assert.equal(WA.status(u.id).agent_label, 'agent …4321');
});

test('pairing hi lands in real envelope', async () => {
  const u = await makeUser('+17185550502');
  const TOK = 'wa-token-150-b';
  await WA.connect(u.id, TOK);
  assert.equal(WA.status(u.id).state, 'waiting');
  const pairing = WA.pairNow(u.id);
  await sleep(400);
  pushMsg(TOK, 'hi pairing 150', 'wamid.150b');
  const r = await pairing;
  assert.equal(r.test.paired, true);
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi pairing 150'), 8000, 'pairing answered');
});

test('unparsed content holds offset; once readable it handles and advances', async () => {
  const u = await makeUser('+17185550503');
  const TOK = 'wa-token-150-c';
  const a = agentOf(TOK);
  a.queue.push({ seq: ++a.seq, payload: { messages: [{ from: a.creator, id: 'wamid.150c',
    timestamp: nowS(), type: 'mystery_type', mystery: { blob: 1 } }] } });
  await WA.connect(u.id, TOK);
  await sleep(300);
  assert.equal(users.userById(u.id).whatsapp_offset, '0', 'offset NOT advanced past unparsed message');
  const chk = await WA.checkNow(u.id);
  assert.match(auditText(), /whatsapp\.unparsed_message.*offset held/);
  assert.match(auditText(), /whatsapp\.poll_result.*unparsed 1.*offset HELD/);
  // Meta shape becomes readable (same seq): now it must handle + advance, no loss
  a.queue[0].payload.messages = [{ from: a.creator, id: 'wamid.150c', timestamp: nowS(),
    type: 'text', text: { body: 'hi after fix' } }];
  await WA.checkNow(u.id);
  await until(() => a.sent.some(s => s.text?.body === 'echo: hi after fix'), 8000, 'held message answered');
  assert.equal(users.userById(u.id).whatsapp_offset, '1', 'offset advances once handled');
});

test('unknown envelope shape holds offset and audits nested keys', async () => {
  const u = await makeUser('+17185550504');
  const TOK = 'wa-token-150-d';
  const a = agentOf(TOK);
  pushMsg(TOK, 'hi hidden', 'wamid.150d');
  a.rawEnvelope = (next) => ({ object: 'whatsapp_business_account',
    entry: [{ id: a.agentId, changes: [{ field: 'messages', value: { mystery: [{ x: 1 }] } }] }],
    next_offset: next });
  await WA.connect(u.id, TOK);
  await sleep(300);
  assert.equal(users.userById(u.id).whatsapp_offset, '0', 'unknown shape: offset held');
  assert.match(auditText(), /whatsapp\.unknown_shape.*shape entry\[id,changes\] change\[field,value\] value\[mystery\].*offset held/);
  a.rawEnvelope = null;
  await WA.checkNow(u.id);
  await until(() => a.sent.some(s => s.text?.body === 'echo: hi hidden'), 8000, 'answered once shape readable');
});

test('statuses/contacts inside value: recipient learned, reaction known-skip advances', async () => {
  const u = await makeUser('+17185550505');
  const TOK = 'wa-token-150-e';
  const a = agentOf(TOK);
  a.queue.push({ seq: ++a.seq, payload: {
    statuses: [{ id: 'wamid.old', status: 'read', recipient_id: a.creator, timestamp: nowS() }],
    contacts: [{ wa_id: a.creator, profile: { name: 'FLS' } }],
    messages: [{ from: a.creator, id: 'wamid.react', timestamp: nowS(), type: 'reaction',
      reaction: { message_id: 'wamid.old', emoji: '👍' } }] } });
  const r = await WA.connect(u.id, TOK);
  assert.equal(r.state, 'connected', 'recipient learned from contacts/statuses in value');
  assert.equal(users.userById(u.id).whatsapp_offset, '1', 'reaction is knowingly skipped, offset advances');
  assert.ok(a.sent.some(s => /Connected ✓/.test(s.text?.body || '')), 'hi confirmation sent on connect');
});

test('upgrade replay: waiting row past retained updates resets to 0 and answers', async () => {
  const u = await makeUser('+17185550506');
  const TOK = 'wa-token-150-f';
  pushMsg(TOK, 'hi replay 150', 'wamid.150f');
  await WA.connect(u.id, TOK);
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi replay 150'), 8000, 'first answer');
  // simulate pre-1.1.36 damage on a fresh waiting user: offset beyond the buffer
  const u2 = await makeUser('+17185550507');
  const TOK2 = 'wa-token-150-g';
  pushMsg(TOK2, 'hi stranded', 'wamid.150g');
  db.run("UPDATE users SET whatsapp_status='waiting', whatsapp_offset='12', whatsapp_recipient=NULL WHERE id=?", u2.id);
  const { setSecret } = db;
  // connect() would reset itself; instead store token + run the upgrade migration path
  await WA.connect(u2.id, TOK2);   // sanity: normal connect answers it
  await until(() => agentOf(TOK2).sent.some(s => s.text?.body === 'echo: hi stranded'), 8000, 'stranded answered');
  // migration itself: flag off + offset damaged + startAll resets to 0
  db.setSetting('whatsapp_envelope_fix_1136', '0');
  db.run("UPDATE users SET whatsapp_offset='999' WHERE id=?", u2.id);
  WA.startAll();
  assert.equal(users.userById(u2.id).whatsapp_offset, '0', 'upgrade reset offset to 0');
  assert.match(auditText(), /whatsapp\.replay.*entry-envelope parser \(1\.1\.36\)/);
});
