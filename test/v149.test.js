// 1.1.35: WhatsApp 204-empty diagnosis. Live evidence (FLS, 1.1.34): omit-offset
// polls returned HTTP 204 forever, recipient never learned. whagent docs: omitted
// offset = head/new-only, offset=0 replays retained, 204 carries no next_offset.
// Fake Meta here enforces exactly that, holds long-polls open, and returns agent_id.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const agents = new Map();
const agentOf = (tok) => {
  if (!agents.has(tok)) agents.set(tok, { seq: 200, queue: [], sent: [], polls: [], creator: 'user:50972923564215', agentId: 'agent:987654321' });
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
    if (offParam === null) { res.writeHead(204); return res.end(); }   // head/new-only: retained invisible
    const off = Number(offParam);
    const timeout = Math.min(25, Math.max(0, Number(url.searchParams.get('timeout') || 0)));
    const deadline = Date.now() + timeout * 1000;
    for (;;) {
      const fresh = a.queue.filter(u => u.seq > off);
      if (fresh.length) {
        const messages = fresh.flatMap(u => u.payload.messages || []);
        return json(200, { object: 'whatsapp_business_account', entry: [{ id: a.agentId, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: '1' }, contacts: [], messages: messages, statuses: [] } }] }], next_offset: fresh[fresh.length - 1].seq });
      }
      if (Date.now() >= deadline) { res.writeHead(204); return res.end(); }
      await sleep(25);   // held long-poll: a hi sent during the window lands in THIS poll
    }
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
setupEnv('v149', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550149',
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

test('pairing 204 through whole window: mismatch wording, params in poll_result', async () => {
  const u = await makeUser('+17185550491');
  const TOK = 'wa-token-149-a';
  const c = await WA.connect(u.id, TOK);
  assert.equal(c.state, 'waiting');
  assert.equal(agentOf(TOK).polls[0].offset, '0', 'connect replays retained');
  assert.equal(agentOf(TOK).polls[0].limit, '50', 'documented limit sent');
  const t0 = Date.now();
  const r = await WA.pairNow(u.id);
  assert.ok(Date.now() - t0 >= 1800, 'pairing held the window open');
  assert.equal(r.test.ok, true); assert.equal(r.test.waiting, true); assert.equal(r.test.paired, false);
  assert.match(r.test.message, /WhatsApp returned no messages for this token\. Most likely the token is from a different agent/);
  assert.match(r.test.message, /Chat info.*View API key, copy it fresh and paste it here/);
  assert.equal(WA.status(u.id).state, 'waiting');
  assert.match(auditText(), /whatsapp\.pair_empty/);
  assert.match(auditText(), /whatsapp\.poll_result.*HTTP 204.*params offset=\d+ limit=50 timeout=\d+/);
});

test('hi during pairing window: connected, answered, agent identity masked', async () => {
  const u = await makeUser('+17185550492');
  const TOK = 'wa-token-149-b';
  await WA.connect(u.id, TOK);
  assert.equal(WA.status(u.id).state, 'waiting');
  const pairing = WA.pairNow(u.id);
  await sleep(400);
  pushMsg(TOK, 'hi pairing', 'wamid.149b');   // lands inside the held long-poll
  const r = await pairing;
  assert.equal(r.test.paired, true);
  assert.match(r.test.message, /Connected ✓/);
  assert.equal(WA.status(u.id).state, 'connected');
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi pairing'), 8000, 'pairing hi answered');
  assert.equal(WA.status(u.id).agent_label, 'agent …4321', 'masked agent identity shown');
  assert.ok(!JSON.stringify(WA.status(u.id)).includes('987654321'), 'full agent id never exposed');
  assert.match(auditText(), /whatsapp\.pair_ok/);
});

test('retained hi on connect via offset=0 (the 1.1.34 miss), identity stored', async () => {
  const u = await makeUser('+17185550493');
  const TOK = 'wa-token-149-c';
  pushMsg(TOK, 'hi retained 149', 'wamid.149c');
  const r = await WA.connect(u.id, TOK);
  assert.equal(r.state, 'connected');
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi retained 149'), 8000, 'retained answered');
  assert.equal(users.userById(u.id).whatsapp_agent_id, 'agent:987654321');
});

test('pair endpoint + card steps/pair button served', async () => {
  const u = await makeUser('+17185550494');
  const TOK = 'wa-token-149-d';
  await WA.connect(u.id, TOK);
  const base = `http://127.0.0.1:${app.port}`;
  const c = client(base);
  db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
  const before = ch.sent.length;
  await c.post('/api/u/login/code', { phone: u.phone, via: 'text' });
  const t = await until(() => ch.sent.slice(before).find(s => /web chat code is \d{6}/.test(s.text || '')), 5000, 'PIN');
  await c.post('/api/u/login/verify', { phone: u.phone, code: /(\d{6})/.exec(t.text)[1] });
  const r = await c.post('/api/u/whatsapp/pair', {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(JSON.stringify(r.data), /different agent/);
  const me = await (await fetch(base + '/me.html')).text().catch(() => '');
  const js = await (await fetch(base + '/me.js')).text().catch(() => '');
  assert.match(me + js, /Pair — send hi now/);
  assert.match(me + js, /Now send hi in your WhatsApp agent chat/);
});

test('admin Settings: WhatsApp is a count, per-person status under People (FLS)', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(path.join(HERE, '..', 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(HERE, '..', 'public', 'app.js'), 'utf8');
  assert.match(html, /id="waSummary"/);
  assert.match(html, /id="waSeeUsers"[^>]*>See users \(0\)/, 'collapsed See users toggle in Settings');
  assert.match(html, /id="waPeople" class="hidden"/, 'users list closed by default');
  assert.match(js, /waiting for their first message/);
  assert.match(js, /Hide users/);
  const u = users.userByPhone('+17185550492');
  const pub = users.publicUser(u);
  assert.equal(pub.whatsapp_detail.state, 'connected');
  assert.equal(pub.whatsapp_detail.agent_label, 'agent …4321');
  assert.ok(pub.whatsapp_detail.last_message_at, 'complete detail for People sheet');
});
