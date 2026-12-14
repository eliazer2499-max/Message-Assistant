// 1.1.40: (1) order-intent distinction (FLS final wording: "how can I order means
// info. Order me or I need one means I need one"); (2) "Done." bug — light-rail
// hours question answered bare "Done." because an empty model answer fell back to
// 'Done.'; (3) first WhatsApp message offers the site icon to save in contacts
// (image file + caption; Agent API has no contacts/vCard send type documented).
import { setupEnv, until, sleep } from './helpers.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const agents = new Map();
const agentOf = (tok) => {
  if (!agents.has(tok)) agents.set(tok, { seq: 0, queue: [], sent: [], uploads: [], creator: 'user:50972923564299', agentId: '987654322' });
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
    const off = Number(url.searchParams.get('offset') || 0);
    const timeout = Math.min(25, Math.max(0, Number(url.searchParams.get('timeout') || 0)));
    const deadline = Date.now() + timeout * 1000;
    for (;;) {
      const fresh = a.queue.filter(u => u.seq > off);
      if (fresh.length) return json(200, { object: 'whatsapp_business_account',
        entry: [{ id: a.agentId, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp',
          metadata: { display_phone_number: '15550000000', phone_number_id: '111' },
          contacts: fresh.flatMap(u => u.contacts || []), messages: fresh.flatMap(u => u.messages || []), statuses: [] } }] }],
        next_offset: fresh[fresh.length - 1].seq });
      if (Date.now() >= deadline) { res.writeHead(204); return res.end(); }
      await sleep(25);
    }
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/media') {
    a.uploads.push({ bytes: raw.length, multipart: /multipart\/form-data/.test(req.headers['content-type'] || '') });
    return json(200, { id: 'media-icon-1' });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/messages') {
    if (b.messaging_product !== 'whatsapp' || b.to !== a.creator)
      return json(400, { error: { message: 'Invalid participant format', code: 131009 } });
    a.sent.push(b); return json(200, { messages: [{ id: 'wamid.out' + a.sent.length }] });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/statuses') return json(200, { success: true });
  return json(404, { error: { message: 'unknown path', code: 100 } });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${stub.address().port}/agent/v1`;
const nowS = () => String(Math.floor(Date.now() / 1000));
const pushMsg = (tok, text, id) => { const a = agentOf(tok);
  a.queue.push({ seq: ++a.seq, messages: [{ from: a.creator, id: id || ('wamid.' + a.seq),
    timestamp: nowS(), type: 'text', text: { body: text } }],
    contacts: [{ wa_id: a.creator, profile: { name: 'FLS' } }] }); };
setupEnv('v154', { MSA_MOCK_MODULE: path.join(HERE, 'mock-ride.js'), MSA_ADMIN_PHONE: '+16465550154',
  MSA_WHATSAPP_BASE: BASE, MSA_WHATSAPP_POLL_SECONDS: '1', MSA_WHATSAPP_POLL_GAP_MS: '20',
  MSA_WHATSAPP_BACKOFF_MS: '50', MSA_WHATSAPP_PAIR_SECONDS: '2', MSA_BATCH_MS: '1200' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const router = await import('../src/router.js');
const agent = await import('../src/agent.js');
const WA = await import('../src/whatsapp.js');
const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
test.after(async () => { await app.stop(); stub.close(); });
async function makeUser(phone) {
  ch.inject({ phone, text: 'hi' });
  const u = await until(() => users.userByPhone(phone));
  router.approveAndWelcome(u.id); await sleep(50);
  return users.userById(u.id);
}
const textsFor = (uid) => db.all('SELECT text FROM outbox WHERE user_id=? ORDER BY id', uid).map(r => r.text).join('\n---\n');

test('intent units: info vs order-me vs I-need-one', () => {
  assert.equal(agent.orderInfoQuestion('how can I order a gett?'), true);
  assert.equal(agent.orderIntent('how can I order a gett?'), false);
  assert.equal(agent.orderIntent('order me a car'), true);
  assert.equal(agent.orderIntent('I need a car'), true);
  assert.equal(agent.orderIntent('I need one'), true);
  assert.equal(agent.orderIntent('I need to know the bus times'), false);
});

test('"I need a car" enters ordering flow (refusal replaced)', async () => {
  const u = await makeUser('+17185550901');
  await router.handleIncoming({ phone: u.phone, text: 'I need a car', extId: 'v154-1' });
  const t = await until(() => { const x = textsFor(u.id); return /I can order the car for you/.test(x) ? x : null; }, 8000, 'detail-gathering');
  assert.doesNotMatch(t, /Use Gett yourself/);
  assert.match(t, /exact pickup place/);
});

test('"Done." bug: empty model answer to a question is retried, real answer sent', async () => {
  const u = await makeUser('+17185550902');
  await router.handleIncoming({ phone: u.phone, text: 'Till when is the rekavet hakolo work in Jerusalem israel', extId: 'v154-2' });
  const t = await until(() => { const x = textsFor(u.id); return /light rail/.test(x) ? x : null; }, 8000, 'light rail answer');
  assert.match(t, /23:30/, 'actual hours answered in full');
  assert.doesNotMatch(t, /(^|\n)Done\.\s*($|\n)/, 'bare Done never sent');
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='brain.empty_reply_retry'"), 'retry audited');
});

test('first WhatsApp message: contact icon offered once as image file, not repeated', async () => {
  const u = await makeUser('+17185550903');
  const TOK = 'wa-token-154-a';
  pushMsg(TOK, 'hi', 'wamid.154a1');
  const r = await WA.connect(u.id, TOK);
  assert.equal(r.state, 'connected');
  await until(() => agentOf(TOK).sent.some(s => s.type === 'image'), 8000, 'icon image sent');
  const imgs = agentOf(TOK).sent.filter(s => s.type === 'image');
  assert.equal(imgs.length, 1, 'icon offered once');
  assert.equal(imgs[0].image.id, 'media-icon-1', 'uploaded file referenced by id');
  assert.match(imgs[0].image.caption, /Save me in your contacts/);
  assert.match(imgs[0].image.caption, /contact picture/);
  assert.doesNotMatch(imgs[0].image.caption, /https?:\/\//, 'never a link');
  assert.ok(agentOf(TOK).uploads.length >= 1 && agentOf(TOK).uploads[0].bytes > 1000, 'real icon bytes uploaded');
  assert.ok(users.userById(u.id).whatsapp_icon_sent_at, 'dedupe stamp saved');
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='whatsapp.contact_icon_sent'"), 'audited');
  // second message: no repeat
  pushMsg(TOK, 'hi again', 'wamid.154a2');
  await until(() => agentOf(TOK).sent.some(s => s.text?.body === 'echo: hi again'), 8000, 'second answered');
  await sleep(300);
  assert.equal(agentOf(TOK).sent.filter(s => s.type === 'image').length, 1, 'not repeated');
  // admin switch off: no offer for a new person
  db.setSetting('whatsapp_contact_icon', '0');
  const u2 = await makeUser('+17185550904');
  const TOK2 = 'wa-token-154-b';
  pushMsg(TOK2, 'hi', 'wamid.154b1');
  await WA.connect(u2.id, TOK2);
  await until(() => agentOf(TOK2).sent.some(s => s.text?.body === 'echo: hi'), 8000, 'answered with switch off');
  await sleep(300);
  assert.equal(agentOf(TOK2).sent.filter(s => s.type === 'image').length, 0, 'switch off = no icon offer');
  db.setSetting('whatsapp_contact_icon', '1');
});

test('batch: two messages 1s apart = one answer; spaced = separate answers', async () => {
  const u = await makeUser('+17185550905');
  await router.handleIncoming({ phone: u.phone, text: 'part one of my question', extId: 'v154-b1' });
  await sleep(1000);
  await router.handleIncoming({ phone: u.phone, text: 'part two of my question', extId: 'v154-b2' });
  const t = await until(() => { const x = textsFor(u.id); return /One answer for both parts/.test(x) ? x : null; }, 9000, 'batched answer');
  assert.equal((t.match(/One answer for both parts/g) || []).length, 1, 'answered once');
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='brain.messages_batched'"), 'batch audited');
  const before = db.all('SELECT id FROM outbox WHERE user_id=? AND kind=?', u.id, 'reply').length;
  await router.handleIncoming({ phone: u.phone, text: 'a later separate question', extId: 'v154-b3' });
  await until(() => db.all('SELECT id FROM outbox WHERE user_id=? AND kind=?', u.id, 'reply').length > before, 9000, 'separate answer');
});

test('batch: two DIFFERENT questions back-to-back = two separate answers', async () => {
  const u = await makeUser('+17185550906');
  await router.handleIncoming({ phone: u.phone, text: 'different questions: when is the bus to Jerusalem?', extId: 'v154-c1' });
  await sleep(300);
  await router.handleIncoming({ phone: u.phone, text: 'different: what is the weather in Tzfat?', extId: 'v154-c2' });
  await until(() => { const x = textsFor(u.id); return /line 982/.test(x) && /sunny/.test(x) ? x : null; }, 9000, 'both answers');
  const replies = db.all('SELECT text FROM outbox WHERE user_id=? AND kind=? ORDER BY id', u.id, 'reply').map(r => r.text);
  assert.ok(replies.some(r => /line 982/.test(r) && !/sunny/.test(r)), 'bus answer its own message');
  assert.ok(replies.some(r => /sunny/.test(r) && !/line 982/.test(r)), 'weather answer its own message');
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='brain.batch_split_answers'"), 'split audited');
});
