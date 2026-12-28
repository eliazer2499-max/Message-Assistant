// 1.1.54: small local brain on the server for simple tasks (FLS "cell brain",
// confirmed; must WORK and NOT SLOW EVERYTHING DOWN). Engine: llama.cpp
// llama-server + Qwen2.5 GGUF, sha256-verified, downloads once, never in the
// package. Here a mock llama-server stands in (real engine+model verified
// separately); router/escalation/memory-isolation/auto-pause are the real code.
import { setupEnv, client, until } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
const HERE = path.dirname(new URL(import.meta.url).pathname);

// mock llama-server: mode switches answer style; captures the prompt
let mockMode = 'ok', lastPrompt = '', mockCalls = 0;
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"status":"ok"}'); }
    mockCalls++;
    try { lastPrompt = JSON.parse(body).messages.map(m => m.content).join('\n'); } catch {}
    const send = (content) => { res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } })); };
    if (mockMode === 'slow') return setTimeout(() => send('too late'), 4000);
    if (mockMode === 'refusal') return send("I can't help with that as an AI language model.");
    if (mockMode === 'empty') return send('');
    if (mockMode === 'escalate') return send('ESCALATE');
    if (/juliet/i.test(lastPrompt)) return send('In Juliet: Settings, Agents, Connect your own agent. Copy the jul_ key, paste it under Connected accounts, Juliet, then say hi there.');
    return send('Local answer, plain and short.');
  });
});
await new Promise(r => mock.listen(0, '127.0.0.1', r));
setupEnv('v170', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550170',
  MSA_LOCALBRAIN_URL: `http://127.0.0.1:${mock.address().port}` });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const LB = await import('../src/localbrain.js');
const router = await import('../src/router.js');
const MONITOR = await import('../src/monitor.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.54');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); mock.close(); });
const approved = (phone, name) => users.approve(users.arrive({ phone, name, text: 'hi' }).user.id);
auth.setPassword('admin-pass-170', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-170' });
const outboxText = (uid) => db.all('SELECT text FROM outbox WHERE user_id=? ORDER BY id', uid).map(r => r.text).join('\n');

test('router table: simple/basic local, hard/tool/current/sensitive cloud', () => {
  const local = ['hi', 'thanks so much!', 'how do I connect Juliet?', 'what does NOTES mean?',
    'how does the guest browser work?', 'translate thank you to Yiddish', 'what is the capital of France?',
    'why is the sky blue?', 'tell me a joke', 'summarize: the cat sat on the mat all day long and slept'];
  for (const t of local) assert.equal(LB.classifyLocal(t).route, 'local', t + ' -> ' + JSON.stringify(LB.classifyLocal(t)));
  const cloud = ['what time is shabbos this week', 'order me a car to Jerusalem', 'remind me at 5 to call mom',
    'search for the price of milk', 'what is the weather today?', 'make me a video about a sunrise',
    'read this in Yiddish: שלום', 'check my calendar tomorrow', 'write python code for a function',
    'should I take this medicine?', 'open the website and click login', 'calculate 123 * 456',
    'how much is a taxi to the airport?', 'x'.repeat(700)];
  for (const t of cloud) assert.equal(LB.classifyLocal(t).route, 'cloud', t.slice(0, 40) + ' -> ' + JSON.stringify(LB.classifyLocal(t)));
  assert.equal(LB.classifyLocal('hi', { hasMedia: true }).route, 'cloud', 'media never local');
  assert.equal(LB.classifyLocal('what is photosynthesis and how does it work in plants in detail please explain the whole process step by step for a school project about leaves and sunlight and water and air and sugar and oxygen and energy storage in the plant cells over time?').route, 'cloud', 'long question not simple mode');
  assert.equal(LB.classifyLocal('what is photosynthesis and how does it work in plants in detail please explain the whole process step by step for a school project about leaves and sunlight and water and air and sugar and oxygen and energy storage in the plant cells over time?', { mode: 'more' }).route, 'local', 'more mode tries longer general');
});

test('knowledge pack searched first; prompt carries own memory only', () => {
  const hits = LB.searchKnowledge('how do I connect Juliet?');
  assert.equal(hits[0].id, 'juliet');
  assert.match(hits[0].text, /jul_/);
  const msgs = LB.buildLocalMessages({ user: { id: 1 }, text: 'how do I connect Juliet?',
    items: [{ role: 'user', text: 'earlier question' }, { role: 'assistant', text: 'earlier answer' }],
    memoryNotes: [{ fact: 'likes tea in the morning' }] });
  const all = msgs.map(m => m.content).join('\n');
  assert.match(all, /jul_/, 'knowledge in prompt');
  assert.match(all, /likes tea/, 'own memory in prompt');
  assert.match(all, /ESCALATE/, 'escalate instruction');
  assert.doesNotMatch(all, /other person secret/, 'no other user data');
  // 1.1.54 correction: user sign-in known, admin address never
  assert.equal(LB.classifyLocal('where do I sign in?').route, 'local', 'sign-in question is basic local');
  const signin = LB.buildLocalMessages({ user: { id: 1 }, text: 'where do I sign in?' }).map(m => m.content).join('\n');
  assert.match(signin, /\/me/, 'user page in local prompt');
  assert.doesNotMatch(signin, /\/admin\b/, 'no admin address in local prompt');
  const pack = LB.userKnowledgeText('https://example.test');
  assert.ok(pack.includes('https://example.test/me') && pack.includes('Connect your own agent'));
  assert.ok(!pack.includes('/admin'), 'knowledge pack has no admin address');
});

test('basic help question answered LOCAL end-to-end, named in timing/audit', async () => {
  const u = approved('+17185550701', 'LocalHelp');
  db.run('INSERT INTO memory(user_id, fact, ts) VALUES(?,?,?)', u.id, 'prefers short answers', Date.now());
  const other = approved('+17185550702', 'Other');
  db.run('INSERT INTO memory(user_id, fact, ts) VALUES(?,?,?)', other.id, 'other person secret fact', Date.now());
  const before = db.get("SELECT COUNT(*) AS n FROM audit WHERE action='brain.local_answered'").n;
  await router.handleIncoming({ phone: u.phone, text: 'how do I connect Juliet?', extId: 'v170-juliet-1' });
  const t = await until(() => { const x = outboxText(u.id); return /jul_/.test(x) ? x : null; }, 20000, 'local Juliet answer');
  assert.match(t, /Connect your own agent/);
  assert.ok(db.get("SELECT COUNT(*) AS n FROM audit WHERE action='brain.local_answered'").n > before, 'local answered audited');
  assert.match(lastPrompt, /prefers short answers/, 'own memory reached local prompt');
  assert.doesNotMatch(lastPrompt, /other person secret/, 'memory isolation: other user fact absent');
  const job = db.get('SELECT timing FROM jobs WHERE user_id=? ORDER BY id DESC LIMIT 1', u.id);
  const tm = JSON.parse(job.timing);
  assert.equal(tm.local, true, 'timing marks local');
  assert.equal(tm.calls[0].local, true);
  assert.match(tm.calls[0].key, /Local brain \(Qwen2\.5-1\.5B, free\)/);
});

test('current-facts question never local: shabbos goes to big chain', async () => {
  const u = approved('+17185550703', 'ShabbosLocal');
  const callsBefore = mockCalls;
  await router.handleIncoming({ phone: u.phone, text: 'what time is shabbos this week', extId: 'v170-shabbos-1' });
  const t = await until(() => { const x = outboxText(u.id); return /candle lighting/i.test(x) ? x : null; }, 30000, 'cloud shabbos answer');
  assert.match(t, /4:12 PM/);
  assert.equal(mockCalls, callsBefore, 'local engine not even called for current facts');
});

test('timeout / refusal / empty / ESCALATE all escalate, one answer', async () => {
  const u = approved('+17185550704', 'Escalate');
  await assert.rejects(() => { mockMode = 'slow'; return LB.answerLocal({ user: u, text: 'hi', timeoutMs: 300 }); },
    (e) => e.localWhy === 'timeout');
  mockMode = 'refusal';
  await router.handleIncoming({ phone: u.phone, text: 'what is the capital of France?', extId: 'v170-esc-1' });
  const t = await until(() => { const x = outboxText(u.id); return /echo/i.test(x) ? x : null; }, 20000, 'cloud answer after local refusal');
  assert.doesNotMatch(t, /as an AI language model/, 'local refusal never reaches the person');
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='brain.local_escalated'"), 'escalation audited');
  mockMode = 'empty';
  await assert.rejects(() => LB.answerLocal({ user: u, text: 'hi' }), (e) => e.localWhy === 'empty');
  mockMode = 'escalate';
  await assert.rejects(() => LB.answerLocal({ user: u, text: 'hi' }), (e) => e.localWhy === 'escalate');
  mockMode = 'ok';
});

test('performance guard: thread cap, concurrency, auto-pause on failures', () => {
  db.setSetting('local_brain_threads', '0');
  const auto = LB.localThreads();
  assert.ok(auto >= 1 && auto <= 4, 'auto threads capped: ' + auto);
  db.setSetting('local_brain_threads', '2');
  assert.equal(LB.localThreads(), 2);
  db.setSetting('local_brain_threads', '0');
  assert.equal(LB.localConcurrency(), 1, 'concurrency 1 default');
  db.setSetting('local_brain_paused_until', '0');
  for (let i = 0; i < 8; i++) LB.recordOutcome(false, 1000);
  assert.equal(LB.localPaused(), true, 'auto-paused after repeated failures');
  assert.match(LB.localStatus().words, /paused itself/);
  assert.equal(LB.localReady(), false, 'paused routing off, cloud answers');
  db.setSetting('local_brain_paused_until', '0'); db.setSetting('local_brain_pause_reason', '');
  for (let i = 0; i < 10; i++) LB.recordOutcome(true, 500);
});

test('admin endpoints: status/test/download, settings validation, monitor counts', async () => {
  const s = await adm.get('/api/localbrain');
  assert.equal(s.data.local_brain.enabled, true);
  assert.equal(s.data.local_brain.routing, 'simple');
  assert.equal(s.data.local_brain.model, 'qwen15');
  const t = await adm.post('/api/localbrain/test', {});
  assert.equal(t.data.test.ok, true, JSON.stringify(t.data.test));
  assert.match(t.data.test.words, /Local brain works/);
  const d = await adm.post('/api/localbrain/download', {});
  assert.ok(['ready', 'running'].includes(d.data.local_brain.state), d.data.local_brain.state);
  for (const bad of [{ local_brain_routing: 'everything' }, { local_brain_model: 'huge' },
      { local_brain_concurrency: '5' }, { local_brain_timeout_seconds: '999' }, { local_brain_threads: '99' }]) {
    const r = await adm.post('/api/settings', bad);
    assert.equal(r.status, 400, JSON.stringify(bad) + ' refused');
  }
  const ok = await adm.post('/api/settings', { local_brain_routing: 'fallback' });
  assert.equal(ok.status, 200);
  assert.equal(LB.localRouting(), 'fallback');
  await adm.post('/api/settings', { local_brain_routing: 'simple' });
  const m = MONITOR.monitor({});
  assert.ok(m.brain.local.answers_today >= 1, 'monitor counts local answers: ' + m.brain.local.answers_today);
  assert.ok(m.brain.local.escalations_today >= 1, 'monitor counts escalations');
  assert.ok(m.brain.local.avg_ms_today !== null, 'monitor average local time');
  assert.match(m.brain.local.words, /Local brain/);
});

test('routing off / disabled: simple question uses cloud, local untouched', async () => {
  const u = approved('+17185550705', 'OffRoute');
  db.setSetting('local_brain_routing', 'off');
  const callsBefore = mockCalls;
  await router.handleIncoming({ phone: u.phone, text: 'how do I connect Juliet?', extId: 'v170-off-1' });
  await until(() => /echo/i.test(outboxText(u.id)) ? true : null, 20000, 'cloud echo when routing off');
  assert.equal(mockCalls, callsBefore, 'local not called when routing off');
  db.setSetting('local_brain_routing', 'simple');
});

test('UI in real Chromium: admin Local brain section, no Help/login cards (screenshots)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const actx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const apage = await actx.newPage();
    await apage.goto(base + '/admin');
    await apage.waitForSelector('#login:not(.hidden)', { timeout: 15000 });
    await apage.click('#chooseAdmin');
    await apage.fill('#lUser', 'admin'); await apage.fill('#lPass', 'admin-pass-170');
    await apage.click('#fPass button[type=submit]');
    await apage.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await apage.click('#nav button[data-v="settings"]');
    await apage.waitForSelector('#v-settings:not(.hidden)', { timeout: 15000 });
    await apage.locator('[data-setpage="brainCard"]').click();
    await apage.waitForSelector('#brainCard:not(.hidden)', { timeout: 15000 });
    await apage.waitForFunction(() => document.querySelector('#localBrainStatus').textContent.includes('Local brain'), null, { timeout: 15000 });
    const brainText = await apage.locator('#brainCard').innerText();
    assert.match(brainText, /Local brain — small brain on this server/i);
    assert.match(brainText, /Download local brain/);
    assert.match(brainText, /Simple tasks local/);
    await apage.evaluate(() => document.querySelector('#localBrainStatus').scrollIntoView({ block: 'center' }));
    await apage.waitForTimeout(400);
    await apage.screenshot({ path: path.join(SHOTS, 'admin-local-brain-phone.png') });
    assert.match(brainText, /not fine-tuned/i);
    // 1.1.54 correction: Help page + login-address cards removed; admin Home clean
    assert.equal(await apage.locator('#nav button[data-v="help"]').count(), 0, 'no Help nav');
    assert.equal(await apage.locator('[data-tile="help"], #homeUrls, #setUrls, #v-help, .help-slot, [data-copy-url]').count(), 0, 'no Help/login-address UI');
    await apage.click('#nav button[data-v="home"]');
    await apage.waitForSelector('#v-home:not(.hidden)', { timeout: 15000 });
    await apage.waitForTimeout(600);
    const homeText = await apage.locator('#v-home').innerText();
    assert.doesNotMatch(homeText, /Login addresses|Help \/ Integrations/);
    await apage.screenshot({ path: path.join(SHOTS, 'admin-home-clean-phone.png') });
  } finally { await browser.close(); }
});
