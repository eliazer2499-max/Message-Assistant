// 1.1.44: live usage monitor in admin dashboard (FLS 2026-12-19: "see the
// usage on the assistant. Like accounts active tasks now and more. I will be
// able to monitor the usage and CPU and global brain."). Home tile + own
// Monitor page, auto-refresh with pause: accounts, tasks now (live list),
// CPU/server, global brain (masked keys), usage today.
import { setupEnv, client, sleep } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
setupEnv('v158', { MSA_PUBLIC_URL: 'https://msg.soft-tech.net', MSA_ADMIN_PHONE: '+16465550158' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const db = await import('../src/db.js');
const aikeys = await import('../src/aikeys.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
auth.setPassword('admin-pass-158', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-158' });

// ---- seed a live-looking system ----
const t = Date.now();
const mkUser = (phone, name, status, lastSeen, extra = {}) => Number(db.run(
  'INSERT INTO users(phone, name, status, created, last_seen, last_channel, whatsapp_status) VALUES(?,?,?,?,?,?,?)',
  phone, name, status, t - 86400000, lastSeen, extra.channel || 'text', extra.wa || null).lastInsertRowid);
const alice = mkUser('+16465551001', 'Alice', 'approved', t - 60000, { channel: 'whatsapp', wa: 'connected' });
const bob = mkUser('+16465551002', 'Bob', 'approved', t - 3600000);
mkUser('+16465551003', 'Waiting Wendy', 'pending', t - 120000);
mkUser('+16465551004', 'Blocked Ben', 'blocked', t - 86400000);
const today = new Date(t).toLocaleDateString('en-CA', { timeZone: db.setting('timezone') || 'America/New_York' });
db.run('INSERT INTO usage(user_id, day, messages, replies, model_calls, tokens, tokens_in, tokens_out) VALUES(?,?,?,?,?,?,?,?)', alice, today, 5, 5, 7, 42000, 38000, 4000);
db.run('INSERT INTO usage(user_id, day, messages, replies, model_calls, tokens, tokens_in, tokens_out) VALUES(?,?,?,?,?,?,?,?)', bob, today, 2, 2, 2, 9000, 8000, 1000);
// a brain turn in flight + one queued + one waiting for a free key
const SECRET = 'sk-monitor-secret-value-158-do-not-show';
const sysKey = aikeys.addKey({ kind: 'gemini', name: 'Gemini main', key: SECRET });
aikeys.markOk(sysKey.id);
const ownKey = aikeys.addKey({ kind: 'gemini', name: 'Alice own', key: 'sk-alice-own-secret-158' }, alice);
db.run("INSERT INTO jobs(user_id, status, text, channel, created, updated, media) VALUES(?, 'running', 'private question text', 'whatsapp', ?, ?, ?)",
  alice, t - 90000, t - 30000, JSON.stringify([{ token: 'x', kind: 'audio' }]));
db.run("INSERT INTO jobs(user_id, status, text, channel, created, updated, retry_at) VALUES(?, 'queued', 'hi', 'text', ?, ?, ?)", bob, t - 10000, t - 10000, t + 3600000);   // retry_at future: stays queued, pump must not run it
db.run("INSERT INTO jobs(user_id, status, text, channel, created, updated, timing) VALUES(?, 'done', 'hi', 'whatsapp', ?, ?, ?)",
  alice, t - 3600000, t - 3590000, JSON.stringify({ calls: [
    { ms: 900, key: 'Gemini main', key_id: sysKey.id, own: false, tokens_in: 10000, tokens_out: 500, tokens_total: 10500, tokens_estimated: false },
    { ms: 700, key: 'Alice own', key_id: ownKey.id, own: true, tokens_in: 2000, tokens_out: 200, tokens_total: 2200, tokens_estimated: true }] }));
db.run("INSERT INTO outbox(user_id, text, kind, channel, status, created, media) VALUES(?, 'x', 'reply', 'simplesender', 'queued', ?, 'tok')", alice, t - 5000);   // 1.1.45: simplesender off = row stays queued (whatsapp sender raced the assert)
db.run("INSERT INTO outbox(user_id, text, kind, channel, status, created, sent_at) VALUES(?, 'x', 'reply', 'whatsapp', 'sent', ?, ?)", alice, t - 60000, t - 59000);
db.run('INSERT INTO reminders(user_id, text, due, active, created) VALUES(?,?,?,?,?)', bob, 'call the bank', t + 3600000, 1, t);
db.run("INSERT INTO orders(user_id, summary, store, total_text, status, created, expires) VALUES(?, 'Taxi Tzfat to Jerusalem', 'Tzfat Taxi', '650 NIS', 'pending_confirmation', ?, ?)",
  alice, t - 60000, t + 3600000);
db.run("INSERT INTO google_actions(user_id, summary, action, status, created, expires) VALUES(?, 'Add task: test', '{}', 'pending_confirmation', ?, ?)",
  bob, t - 60000, t + 3600000);
db.run("INSERT INTO connections(user_id, provider, account, status, created, updated) VALUES(?, 'google', 'alice@example.com', 'connected', ?, ?)", alice, t, t);

test('monitor API: every section, in-flight task listed, keys masked', async () => {
  const anon = await fetch(base + '/api/monitor');
  assert.equal(anon.status, 401, 'admin only');
  const r = await adm.get('/api/monitor');
  assert.equal(r.status, 200);
  const m = r.data;
  const raw = JSON.stringify(m);
  assert.ok(!raw.includes(SECRET) && !raw.includes('sk-alice-own-secret'), 'no secret value ever');
  assert.ok(!raw.includes('private question text'), 'message text stays private');
  // server / CPU
  assert.equal(m.server.version, fs.readFileSync(new URL('../VERSION', import.meta.url), 'utf8').trim());
  assert.ok(m.server.node.startsWith('v'));
  assert.ok(typeof m.server.cpu.process_pct === 'number' && m.server.cpu.process_pct >= 0);
  assert.ok(m.server.cpu.cores >= 1 && m.server.cpu.load.length === 3);
  assert.ok(m.server.memory.process_rss_bytes > 0 && m.server.memory.system_total_bytes > 0);
  assert.ok(m.server.uptime_seconds >= 0 && m.server.public_url === 'https://msg.soft-tech.net');
  // accounts
  assert.equal(m.accounts.total, 4);
  assert.equal(m.accounts.approved, 2); assert.equal(m.accounts.waiting, 1); assert.equal(m.accounts.blocked, 1);
  assert.equal(m.accounts.active_today, 2); assert.equal(m.accounts.active_now, 2, 'Alice + Wendy seen in 5 min');
  assert.equal(m.accounts.channels.whatsapp_connected, 1);
  assert.equal(m.accounts.channels.google_connected, 1);
  assert.equal(m.accounts.channels.own_ai_keys_people, 1);
  assert.ok(m.accounts.recent.some(u => u.label === 'Alice'));
  // tasks now: live list, not just counts
  assert.equal(m.tasks.brain.running, 1); assert.equal(m.tasks.brain.queued, 1);
  const running = m.tasks.brain.jobs.find(j => j.status === 'running');
  assert.equal(running.who, 'Alice'); assert.equal(running.channel, 'WhatsApp');
  assert.ok(running.elapsed_ms >= 25000 && running.has_media);
  assert.equal(m.tasks.media_jobs.length, 1);
  assert.equal(m.tasks.outbox.pending, 1); assert.equal(m.tasks.outbox.items[0].who, 'Alice');
  assert.equal(m.tasks.reminders_due.length, 1); assert.equal(m.tasks.reminders_due[0].who, 'Bob');
  assert.equal(m.tasks.waiting_yes.length, 2);
  assert.ok(m.tasks.waiting_yes.some(w => w.kind === 'order' && /Taxi/.test(w.summary)));
  assert.ok(m.tasks.waiting_yes.some(w => w.kind === 'google'));
  assert.ok('browser' in m.tasks && 'running' in m.tasks.browser);
  // global brain
  assert.equal(m.brain.answering_now.name, 'Gemini main');
  const sk = m.brain.system_keys.find(k => k.name === 'Gemini main');
  assert.ok(sk.masked && !sk.masked.includes('monitor-secret'), 'masked only: ' + sk.masked);
  assert.equal(sk.requests_7d, 1);
  assert.deepEqual(sk.tokens_7d, { in: 10000, out: 500, total: 10500, estimated_calls: 0 }, 'per-key tokens');
  assert.equal(m.brain.own_keys.length, 1); assert.equal(m.brain.own_keys[0].owner, 'Alice');
  assert.equal(m.brain.own_keys[0].tokens_7d.estimated_calls, 1, 'estimated labeled');
  assert.equal(m.brain.today.model_calls, 9);
  // Brain = AI tokens: in/out/total today + 7d, top token users
  assert.equal(m.brain.today.tokens_in, 46000); assert.equal(m.brain.today.tokens_out, 5000);
  assert.equal(m.brain.today.tokens_total, 51000);
  assert.equal(m.brain.last7d.tokens_total, 51000);
  assert.equal(m.brain.top_token_users_today[0].label, 'Alice');
  assert.equal(m.brain.top_token_users_today[0].tokens_in, 38000);
  assert.ok(m.tasks.browser.limit >= 1, 'browser running/waiting vs limit');
  assert.equal(m.brain.today.own_key_calls_24h, 1); assert.equal(m.brain.today.system_key_calls_24h, 1);
  // usage today
  assert.equal(m.usage.totals.messages, 7);
  assert.ok(m.usage.channels.find(c => c.channel === 'whatsapp').in >= 2);
  assert.equal(m.usage.top_users_today[0].label, 'Alice');
  assert.ok('failures_24h' in m.usage && 'credits_spent_24h' in m.usage);
  // second sample: CPU is a live delta, still sane
  await sleep(300);
  const m2 = (await adm.get('/api/monitor')).data;
  assert.ok(typeof m2.server.cpu.process_pct === 'number' && m2.server.cpu.process_pct >= 0 && m2.server.cpu.process_pct < 10000);
  assert.ok(m2.at > m.at);
});

test('provider token counts normalize (Gemini + OpenAI shapes), none = null', async () => {
  const { normalizeUsage } = await import('../src/models.js');
  assert.deepEqual(normalizeUsage({ promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5, totalTokenCount: 125 }),
    { tokens_in: 100, tokens_out: 25, tokens_total: 125, estimated: false });
  assert.deepEqual(normalizeUsage({ prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }),
    { tokens_in: 50, tokens_out: 10, tokens_total: 60, estimated: false });
  assert.deepEqual(normalizeUsage({ input_tokens: 7, output_tokens: 3 }),
    { tokens_in: 7, tokens_out: 3, tokens_total: 10, estimated: false });
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({}), null);
});

test('real Chromium: Monitor tile + page, auto-refresh, pause, screenshots', { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 120000 }, async () => {
  const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  const shots = path.join(process.cwd(), '..', '..', 'screenshots-1.1.44');
  fs.mkdirSync(shots, { recursive: true });
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(String(e)));
    await p.goto(base + '/admin');
    await p.waitForSelector('#login:not(.hidden)');
    await p.click('#chooseAdmin');
    await p.fill('#lUser', 'admin'); await p.fill('#lPass', 'admin-pass-158');
    await p.click('#fPass button[type=submit]');
    await p.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await p.waitForFunction(() => /thinking now/.test(document.querySelector('#tileMonitor')?.textContent || ''), null, { timeout: 10000 });
    await p.evaluate(() => document.querySelector('[data-tile="monitor"]').click());
    await p.waitForSelector('#v-monitor:not(.hidden)');
    await p.waitForFunction(() => /Alice/.test(document.querySelector('#monTasks')?.textContent || ''), null, { timeout: 10000 });
    const page1 = await p.textContent('#v-monitor');
    for (const s of ['Usage monitor', 'Server & CPU', 'Assistant CPU', 'Tasks now', 'Global brain', 'Gemini main', 'answering now', 'Accounts', 'Usage today', 'Waiting for YES', 'tokens today', 'tokens in today', 'tokens out today', 'Top token users today', 'Browser tasks running / limit'])
      assert.ok(page1.includes(s), 'monitor shows: ' + s);
    assert.ok(!page1.includes(SECRET), 'no secret on the page');
    await p.screenshot({ path: path.join(shots, 'monitor-phone.png'), fullPage: true });
    // auto-refresh: the Updated clock moves by itself within ~4s
    const at1 = await p.textContent('#monAt');
    await p.waitForFunction((old) => document.querySelector('#monAt')?.textContent !== old, at1, { timeout: 8000 });
    // pause stops it, resume restarts it
    await p.click('#monPause');
    assert.match(await p.textContent('#monLive'), /paused/);
    const atPaused = await p.textContent('#monAt');
    await sleep(3600);
    assert.equal(await p.textContent('#monAt'), atPaused, 'paused: no refresh');
    await p.click('#monPause');
    assert.match(await p.textContent('#monLive'), /live/);
    // desktop width too
    await p.setViewportSize({ width: 1280, height: 900 });
    await sleep(400);
    await p.screenshot({ path: path.join(shots, 'monitor-desktop.png'), fullPage: true });
    assert.deepEqual(errors, []);
  } finally { await b.close(); }
});
