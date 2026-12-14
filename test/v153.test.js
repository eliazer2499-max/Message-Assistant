// 1.1.39 originally, SUPERSEDED 1.1.40 (FLS final wording): "how can I order means
// info. Order me or I need one means I need one." Info gets full info + offer.
// Live evidence (FLS WhatsApp screenshot, 2026-12-14 13:48 IST, on 1.1.38):
// "Can you order me a local car ride in Jerusalem" correctly got detail-gathering,
// but earlier "So how can I order a gett?" got "download the Gett app... from your
// phone's app store". The 1.1.38 guard caught flat refusals, not how-to deflection.
// End users have no internet/apps. Gett consumer booking in Israel is app-only
// (web platform is business/UK), so the assistant orders a local taxi instead.
import { setupEnv, until, sleep } from './helpers.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
setupEnv('v153', { MSA_MOCK_MODULE: path.join(HERE, 'mock-ride.js'), MSA_ADMIN_PHONE: '+16465550153' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const router = await import('../src/router.js');
const agent = await import('../src/agent.js');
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

test('prompt + guard units: how-can-I-order is INFO, order-me/I-need is intent', async () => {
  const u = await makeUser('+17185550801');
  const prompt = agent.systemPrompt(u);
  assert.match(prompt, /is an INFORMATION question/);
  assert.match(prompt, /order me one/);
  assert.match(prompt, /IS an order: gather details/);
  assert.match(prompt, /ordering through Gett is YOUR job, not theirs/);
  assert.match(prompt, /secure vault-entry link so they enter it there, then book after their YES/);
  assert.match(prompt, /offer the local taxi alternative with its price instead/);
  assert.equal(agent.orderIntent('So how can I order a gett?'), false, 'info question, not an order (1.1.40)');
  assert.equal(agent.orderInfoQuestion('So how can I order a gett?'), true);
  assert.equal(agent.orderIntent('how do I book a taxi?'), false);
  assert.equal(agent.orderIntent('I need a car'), true);
  assert.equal(agent.orderIntent('order me one'), true);
  assert.equal(agent.orderIntent('Can you order me a local car ride in Jerusalem'), true);
  assert.equal(agent.orderIntent('how much is a car?'), false, 'price question is not an order');
  assert.equal(agent.orderDeflection("you will need to download the Gett app on your smartphone"), true);
  assert.equal(agent.orderDeflection("you can download it from your phone's app store"), true);
  assert.equal(agent.orderDeflection('visit the website to book'), true);
  assert.equal(agent.orderDeflection('Yes — I can order it for you. Where should it pick you up?'), false);
  assert.equal(agent.wantsInstructions('explain how the Gett app works'), true);
  assert.equal(agent.wantsInstructions('how can I order a gett?'), false);
  assert.equal(agent.orderInfoQuestion('I need a car'), false);
});

test('scripted Tzfat context -> "how can I order a gett?": INFO answer + offer, no detail-gathering', async () => {
  const u = await makeUser('+17185550802');
  await router.handleIncoming({ phone: u.phone, text: "I'm now in Tzfat when is the bus to Jerusalem?", extId: 'v153-1' });
  await lastJobDone(u.id, /line 982/);
  await router.handleIncoming({ phone: u.phone, text: 'So how can I order a gett?', extId: 'v153-2' });
  const t = await lastJobDone(u.id, /order me one/);
  assert.match(t, /smartphone app/, 'info explained in full');
  assert.match(t, /500 to 800 NIS/, 'alternative + price in chat');
  assert.doesNotMatch(t, /exact pickup place/, 'info question does NOT detail-gather');
  assert.ok(!db.get("SELECT 1 FROM audit WHERE action='order.deflection_replaced'"), 'guard does not fire on info');
});

test('explicit instructions request stays instructions; ride flow unchanged', async () => {
  const u = await makeUser('+17185550803');
  await router.handleIncoming({ phone: u.phone, text: 'explain how the Gett app works', extId: 'v153-3' });
  const t = await lastJobDone(u.id, /The Gett app works like this/);
  assert.match(t, /download the app/, 'asked-for instructions are allowed');
  await router.handleIncoming({ phone: u.phone, text: 'Can you order me a car?', extId: 'v153-4' });
  const t2 = await lastJobDone(u.id, /Yes — I can order the car for you/);
  assert.doesNotMatch(t2, /I cannot book or order a taxi/);
});
