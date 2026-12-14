// 1.1.37: WhatsApp 409 conflict self-healing. Live evidence (FLS screenshot,
// 2026-12-14 12:11 IST, on 1.1.36): "Stopped: another program is already reading
// this agent" — a 409 killed polling permanently. Fake Meta here 409s any second
// concurrent /updates poll on a token, like real Meta.
import { setupEnv, until, sleep } from './helpers.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const agents = new Map();
const agentOf = (tok) => {
  if (!agents.has(tok)) agents.set(tok, { seq: 0, queue: [], sent: [], polls: [],
    creator: 'user:50972923564215', agentId: '987654321',
    inFlight: 0, maxConcurrent: 0, conflicts409: 0, forceConflict: false, statuses: [], failStatuses: false });
  return agents.get(tok);
};
const envelope = (a, messages, next) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: a.agentId, changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '15550000000', phone_number_id: '111' },
    contacts: [{ wa_id: a.creator, profile: { name: 'FLS' } }], messages, statuses: [] } }] }],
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
    a.inFlight++; a.maxConcurrent = Math.max(a.maxConcurrent, a.inFlight);
    try {
      if (a.inFlight > 1 || a.forceConflict) {   // Meta: one reader per token
        a.conflicts409++;
        return json(409, { error: { message: 'another poller holds this agent', code: 1752041 } });
      }
      const off = Number(url.searchParams.get('offset') || 0);
      const timeout = Math.min(25, Math.max(0, Number(url.searchParams.get('timeout') || 0)));
      const deadline = Date.now() + timeout * 1000;
      for (;;) {
        const fresh = a.queue.filter(u => u.seq > off);
        if (fresh.length)
          return json(200, envelope(a, fresh.map(u => u.msg), fresh[fresh.length - 1].seq));
        if (Date.now() >= deadline) { res.writeHead(204); return res.end(); }
        await sleep(25);
      }
    } finally { a.inFlight--; }
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/messages') {
    if (b.messaging_product !== 'whatsapp' || b.to !== a.creator)
      return json(400, { error: { message: 'Invalid participant format', code: 131009 } });
    a.sent.push(b); return json(200, { messages: [{ id: 'wamid.out' + a.sent.length }] });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/statuses') {
    a.statuses.push(b);
    if (a.failStatuses) return json(500, { error: { message: 'status boom' } });
    return json(200, { success: true });
  }
  return json(404, { error: { message: 'unknown path', code: 100 } });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${stub.address().port}/agent/v1`;
const nowS = () => String(Math.floor(Date.now() / 1000));
const pushMsg = (tok, text, id) => { const a = agentOf(tok);
  a.queue.push({ seq: ++a.seq, msg: { from: a.creator, id: id || ('wamid.' + a.seq),
    timestamp: nowS(), type: 'text', text: { body: text } } }); };
setupEnv('v151', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550151',
  MSA_WHATSAPP_BASE: BASE, MSA_WHATSAPP_POLL_SECONDS: '1', MSA_WHATSAPP_POLL_GAP_MS: '20',
  MSA_WHATSAPP_BACKOFF_MS: '50', MSA_WHATSAPP_PAIR_SECONDS: '3',
  MSA_WHATSAPP_CONFLICT_BACKOFF_MS: '120', MSA_WHATSAPP_CONFLICT_BACKOFF_CAP_MS: '500',
  MSA_WHATSAPP_TYPING_REFRESH_MS: '80' });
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

test('concurrent pair+test+check+loop: one in-flight poll per token, no 409', async () => {
  const u = await makeUser('+17185550601');
  const TOK = 'wa-token-151-a';
  await WA.connect(u.id, TOK);
  assert.equal(WA.status(u.id).state, 'waiting');
  const all = Promise.all([WA.pairNow(u.id), WA.testConnection(u.id), WA.checkNow(u.id), WA.checkNow(u.id)]);
  await sleep(400);
  pushMsg(TOK, 'hi concurrent', 'wamid.151a');
  const [pair] = await all;
  assert.equal(pair.test.paired, true, 'pairing landed through the shared poll');
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi concurrent'), 8000, 'answered');
  assert.equal(agentOf(TOK).maxConcurrent, 1, 'never two concurrent /updates on one token');
  assert.equal(agentOf(TOK).conflicts409, 0, 'no 409 from our own entry points');
  assert.doesNotMatch(auditText(), new RegExp(`whatsapp\\.conflict #${u.id}`));
  assert.equal(WA.status(u.id).state, 'connected');
});

test('forced 409: busy wording, backoff, automatic recovery without manual press', async () => {
  const u = await makeUser('+17185550602');
  const TOK = 'wa-token-151-b';
  const a = agentOf(TOK);
  a.forceConflict = true;   // e.g. old process still holding its long-poll after update
  const r = await WA.connect(u.id, TOK);
  assert.equal(r.test.ok, true, 'busy is not failure');
  assert.equal(r.test.busy, true);
  assert.match(r.test.message, /WhatsApp is busy.*only one reader.*Retrying automatically/);
  assert.doesNotMatch(r.test.message, /Turn that off|another program/);
  assert.equal(WA.status(u.id).state, 'conflict');
  assert.equal(WA.status(u.id).busy, true);
  assert.match(auditText(), new RegExp(`whatsapp\\.conflict #${u.id}:.*entry=test, in-flight=1, queued=\\d+; retrying automatically in \\d+s`));
  // manual check during conflict joins safely and also reports busy, no second poller
  const chk = await WA.checkNow(u.id);
  assert.equal(chk.test.busy, true);
  assert.equal(a.maxConcurrent, 1);
  // other reader finishes: loop recovers by itself
  a.forceConflict = false;
  pushMsg(TOK, 'hi after busy', 'wamid.151b');
  await until(() => a.sent.some(s => s.text?.body === 'echo: hi after busy'), 10000, 'auto-recovered and answered');
  assert.equal(WA.status(u.id).state, 'connected');
  assert.match(auditText(), new RegExp(`whatsapp\\.conflict_cleared #${u.id}`));
});

test('same token on two records: one primary poller, shared status, one answer', async () => {
  const u1 = await makeUser('+17185550603');
  const u2 = await makeUser('+17185550604');
  const TOK = 'wa-token-151-c';
  const a = agentOf(TOK);
  await WA.connect(u1.id, TOK);
  const r2 = await WA.connect(u2.id, TOK);
  assert.equal(WA.status(u2.id).shared_token, true, 'secondary knows it shares');
  assert.ok(!WA._loops().includes(u2.id), 'secondary does not poll');
  assert.ok(WA._loops().includes(u1.id), 'primary polls');
  assert.match(auditText(), new RegExp(`whatsapp\\.shared_token #${u2.id}`));
  pushMsg(TOK, 'hi shared', 'wamid.151c');
  await until(() => a.sent.some(s => s.text?.body === 'echo: hi shared'), 8000, 'answered once');
  await sleep(600);
  assert.equal(a.sent.filter(s => s.text?.body === 'echo: hi shared').length, 1, 'exactly one answer');
  assert.equal(a.maxConcurrent, 1);
  assert.equal(a.conflicts409, 0);
  const chk = await WA.checkNow(u2.id);   // secondary check joins primary poll
  assert.equal(chk.test.ok, true);
  assert.equal(WA.status(u2.id).state, 'connected', 'secondary synced from primary');
  assert.equal(r2.state, 'waiting');
});

test('restart overlap: stop/start cycle + stuck conflict row revives and recovers', async () => {
  const u = await makeUser('+17185550605');
  const TOK = 'wa-token-151-d';
  const a = agentOf(TOK);
  await WA.connect(u.id, TOK);
  // simulate pre-1.1.37 damage: stuck conflict, loop dead
  WA.stopLoop(u.id);
  await sleep(150);
  db.run("UPDATE users SET whatsapp_status='conflict', whatsapp_offset='12', whatsapp_error='Stopped' WHERE id=?", u.id);
  db.setSetting('whatsapp_conflict_fix_1137', '0');
  a.forceConflict = true;   // old process still holding the token at boot
  WA.startAll();
  assert.equal(users.userById(u.id).whatsapp_offset, '0', 'stuck conflict row reset for re-read');
  await until(() => WA.status(u.id).state === 'conflict', 8000, 'busy while old reader holds');
  a.forceConflict = false;
  pushMsg(TOK, 'hi revived', 'wamid.151d');
  await until(() => a.sent.some(s => s.text?.body === 'echo: hi revived'), 10000, 'revived loop answered');
  assert.equal(WA.status(u.id).state, 'connected');
  // clean stop/start handover: no concurrent polls across the cycle
  await WA.stopAll();
  WA.startAll();
  pushMsg(TOK, 'hi handover', 'wamid.151e');
  await until(() => a.sent.some(s => s.text?.body === 'echo: hi handover'), 8000, 'answered after handover');
  assert.equal(a.maxConcurrent, 1, 'handover never ran two pollers');
});

test('typing indicator: sent before reply, refreshed, stops on send, failure harmless', async () => {
  const u = await makeUser('+17185550606');
  const TOK = 'wa-token-151-e';
  const a = agentOf(TOK);
  await WA.connect(u.id, TOK);
  pushMsg(TOK, 'slow please think', 'wamid.151f');   // mock brain sleeps 300ms
  await until(() => a.statuses.some(x => x.typing_indicator?.type === 'text' && x.message_id === 'wamid.151f'
    && x.messaging_product === 'whatsapp' && x.status === 'read'), 8000, 'typing sent');
  await until(() => a.sent.some(x => /echo: slow/.test(x.text?.body || '')), 8000, 'reply sent');
  const typingAtReply = a.statuses.filter(x => x.typing_indicator).length;
  assert.ok(typingAtReply >= 2, 'typing refreshed while brain worked (' + typingAtReply + ')');
  assert.deepEqual(WA._typing(), [], 'typing stopped after reply');
  await sleep(300);
  assert.equal(a.statuses.filter(x => x.typing_indicator).length, typingAtReply, 'no typing after reply');
  // typing endpoint failing never blocks the reply
  a.failStatuses = true;
  pushMsg(TOK, 'hi despite typing failure', 'wamid.151g');
  await until(() => a.sent.some(x => /echo: hi despite/.test(x.text?.body || '')), 8000, 'reply despite typing failure');
  assert.match(auditText(), new RegExp(`whatsapp\\.typing_failed #${u.id}`));
  a.failStatuses = false;
});

test('duplicate Connected hi: once per connect across test/pair/replay paths', async () => {
  const u = await makeUser('+17185550607');
  const TOK = 'wa-token-151-f';
  const a = agentOf(TOK);
  pushMsg(TOK, 'hi first', 'wamid.151h');
  await WA.connect(u.id, TOK);            // retained hi -> connected + hi confirmation
  await WA.testConnection(u.id);
  await WA.pairNow(u.id);
  await WA.checkNow(u.id);
  await WA.testConnection(u.id);
  await sleep(300);
  assert.equal(a.sent.filter(x => /Hi! Connected/.test(x.text?.body || '')).length, 1, 'exactly one Connected hi');
});

test('long-term memory: told on WhatsApp, recalled in a new chat, dated, deletable, isolated', async () => {
  const u = await makeUser('+17185550608');
  const other = await makeUser('+17185550609');
  const TOK = 'wa-token-151-g';
  const a = agentOf(TOK);
  await WA.connect(u.id, TOK);
  pushMsg(TOK, 'remember my daughter Sara starts school in September', 'wamid.151i');
  await until(() => db.get('SELECT id FROM memory WHERE user_id=? AND fact LIKE ?', u.id, '%Sara%'), 8000, 'memory saved');
  // duplicate save refused
  pushMsg(TOK, 'remember my daughter Sara starts school in September', 'wamid.151j');
  await sleep(700);
  assert.equal(db.all('SELECT id FROM memory WHERE user_id=? AND fact LIKE ?', u.id, '%Sara%').length, 1, 'no duplicate memory');
  // new chat, different channel: memory rides in the brain context with its date
  const chats = await import('../src/chats.js');
  const agent = await import('../src/agent.js');
  const c2 = chats.createChat(u.id, 'Fresh chat');
  assert.ok(c2 && c2.id, 'new chat created');
  const prompt = agent.systemPrompt(users.userById(u.id));
  assert.match(prompt, /What you remember about them/);
  assert.match(prompt, /\[\d{4}-\d{2}-\d{2}\] my daughter Sara starts school in September/);
  assert.match(prompt, /save it with memory_save right away, without being asked/);
  assert.doesNotMatch(agent.systemPrompt(users.userById(other.id)), /Sara/, 'isolated per person');
  // account-page API shape: list + delete own only (route logic via db, session covered in browser suites)
  const notes = db.all('SELECT id, fact, ts FROM memory WHERE user_id=? ORDER BY id DESC', u.id);
  assert.ok(notes.length >= 1 && notes[0].ts > 0);
});

test('conversation context: bus then car follow-up carries history + rules to the brain', async () => {
  const u = await makeUser('+17185550610');
  const TOK = 'wa-token-151-h';
  const a = agentOf(TOK);
  await WA.connect(u.id, TOK);
  const mock = await import('./mock-model.js');
  const before = mock.calls.length;
  pushMsg(TOK, "I'm now in Tzfat when is the bus to Jerusalem?", 'wamid.151k');
  await until(() => a.sent.some(x => /echo:.*bus to Jerusalem/.test(x.text?.body || '')), 8000, 'bus answered');
  pushMsg(TOK, 'How much is a car?', 'wamid.151l');
  await until(() => a.sent.some(x => /echo: How much is a car/.test(x.text?.body || '')), 8000, 'car answered');
  const carCall = mock.calls.slice(before).reverse().find(c =>
    c.items.some(i => i.role === 'user' && /How much is a car/.test(i.text || '')));
  assert.ok(carCall, 'brain call for car turn found');
  assert.ok(carCall.items.some(i => /bus to Jerusalem/.test(i.text || '')), 'bus turn in context for car follow-up');
  assert.match(carCall.system, /short follow-up inherits the topic, places and options/);
  assert.match(carCall.system, /bus vs car/);
  assert.match(carCall.system, /next departures TODAY/);
  assert.match(carCall.system, /NEVER tell them to check a website, app, station board/);
});
