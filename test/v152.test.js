// 1.1.38: ordering a car/ride (and services generally) instead of refusing.
// Live evidence (FLS WhatsApp screenshot, 2026-12-14 13:10 IST, on 1.1.37): context
// worked (Tzfat→Jerusalem taxi 500–800 NIS vs bus 982), then "Can you order me a car?"
// got "I cannot book or order a taxi... use Gett or call a taxi station". Ordering with
// confirmation existed since 1.1.26 but was framed only as store checkout/delivery, so
// the brain flat-refused. The scripted brain here gives that same refusal; the server
// guard must turn it into detail-gathering, then details -> order_confirm -> YES gate.
import { setupEnv, until, sleep } from './helpers.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
setupEnv('v152', { MSA_MOCK_MODULE: path.join(HERE, 'mock-ride.js'), MSA_ADMIN_PHONE: '+16465550152' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const router = await import('../src/router.js');
const orders = await import('../src/orders.js');
const agent = await import('../src/agent.js');
const { execTool, declarations } = await import('../src/tools/index.js');
const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
test.after(async () => { await app.stop(); });
async function makeUser(phone) {
  ch.inject({ phone, text: 'hi' });
  const u = await until(() => users.userByPhone(phone));
  router.approveAndWelcome(u.id); await sleep(50);
  return users.userById(u.id);
}
const textsFor = (uid) => db.all('SELECT text FROM outbox WHERE user_id=? ORDER BY id', uid).map(r => r.text).join('\n---\n');
const lastJobDone = async (uid, re) => until(() => {
  const t = textsFor(uid); return re.test(t) ? t : null;
}, 8000, 'reply matching ' + re);

test('prompt + tools: rides/services are orders, never flat-refuse, cash + vault routes named', async () => {
  const u = await makeUser('+17185550701');
  const prompt = agent.systemPrompt(u);
  assert.match(prompt, /Ordering rides and services — NEVER flat-refuse/);
  assert.match(prompt, /never answer "I cannot book that", "use Gett\/Uber\/the app", or "call them yourself"/);
  assert.match(prompt, /exact pickup place, destination, when, passengers, name and phone number for the driver/);
  assert.match(prompt, /pay the driver in cash/);
  assert.match(prompt, /vault_request_login to send the secure link/);
  assert.match(prompt, /You cannot place phone calls: only say that after you have genuinely tried the web booking routes/);
  assert.match(prompt, /company name, phone number, price estimate/);
  assert.match(prompt, /never flat-refuse a ride\/service order/);
  const decl = declarations(undefined, u).find(t => t.name === 'order_confirm');
  assert.match(decl.description, /car\/taxi ride, appointment, ticket or any service/);
  assert.match(decl.description, /pay the driver in cash/);
  assert.equal(agent.orderIntent('Can you order me a car?'), true);
  assert.equal(agent.orderIntent('book me a taxi for 2pm'), true);
  assert.equal(agent.orderIntent('how much is a car?'), false, 'price question is not an order');
  assert.equal(agent.flatOrderRefusal('I cannot book or order a taxi or car ride for you directly.'), true);
  assert.equal(agent.flatOrderRefusal('Yes, I can order it — where should it pick you up?'), false);
});

test('scripted Tzfat bus -> car price -> order: refusal replaced by detail-gathering, then confirmation gate', async () => {
  const u = await makeUser('+17185550702');
  await router.handleIncoming({ phone: u.phone, text: "I'm now in Tzfat when is the bus to Jerusalem?", extId: 'v152-1' });
  await lastJobDone(u.id, /line 982/);
  await router.handleIncoming({ phone: u.phone, text: 'How much is a car?', extId: 'v152-2' });
  await lastJobDone(u.id, /500 to 800 NIS/);
  await router.handleIncoming({ phone: u.phone, text: 'Can you order me a car?', extId: 'v152-3' });
  const t = await lastJobDone(u.id, /Yes — I can order the car for you/);
  assert.doesNotMatch(t, /I cannot book or order a taxi/, 'flat refusal never reaches the person');
  assert.doesNotMatch(t, /using local apps like Gett/, 'no "use the app yourself"');
  assert.match(t, /exact pickup place/);
  assert.match(t, /how many passengers/);
  assert.match(t, /name and phone number for the driver/);
  assert.match(t, /ask you to confirm before I book/);
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='order.refusal_replaced'"), 'guard audited');
  // details -> confirmation question (fake booking route), nothing booked yet
  await router.handleIncoming({ phone: u.phone, text: 'Pickup Old City Tzfat today 14:00, destination Jerusalem, 2 passengers, name FLS phone +972500000000', extId: 'v152-4' });
  const t2 = await lastJobDone(u.id, /Please confirm this order/);
  assert.match(t2, /Private car Tzfat \(Old City\) to Jerusalem/);
  assert.match(t2, /From: Tzfat Taxi/);
  assert.match(t2, /When \/ details: Pickup today 14:00/);
  assert.match(t2, /Total: about 650 NIS, pay the driver in cash/);
  assert.match(t2, /Reply YES to place this order, or NO to cancel\. Nothing is ordered or booked until you reply YES\./);
  const pending = orders.pendingFor(u.id);
  assert.ok(pending, 'confirmation pending');
  // gate: cannot place before YES
  const early = await execTool('order_placed', { order_id: pending.id, confirmation: 'Booked' }, { userId: u.id });
  assert.match(early.error, /only be placed after the person replies YES/);
  // YES -> booking job -> placed with cash detail
  const yes = await router.handleIncoming({ phone: u.phone, text: 'YES', extId: 'v152-5' });
  assert.equal(yes.action, 'order_confirmed');
  const t3 = await lastJobDone(u.id, /Your order is placed/);
  assert.match(t3, /Booked with Tzfat Taxi, pickup today 14:00, pay the driver about 650 NIS in cash/);
  assert.equal(orders.pendingFor(u.id), null);
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='order.placed'"));
});

test('no login saved for the booking service: secure vault link path, never password by chat', async () => {
  const u = await makeUser('+17185550703');
  const r = await execTool('vault_request_login', { label: 'Gett', site: 'gett.com' }, { userId: u.id, channel: 'whatsapp' });
  assert.equal(r.sent, true);
  const t = textsFor(u.id);
  assert.match(t, /secure link/);
  assert.match(t, /Never send your password by text/);
  assert.doesNotMatch(t, /send me your password/i);
});
