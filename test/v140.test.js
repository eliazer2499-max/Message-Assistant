// 1.1.26 (continued): admin bulk message (preview + confirm, approved only, lowest
// priority), admin analytics with pie charts from recorded data, ordering only after an
// explicit YES, and Terms/Privacy everyone must agree to (popup in app, AGREE by text,
// admin-editable, re-agree versioning). Live ordering on a real store and live WhatsApp
// delivery remain untested live.
import { setupEnv, until, client } from './helpers.js';
setupEnv('v140', { MSA_TERMS_GATE: '1' });   // legacy tests run with the gate off; here it is ON
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const db = await import('../src/db.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const router = await import('../src/router.js');
const terms = await import('../src/terms.js');
const orders = await import('../src/orders.js');
const { execTool } = await import('../src/tools/index.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
function approved(phone, name) { return users.approve(users.arrive({ phone, name, text: 'hi' }).user.id, 'test'); }
const ua = approved('+17185550601', 'Ay');
const ub = approved('+17185550602', 'Bee');
const up = users.arrive({ phone: '+17185550603', name: 'Pending', text: 'hi' }).user;   // stays pending
const ublock = approved('+17185550604', 'Blocked'); users.block(ublock.id, 'test');
auth.setPassword('admin-pass-140', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-140' });
const outboxFor = (uid, kind) => db.all('SELECT * FROM outbox WHERE user_id=? AND kind=? ORDER BY id', uid, kind);
const lastText = (uid) => db.get('SELECT text FROM outbox WHERE user_id=? ORDER BY id DESC LIMIT 1', uid)?.text || '';

test('terms: blocked until agreed; TERMS sends full text; AGREE by text opens the assistant', async () => {
  assert.equal(terms.needsAgree(users.userById(ua.id)), true, 'existing user must agree on next use');
  const r1 = await router.handleIncoming({ phone: ua.phone, text: 'what is the weather?', extId: 'v140-t1' });
  assert.equal(r1.action, 'terms_prompt');
  assert.match(lastText(ua.id), /reply AGREE/i);
  assert.match(lastText(ua.id), /no responsibility/i);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM jobs WHERE user_id=?", ua.id).n, 0, 'no AI job before agreeing');
  const r2 = await router.handleIncoming({ phone: ua.phone, text: 'TERMS', extId: 'v140-t2' });
  assert.equal(r2.action, 'terms_text');
  assert.match(lastText(ua.id), /Terms of Use/);
  assert.match(lastText(ua.id), /Privacy Policy/);
  assert.match(lastText(ua.id), /not end-to-end encrypted/i);
  const r3 = await router.handleIncoming({ phone: ua.phone, text: 'AGREE', extId: 'v140-t3' });
  assert.equal(r3.action, 'terms_agreed');
  const after = users.userById(ua.id);
  assert.equal(after.terms_version_agreed, 1);
  assert.ok(after.terms_agreed_at > 0, 'who/when/version recorded');
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='terms.agreed'"), 'audit-logged');
  // admin sees agreement status in People data
  const people = (await adm.get('/api/users')).data;
  assert.equal(people.users.find(u => u.id === ua.id).terms.agreed_version, 1);
  assert.equal(people.users.find(u => u.id === ub.id).terms.agreed_version, 0);
});

test('terms: publish new version — re-agree on asks everyone again; off grandfathers', async () => {
  terms.recordAgree(ub.id, 'text');
  const cur = (await adm.get('/api/terms')).data;
  assert.match(cur.terms_text, /no responsibility/);
  const v2 = (await adm.post('/api/terms', { terms_text: cur.terms_text + '\n\n8. Extra rule for version 2, added by the admin in Settings.', privacy_text: cur.privacy_text, require_reagree: true })).data;
  assert.equal(v2.version, 2);
  assert.equal(terms.needsAgree(users.userById(ua.id)), true, 're-agree on: version 1 agreement is not enough');
  const r = await router.handleIncoming({ phone: ua.phone, text: 'AGREE', extId: 'v140-t4' });
  assert.equal(r.action, 'terms_agreed');
  assert.equal(users.userById(ua.id).terms_version_agreed, 2);
  const v3 = (await adm.post('/api/terms', { terms_text: v2.terms_text + '\n\n9. Version 3 tweak, no need to bother everyone again.', privacy_text: cur.privacy_text, require_reagree: false })).data;
  assert.equal(v3.version, 3);
  assert.equal(terms.needsAgree(users.userById(ua.id)), false, 're-agree off: existing agreement stands');
  assert.equal(terms.needsAgree(users.userById(up.id)), true, 'never agreed: still asked');
  const badTerms = await adm.post('/api/terms', { terms_text: 'short', privacy_text: 'short' });
  assert.equal(badTerms.status, 400); assert.match(badTerms.data.error, /real text/);
});

test('terms: popup is on LOGIN after account creation, not during creation (1.1.28)', async () => {
  const pub = await (await fetch(base + '/api/u/terms')).json();
  assert.equal(pub.version, 3);
  assert.match(pub.privacy_text, /secure vault/);
  const me = await (await fetch(base + '/me')).text();
  assert.match(me, /id="termsModal"/, 'popup exists on the account page (shown on login)');
  const home = await (await fetch(base + '/')).text();
  assert.doesNotMatch(home, /id="termsModal"/, 'no terms popup in the create-account flow');
  // create account (even if a stale client sends terms_agree, it is NOT recorded)
  const r = await fetch(base + '/api/u/create-account', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '+17185550605', name: 'New Person', terms_agree: true }) });
  assert.equal(r.status, 200, await r.clone().text().catch(() => ''));
  const nu = users.userByPhone('+17185550605');
  assert.ok(!nu.terms_version_agreed, 'not agreed at creation');
  assert.equal(terms.needsAgree(nu), true, 'must agree on first login');
  // first login: the account page state says the popup is needed; agreeing records it
  users.approve(nu.id, 'test');
  const c = client(base);
  await c.post('/api/u/login/code', { phone: '+17185550605' });
  const t = await until(() => ch.sent.find(s => s.phone === '+17185550605' && /code is \d{6}/.test(s.text || '')), 5000, 'PIN text');
  assert.equal((await c.post('/api/u/login/verify', { phone: '+17185550605', code: /code is (\d{6})/.exec(t.text)[1] })).status, 200);
  const meState = (await c.get('/api/u/me')).data;
  assert.equal(meState.terms.needs_agree, true, 'popup shows on login');
  const agreed = (await c.post('/api/u/terms/agree')).data;
  assert.equal(agreed.needs_agree, false);
  assert.equal(users.userByPhone('+17185550605').terms_version_agreed, 3, 'agreed on login, recorded');
});

test('bulk: preview counts approved only; no confirm = no send; paced at lowest priority', async () => {
  const p = (await adm.post('/api/bulk/preview', { text: 'Hello everyone', channel: 'connected' })).data;
  const labels = p.recipients.map(r => r.label);
  assert.ok(labels.includes('Ay') && labels.includes('Bee'));
  assert.ok(!labels.includes('Pending') && !labels.includes('Blocked'), 'never pending/blocked');
  assert.equal(p.count, p.by_channel.text + p.by_channel.whatsapp);
  const noConfirm = await adm.post('/api/bulk/send', { text: 'Hello everyone', channel: 'connected' });
  assert.equal(noConfirm.status, 400, 'no accidental blast: confirm is required');
  assert.match(noConfirm.data.error, /confirm/i);
  assert.equal(outboxFor(ua.id, 'bulk').length, 0, 'nothing queued without confirm');
  const sent = (await adm.post('/api/bulk/send', { text: 'Hello everyone — update tonight', channel: 'connected', confirm: true })).data;
  assert.equal(sent.total, p.count);
  const row = outboxFor(ua.id, 'bulk')[0];
  assert.ok(row, 'queued for Ay');
  assert.equal(row.priority, 8, 'bulk below live replies (5)');
  assert.equal(outboxFor(up.id, 'bulk').length, 0, 'pending gets nothing');
  await until(() => db.get('SELECT status FROM outbox WHERE id=?', row.id).status === 'sent', 5000, 'bulk delivered by mock channel');
  const recent = (await adm.get('/api/bulk')).data;
  assert.equal(recent.recent[0].id, sent.id);
  assert.ok(recent.recent[0].counts.sent >= 1, 'per-user delivery recorded');
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='bulk.sent'"), 'audit: who sent, count');
  // whatsapp-only with nobody connected: preview 0, send refused plainly
  const pw = (await adm.post('/api/bulk/preview', { text: 'hi', channel: 'whatsapp' })).data;
  assert.equal(pw.count, 0);
  const nobody = await adm.post('/api/bulk/send', { text: 'hi', channel: 'whatsapp', confirm: true });
  assert.equal(nobody.status, 400); assert.match(nobody.data.error, /Nobody/);
});

test('analytics: numbers come from recorded usage/jobs/audit; charts render offline', async () => {
  const day = new Date().toLocaleDateString('en-CA');
  db.run('INSERT INTO usage(user_id, day, messages, model_calls, tokens, replies, searches, browser_ms) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(user_id, day) DO UPDATE SET messages=messages+excluded.messages, model_calls=model_calls+excluded.model_calls',
    ua.id, day, 10, 12, 5000, 9, 2, 1000);
  db.run("INSERT INTO jobs(user_id, status, text, created, updated, channel, timing) VALUES(?, 'done', 'q', ?, ?, 'whatsapp', ?)",
    ua.id, Date.now(), Date.now(), JSON.stringify({ calls: [{ key: 'Gemini 1' }, { key: 'Gemini 1' }, { key: 'Groq 1' }] }));
  db.run("INSERT INTO jobs(user_id, status, text, created, updated, channel, timing) VALUES(?, 'done', 'q', ?, ?, 'web', ?)",
    ub.id, Date.now(), Date.now(), JSON.stringify({ calls: [{ key: 'Gemini 1' }] }));
  const a = (await adm.get('/api/analytics?range=7')).data;
  assert.ok(a.totals.messages >= 10);
  assert.deepEqual(a.ai_by_key[0], { label: 'Gemini 1', value: 3 }, 'AI calls by key from recorded timings');
  assert.ok(a.by_channel.some(c => c.label === 'WhatsApp' && c.value >= 1));
  assert.ok(a.by_channel.some(c => c.label === 'App chat' && c.value >= 1), 'app chat recorded as its own channel');
  assert.ok(a.top_users.some(u => u.label === 'Ay' && u.messages >= 10));
  assert.ok(a.per_day.length >= 1);
  assert.ok(Array.isArray(a.media) && Array.isArray(a.errors));
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /id="v-analytics"/);
  assert.match(html, /data-v="analytics"/);
  assert.doesNotMatch(html, /cdn|chart\.js/i, 'no external chart library');
  const js = await (await fetch(base + '/app.js')).text();
  assert.match(js, /pieChart/);
  assert.doesNotMatch(js, /https?:\/\/[^'"]*(cdn|chart)/i);
});

test('orders: confirmation question first; NO cancels; YES places via a follow-up job; no YES = no order', async () => {
  const u = users.userById(ua.id);
  const r = await execTool('order_confirm', { summary: '2x milk 1L', store: 'Example Store', price: '$4.00', delivery: '$2.00', total: '$6.00' }, { userId: ua.id, channel: 'text' });
  assert.match(r.note, /Do NOT order/);
  assert.match(lastText(ua.id), /Please confirm this order/);
  assert.match(lastText(ua.id), /Total: \$6\.00/);
  assert.match(lastText(ua.id), /Reply YES/);
  const o1 = orders.pendingFor(ua.id);
  assert.ok(o1);
  // cannot be placed before YES
  const early = await execTool('order_placed', { order_id: o1.id, confirmation: 'Order #1' }, { userId: ua.id });
  assert.match(early.error, /only be placed after/);
  const no = await router.handleIncoming({ phone: ua.phone, text: 'NO', extId: 'v140-o1' });
  assert.equal(no.action, 'order_cancelled');
  assert.equal(orders.pendingFor(ua.id), null);
  assert.match(lastText(ua.id), /nothing was ordered/);
  // fresh question (changed price) then YES
  await execTool('order_confirm', { summary: '2x milk 1L', store: 'Example Store', price: '$5.00', delivery: '$2.00', total: '$7.00' }, { userId: ua.id, channel: 'text' });
  const o2 = orders.pendingFor(ua.id);
  assert.notEqual(o2.id, o1.id);
  const yes = await router.handleIncoming({ phone: ua.phone, text: 'YES', extId: 'v140-o2' });
  assert.equal(yes.action, 'order_confirmed');
  const job = db.get("SELECT * FROM jobs WHERE user_id=? AND status='queued' ORDER BY id DESC LIMIT 1", ua.id);
  assert.match(job.text, /confirmed order #\d+/);
  assert.match(job.text, /total \$7\.00/);
  assert.match(job.text, /do NOT order: call order_confirm again/, 'changed price needs a fresh YES');
  const placed = await execTool('order_placed', { order_id: o2.id, confirmation: 'Order number 123, arriving tomorrow.' }, { userId: ua.id, channel: 'text' });
  assert.match(placed.note, /recorded/);
  assert.match(lastText(ua.id), /Your order is placed/);
  assert.match(lastText(ua.id), /Order number 123/);
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='order.confirmed'"));
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='order.placed'"));
});

const canRun140 = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && (await import('node:fs')).existsSync(process.env.MSA_CHROMIUM);
test('browser: create account (no terms popup) -> login -> terms popup -> agree -> in',
  { skip: canRun140 ? false : 'no Playwright/Chromium here', timeout: 180000 }, async () => {
    await adm.post('/api/settings', { new_accounts_approval: '0' });
    const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
    const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
    const errors = [];
    try {
      const p = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p.on('pageerror', e => errors.push(e.message));
      await p.goto(base + '/me');
      await p.waitForSelector('#login:not(.hidden)');
      await p.click('#showCreate');
      await p.waitForSelector('#fCreate:not(.hidden)');
      assert.equal(await p.evaluate(() => document.querySelector('#termsModal').classList.contains('hidden')), true,
        'no terms popup during account creation');
      await p.fill('#cName', 'Popup Person');
      await p.fill('#cPhone', '+17185550606');
      await p.click('#fCreate button[type=submit]');
      await p.waitForSelector('#fPhone:not(.hidden)');
      assert.equal(await p.evaluate(() => document.querySelector('#termsModal').classList.contains('hidden')), true,
        'still no popup right after creation');
      // first login -> popup
      const before = ch.sent.length;
      await p.fill('#lPhone', '+17185550606');
      await p.click('#fPhone button[type=submit]');
      await p.waitForSelector('#fCode:not(.hidden)');
      const t = await until(() => ch.sent.slice(before).find(s => s.phone === '+17185550606' && /code is \d{6}/.test(s.text || '')), 10000, 'PIN text');
      await p.fill('#lCode', /code is (\d{6})/.exec(t.text)[1]);
      await p.click('#fCode button[type=submit]');
      await p.waitForSelector('#termsModal:not(.hidden)', { timeout: 15000 });
      await p.click('#termsAgree');
      await p.waitForFunction(() => document.querySelector('#termsModal').classList.contains('hidden'));
      await p.waitForSelector('#app:not(.hidden)');
      assert.ok(users.userByPhone('+17185550606').terms_version_agreed > 0, 'agreement recorded on login');
      assert.deepEqual(errors, []);
    } finally { await b.close(); await adm.post('/api/settings', { new_accounts_approval: '1' }); }
  });
