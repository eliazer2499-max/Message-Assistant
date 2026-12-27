// 1.1.44 additions (FLS 2026-12-19): browser parallel for a few users (default 3,
// cap 5), payment card in the secure vault (sealed, last-4 only, checkout fill
// after YES), cyber-security/WAF (scanner paths, payloads, flood, headers) and
// FLS's exact rule: 10 wrong login/PIN tries from one IP -> blocked 1 hour,
// admin unblock, temporary-PIN path never blocked. Long memory (1.1.37) re-checked.
import { setupEnv, client, sleep } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
setupEnv('v159', { MSA_PUBLIC_URL: 'https://msg.soft-tech.net', MSA_ADMIN_PHONE: '+16465550159' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const db = await import('../src/db.js');
const B = await import('../src/browser.js');
const VAULT = await import('../src/vault.js');
const SEC = await import('../src/security.js');
const portal = await import('../src/portal.js');
const { TOOLS } = await import('../src/tools/index.js');
const runTool = (name, args, ctx) => TOOLS.find(x => x.name === name).run(args, ctx);
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.44');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
auth.setPassword('admin-pass-159', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-159' });
const t = Date.now();
const mkUser = (phone, name) => Number(db.run(
  "INSERT INTO users(phone, name, status, created, last_seen, account) VALUES(?,?,'approved',?,?,1)",
  phone, name, t - 86400000, t).lastInsertRowid);
const alice = mkUser('+16465551011', 'Alice');
const raw = async (method, p, { ip, body } = {}) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(ip ? { 'X-Forwarded-For': ip } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
};

test('browser parallel: default 3, three users truly at once, fairness queue', async () => {
  assert.equal(db.setting('browser_parallel'), '3');
  let running = 0, peak = 0; const order = [];
  const job = (id, ms) => B.inBrowserQueue(id, async () => {
    running++; peak = Math.max(peak, running); order.push('start' + id);
    await sleep(ms); running--; order.push('end' + id); return id;
  });
  const out = await Promise.all([job(11, 250), job(12, 250), job(13, 250), job(11, 10)]);
  assert.deepEqual(out, [11, 12, 13, 11]);
  assert.equal(peak, 3, 'three different users ran at the same time');
  assert.ok(order.indexOf('start11', 1) > order.indexOf('end11'), 'same user never runs two steps at once (own page)');
  const st = B.stats(); assert.equal(st.running, 0); assert.equal(st.waiting, 0);
});

test('security: exactly 10 wrong logins block the IP for 1 hour; unblock restores', async () => {
  const ip = '203.0.113.10';
  for (let i = 1; i <= 9; i++) {
    const r = await raw('POST', '/api/login/password', { ip, body: { username: 'attacker', password: 'wrong-' + i } });
    assert.ok([401, 429].includes(r.status), `try ${i} refused, not blocked yet (${r.status})`);
    assert.equal(SEC.blockedUntil(ip), 0, `not blocked after ${i} tries`);
  }
  const tenth = await raw('POST', '/api/login/password', { ip, body: { username: 'attacker', password: 'wrong-10' } });
  assert.ok([401, 429].includes(tenth.status));
  const until = SEC.blockedUntil(ip);
  assert.ok(until > Date.now() + 55 * 60000 && until < Date.now() + 65 * 60000, 'blocked about 1 hour');
  const blocked = await raw('GET', '/api/me', { ip });
  assert.equal(blocked.status, 403); assert.match(blocked.data.error, /temporarily blocked/);
  const auditRow = db.get("SELECT * FROM audit WHERE action='security.ip_blocked' ORDER BY id DESC");
  assert.ok(auditRow && auditRow.detail.includes(ip), 'audit security.ip_blocked');
  // monitor shows it; admin unblocks; access returns
  const mon = await adm.get('/api/monitor');
  assert.ok(mon.data.security.blocked.some(b => b.ip === ip), 'monitor lists blocked IP');
  assert.equal(mon.data.security.fail_limit, 10); assert.equal(mon.data.security.block_minutes, 60);
  const un = await adm.post('/api/security/unblock', { ip });
  assert.equal(un.status, 200); assert.equal(SEC.blockedUntil(ip), 0);
  assert.equal((await raw('GET', '/api/me', { ip })).status, 200);
  // temporary-PIN path is never IP-blocked (no false lockout of the admin)
  SEC.blockIp('203.0.113.11', 'test block', 60);
  portal.setTempPassword('temp-pin-159', 10, 'admin');
  const temp = await raw('POST', '/api/u/login/temp', { ip: '203.0.113.11', body: { phone: '+16465551011', password: 'temp-pin-159' } });
  assert.equal(temp.status, 200, 'temp PIN sign-in works from a blocked IP');
  SEC.unblock('203.0.113.11');
});

test('WAF: scanner paths + payloads blocked/logged, headers present, legit use fine', async () => {
  const ip = '203.0.113.20';
  for (const p of ['/.env', '/wp-admin/', '/wp-login.php', '/.git/config', '/phpmyadmin/']) {
    const r = await raw('GET', p, { ip });
    assert.equal(r.status, 403, p + ' blocked');
  }
  assert.ok(SEC.blockedUntil(ip) > 0, 'repeat scanner probing auto-blocks the IP');
  assert.ok(db.get("SELECT COUNT(*) AS n FROM audit WHERE action='security.scanner'").n >= 5, 'scanner hits logged');
  const sqli = await raw('GET', "/api/me?q=' OR '1'='1", { ip: '203.0.113.21' });
  assert.equal(sqli.status, 403, 'SQLi payload blocked');
  const xss = await raw('GET', '/api/me?q=<script>alert(1)</script>', { ip: '203.0.113.22' });
  assert.equal(xss.status, 403, 'XSS payload blocked');
  const ok = await raw('GET', '/api/me', { ip: '203.0.113.23' });
  assert.equal(ok.status, 200, 'legit request unaffected');
  assert.match(ok.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(ok.headers.get('x-frame-options'), 'DENY');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.match(ok.headers.get('strict-transport-security') || '', /max-age=/, 'HSTS on https public URL');
  assert.ok(!ok.headers.get('server'), 'no server banner');
  // CSRF: state change without token refused; with token works (adm client carries it)
  const noCsrf = await fetch(base + '/api/security/unblock', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adm.state().cookie }, body: JSON.stringify({ ip: 'x' }) });
  assert.equal(noCsrf.status, 403, 'CSRF token required');
  // request flood: lower the limit, hammer, get blocked; restore
  db.setSetting('security_rate_per_min', '30'); SEC._resetForTest();
  let last = 0;
  for (let i = 0; i < 35; i++) last = (await raw('GET', '/api/me', { ip: '203.0.113.24' })).status;
  assert.equal(last, 403, 'flood rate-limited/blocked');
  db.setSetting('security_rate_per_min', '300'); SEC._resetForTest();
});

test('vault card: validation, sealed, last-4 only, admin switch, delete', async () => {
  assert.equal(VAULT.luhnOk('4242424242424242'), true);
  assert.equal(VAULT.luhnOk('4242424242424241'), false);
  assert.throws(() => VAULT.addCard(alice, { number: '4242424242424241', expiry: '08/28', cvc: '123', name: 'Alice' }), /does not look right/);
  assert.throws(() => VAULT.addCard(alice, { number: '4242424242424242', expiry: '01/20', cvc: '123', name: 'Alice' }), /expired/);
  assert.throws(() => VAULT.addCard(alice, { number: '4242424242424242', expiry: '08/28', cvc: '12', name: 'Alice' }), /security code/);
  const entry = VAULT.addCard(alice, { number: '4242 4242 4242 4242', expiry: '08/28', cvc: '987', name: 'Alice A', label: 'My Visa' });
  assert.equal(entry.kind, 'card'); assert.equal(entry.card_last4, '4242'); assert.equal(entry.card_brand, 'Visa');
  const listed = JSON.stringify(VAULT.listEntries(alice));
  assert.ok(!listed.includes('4242424242424242') && !listed.includes('987'), 'number/CVC never listed');
  const vl = await runTool('vault_list', {}, { userId: alice });
  assert.ok(JSON.stringify(vl).includes('ending 4242') && !JSON.stringify(vl).includes('4242424242424242'), 'brain sees last 4 only');
  const va = await runTool('vault_api', { entry: 'My Visa', url: 'https://api.example.com/x' }, { userId: alice });
  assert.match(va.error, /payment card/, 'card refused as API token');
  const auditRow = db.get("SELECT * FROM audit WHERE action='vault.card_added' ORDER BY id DESC");
  assert.ok(auditRow.detail.includes('4242') && !auditRow.detail.includes('4242424242424242'), 'audit has last4, no number');
  // admin switch off blocks adding
  db.setSetting('vault_card_enabled', '0');
  assert.throws(() => VAULT.addCard(alice, { number: '4242424242424242', expiry: '08/28', cvc: '123', name: 'Alice' }), /turned off/);
  db.setSetting('vault_card_enabled', '1');
  return entry;
});

test('checkout fill: refused before YES, fills after confirmed order, bank step stops plainly', async (t2) => {
  if (!canRun) return t2.skip('no Chromium rig');
  const entry = VAULT.listEntries(alice).find(e => e.kind === 'card');
  const pending = Number(db.run("INSERT INTO orders(user_id, summary, store, total_text, status, created, expires) VALUES(?, 'Taxi', 'Tzfat Taxi', '650 NIS', 'pending_confirmation', ?, ?)",
    alice, Date.now(), Date.now() + 3600000).lastInsertRowid);
  const early = await runTool('checkout_fill_card', { order_id: pending }, { userId: alice });
  assert.match(early.error, /only after the person replies YES/, 'no fill before YES');
  db.run("UPDATE orders SET status='confirmed' WHERE id=?", pending);
  const page = await B.userPage(alice);
    await page.setContent(`<html><body><h1>Checkout</h1><form>
      <input autocomplete="cc-name"><input autocomplete="cc-number">
      <input autocomplete="cc-exp"><input autocomplete="cc-csc">
      <button>Pay</button></form></body></html>`);
    const filled = await runTool('checkout_fill_card', { order_id: pending }, { userId: alice });
    assert.match(filled.card_filled || '', /Visa ending 4242/);
    assert.ok(!JSON.stringify(filled).includes('4242424242424242'), 'tool result never carries the number');
    const vals = await page.evaluate(() => [...document.querySelectorAll('input')].map(i => i.value));
    assert.deepEqual(vals, ['Alice A', '4242424242424242', '08/28', '987'], 'fields filled server-side');
    const used = db.get("SELECT * FROM audit WHERE action='vault.card_used' ORDER BY id DESC");
    assert.ok(used.detail.includes('4242') && !used.detail.includes('4242424242424242'), 'use audited without number');
    // 3-D Secure page: plain stop, nothing filled
    await page.setContent('<html><body><h1>3-D Secure</h1><p>Bank verification: enter the one-time code from your bank.</p><input autocomplete="cc-number"></body></html>');
    const bank = await runTool('checkout_fill_card', { order_id: pending }, { userId: alice });
    assert.equal(bank.bank_verification, true);
    assert.equal(await page.evaluate(() => document.querySelector('input').value), '');

  VAULT.removeEntry(alice, entry.id);
  assert.equal(VAULT.listEntries(alice).filter(e => e.kind === 'card').length, 0, 'card deleted anytime');
});

test('long memory (1.1.37) still works: save, recall, forget, isolation', async () => {
  const bob = mkUser('+16465551012', 'Bob');
  await runTool('memory_save', { fact: 'Alice likes tea with mint' }, { userId: alice });
  const mine = await runTool('memory_recall', {}, { userId: alice });
  assert.ok(JSON.stringify(mine).includes('tea with mint'), 'recall works');
  const his = await runTool('memory_recall', {}, { userId: bob });
  assert.ok(!JSON.stringify(his).includes('tea with mint'), 'isolated per person');
  const notes = await adm.get('/api/users/' + alice);
  assert.ok(JSON.stringify(notes.data).includes('tea with mint'), 'admin/user memory list intact');
});

test('UI: monitor Security section + vault card form (screenshots)', async (t2) => {
  if (!canRun) return t2.skip('no Chromium rig');
  SEC.blockIp('203.0.113.99', '10 wrong login/PIN tries in 15 minutes (limit 10)', 60);
  VAULT.addCard(alice, { number: '5555555555554444', expiry: '09/29', cvc: '321', name: 'Alice A' });
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  try {
    fs.mkdirSync(SHOTS, { recursive: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.on('pageerror', e => errors.push(String(e)));
    await page.goto(base + '/admin');
    await page.waitForSelector('#login:not(.hidden)');
    await page.click('#chooseAdmin');
    await page.fill('#lUser', 'admin'); await page.fill('#lPass', 'admin-pass-159');
    await page.click('#fPass button[type=submit]');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await page.evaluate(() => document.querySelector('[data-tile="monitor"]').click());
    await page.waitForSelector('#v-monitor:not(.hidden)');
    await page.waitForFunction(() => /203\.0\.113\.99/.test(document.querySelector('#monSecurity')?.textContent || ''), null, { timeout: 10000 });
    const text = await page.evaluate(() => document.body.innerText);
    assert.match(text, /Security/, 'security section on monitor');
    assert.match(text, /203\.0\.113\.99/, 'blocked IP listed');
    assert.match(text, /Unblock/, 'unblock button');
    assert.match(text, /Browser tasks running/, 'browser running/waiting vs limit');
    await page.evaluate(() => document.querySelector('#monSecurity').scrollIntoView());
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, 'security-phone.png') });
    // user page: sign in as Alice via temp PIN, open Connected accounts, card form + last4
    portal.setUserPassword(alice, 'alice-pass-159');
    const upage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    upage.on('pageerror', e => errors.push(String(e)));
    await upage.goto(base + '/me');
    await upage.waitForSelector('#login:not(.hidden)');
    await upage.click('#showPassword');
    await upage.fill('#pPhone', '+16465551011'); await upage.fill('#pPass', 'alice-pass-159');
    await upage.click('#fPassword button[type=submit]');
    await upage.waitForTimeout(1800);
    await upage.click('button:has-text("Secure Vault")'); // 1.1.49 own section
    await upage.waitForTimeout(1200);
    const utext = await upage.evaluate(() => document.body.innerText);
    assert.match(utext, /Payment card/, 'card form shown');
    assert.match(utext, /ending 4444/, 'saved card last4 shown');
    assert.ok(!utext.includes('5555555555554444'), 'full number never on page');
    await upage.evaluate(() => document.querySelector('#cardBox').scrollIntoView());
    await upage.waitForTimeout(400);
    await upage.screenshot({ path: path.join(SHOTS, 'vault-card-phone.png') });
    assert.deepEqual(errors, [], 'no page errors');
  } finally { await browser.close(); }
});
