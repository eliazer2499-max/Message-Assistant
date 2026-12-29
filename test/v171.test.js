// 1.1.55: Mini + Feather local brains + RAM guard (FLS "Maybe can we add
// both", after "Any lightwait"). Feather SmolLM2-360M measured ~419 MB RAM
// and mangling multi-step help; Mini Qwen2.5-0.5B ~600 MB. RAM guard refuses
// a model that does not fit (model + 700 MB reserve) so it cannot swap/slow
// the server (his VM last seen ~1.6 GB; Tiny alone ~1.43 GB).
import { setupEnv, client } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
const HERE = path.dirname(new URL(import.meta.url).pathname);
let mockMode = 'ok';
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"status":"ok"}'); }
    const send = (content) => { res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 } })); };
    if (mockMode === 'mangle') return send('Connect Juliet: open the chat, click Connect, paste the key, say hi.');   // Feather-style mangling: no jul_, no Connected accounts
    return send('Local answer, plain and short.');
  });
});
await new Promise(r => mock.listen(0, '127.0.0.1', r));
setupEnv('v171', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550171',
  MSA_LOCALBRAIN_URL: `http://127.0.0.1:${mock.address().port}` });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const db = await import('../src/db.js');
const LB = await import('../src/localbrain.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.55');
const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); mock.close(); });
auth.setPassword('admin-pass-171', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-171' });

test('model registry: Feather/Mini/Tiny/Better pinned sizes+hashes, RAM plain', () => {
  assert.deepEqual(Object.keys(LB.MODELS), ['feather', 'mini', 'qwen15', 'qwen3']);
  assert.equal(LB.MODELS.feather.size, 270590880);
  assert.equal(LB.MODELS.feather.sha256, '2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2');
  assert.equal(LB.MODELS.mini.size, 491400032);
  assert.equal(LB.MODELS.mini.sha256, '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db');
  for (const m of Object.values(LB.MODELS)) {
    assert.match(m.url, /^https:\/\/huggingface\.co\/.+\/resolve\/[0-9a-f]{40}\//, m.id + ' pinned revision');
    assert.ok(m.ram_mb > 0 && /MB|GB/.test(m.ram), m.id + ' RAM plain');
  }
  assert.equal(LB.MODELS.feather.context_cap, 2048);
  assert.equal(LB.MODELS.mini.context_cap, 2048);
});

test('RAM guard table: 1.6 GB VM fits Feather/Mini, refuses Tiny/Better; recommendation by RAM', () => {
  const vm16 = { total_mb: 1638, available_mb: 900, swap_used_mb: 0 };
  assert.equal(LB.ramGuard(LB.MODELS.feather, vm16).fits_total, true, 'Feather 450+700 fits 1.6 GB');
  assert.equal(LB.ramGuard(LB.MODELS.mini, vm16).fits_total, true, 'Mini 650+700 fits 1.6 GB');
  const tiny = LB.ramGuard(LB.MODELS.qwen15, vm16);
  assert.equal(tiny.fits_total, false, 'Tiny 1500+700 refused on 1.6 GB');
  assert.match(tiny.words, /does NOT fit/);
  assert.match(tiny.words, /1638 MB/);
  assert.match(tiny.words, /Feather/);
  assert.equal(LB.ramGuard(LB.MODELS.qwen3, vm16).fits_total, false);
  assert.equal(LB.recommendedModel(vm16).id, 'feather');
  assert.equal(LB.recommendedModel({ total_mb: 3072, available_mb: 2000, swap_used_mb: 0 }).id, 'mini');
  assert.equal(LB.recommendedModel({ total_mb: 8192, available_mb: 6000, swap_used_mb: 0 }).id, 'qwen15');
  assert.equal(LB.ramGuard(LB.MODELS.qwen15, { total_mb: 4096, available_mb: 3000, swap_used_mb: 0 }).fits_total, true);
  // run-now headroom
  assert.equal(LB.ramGuard(LB.MODELS.feather, { total_mb: 1638, available_mb: 300, swap_used_mb: 0 }).fits_now, false);
  assert.equal(LB.ramGuard(LB.MODELS.feather, vm16).fits_now, true);
});

test('Feather routing narrower than Mini', () => {
  const f = (t) => LB.classifyLocal(t, { tier: 'feather' }).route;
  const m = (t) => LB.classifyLocal(t, { tier: 'mini' }).route;
  assert.equal(f('hi'), 'local');
  assert.equal(f('how do I connect Juliet?'), 'local');
  assert.equal(f('tell me a story about a cat'), 'cloud', 'Feather no story');
  assert.equal(m('tell me a story about a cat'), 'local');
  assert.equal(f('summarize this long letter for me please ' + 'word '.repeat(30)), 'cloud');
  assert.equal(f('what is the capital of France and why is it the capital and when did it become the capital city?'), 'cloud', 'Feather short questions only');
  assert.equal(f('what time is shabbos this week'), 'cloud', 'current facts never local');
});

test('switching models + status + remove selected; auto by RAM', async () => {
  for (const id of ['feather', 'mini', 'qwen15', 'qwen3', '']) {
    const r = await adm.post('/api/settings', { local_brain_model: id });
    assert.equal(r.status, 200, 'model ' + (id || 'auto') + ' accepted');
    if (id) assert.equal(LB.localModel().id, id, 'only one selected/running at a time: ' + id);
  }
  const s = await adm.get('/api/localbrain');
  const lb = s.data.local_brain;
  assert.equal(lb.models.length, 4);
  assert.ok(lb.ram.total_mb > 0 && lb.ram_guard && lb.recommended_model, 'RAM guard in status');
  assert.ok(lb.models.every(x => 'fits' in x && 'downloaded' in x && x.ram_mb > 0));
  await adm.post('/api/settings', { local_brain_model: 'feather' });
  const rm = await adm.post('/api/localbrain/remove', { model: 'feather' });
  assert.equal(rm.status, 200);
  const bad = await adm.post('/api/settings', { local_brain_model: 'huge' });
  assert.equal(bad.status, 400);
});

test('Feather-mangled help answer replaced by exact knowledge steps', async () => {
  db.setSetting('local_brain_model', 'feather');
  mockMode = 'mangle';
  const out = await LB.answerLocal({ user: { id: 7 }, text: 'how do I connect Juliet?', kind: 'help' });
  assert.match(out.text, /jul_/, 'exact key step kept');
  assert.match(out.text, /Connected accounts/, 'exact place kept');
  assert.equal(out.model, 'SmolLM2-360M', 'identity names the model');
  mockMode = 'ok';
  db.setSetting('local_brain_model', '');
});

test('UI in real Chromium: four models + RAM guard (screenshot)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(base + '/admin');
    await page.waitForSelector('#login:not(.hidden)', { timeout: 15000 });
    await page.click('#chooseAdmin');
    await page.fill('#lUser', 'admin'); await page.fill('#lPass', 'admin-pass-171');
    await page.click('#fPass button[type=submit]');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await page.click('#nav button[data-v="settings"]');
    await page.waitForSelector('#v-settings:not(.hidden)', { timeout: 15000 });
    await page.locator('[data-setpage="brainCard"]').click();
    await page.waitForSelector('#brainCard:not(.hidden)', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('#localBrainStatus').textContent.includes('RAM guard'), null, { timeout: 15000 });
    const text = await page.locator('#brainCard').innerText();
    assert.match(text, /Feather — SmolLM2 360M/);
    assert.match(text, /Mini — Qwen2\.5 0\.5B/);
    assert.match(text, /RAM guard/);
    assert.match(text, /recommended for this server/i);
    await page.evaluate(() => document.querySelector('#localBrainStatus').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, 'admin-local-brain-feather-mini-phone.png') });
  } finally { await browser.close(); }
});
