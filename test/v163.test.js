// 1.1.47 (FLS: "I need it free") — FREE real-motion scenes + duplicate YES VIDEO fix.
// Fake free providers with documented shapes: Agnes POST /v1/videos + /agnesapi poll,
// BigModel CogVideoX-Flash videos/generations + async-result, HF Gradio Space queue
// (upload + call + SSE complete), Flow browser fixture. No real keys, $0 spent.
import { setupEnv, client, until, sleep } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

const tmpClip = path.join(HERE, '.v163-clip.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24:d=3',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmpClip]);
const CLIP = fs.readFileSync(tmpClip); fs.rmSync(tmpClip, { force: true });
const tmpPng = path.join(HERE, '.v163-scene.png');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'gradients=s=720x1280:c0=0x1e3a5f:c1=0x2e7d6b:c2=0xf2c14e:nb_colors=3', '-frames:v', '1', tmpPng]);
const PNG = fs.readFileSync(tmpPng); fs.rmSync(tmpPng, { force: true });

const hits = { agnes: 0, bigmodel: 0, hfUpload: 0, hfCall: 0, fal: 0 };
let agnesQuotaOut = false, flowLogin = false;
const bodies = [];
const fake = http.createServer((req, res) => {
  const u = req.url || '';
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const readBody = (fn) => { let b = ''; req.on('data', c => b += c); req.on('end', () => fn(b ? JSON.parse(b) : {})); };
  if (u === '/clip.mp4') { res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(CLIP); }
  if (u.startsWith('/prompt/')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
  // Agnes
  if (u.startsWith('/agnesapi')) {
    if (req.headers.authorization !== 'Bearer good-agnes-key') return json(401, { error: 'unauthorized' });
    if (u.includes('key-test')) return json(404, { error: 'not found' });
    return json(200, { status: 'completed', url: fakeBase + '/clip.mp4' });
  }
  if (req.method === 'POST' && u === '/v1/videos') return readBody((b) => {
    bodies.push({ route: u, body: b }); hits.agnes++;
    if (agnesQuotaOut) return json(429, { error: { message: 'free quota exceeded / queue full' } });
    json(200, { video_id: 'agnes-job-1', status: 'queued' });
  });
  // BigModel
  if (u.startsWith('/api/paas/v4/async-result/')) {
    if (req.headers.authorization !== 'Bearer good-bigmodel-key') return json(401, { error: 'unauthorized' });
    if (u.includes('key-test')) return json(404, { error: 'not found' });
    return json(200, { task_status: 'SUCCESS', video_result: [{ url: fakeBase + '/clip.mp4' }] });
  }
  if (req.method === 'POST' && u === '/api/paas/v4/videos/generations') return readBody((b) => {
    bodies.push({ route: u, body: b }); hits.bigmodel++;
    json(200, { id: 'bm-job-1', task_status: 'PROCESSING' });
  });
  // Hugging Face token test + Wan Space (Gradio)
  if (u === '/api/whoami-v2') return req.headers.authorization === 'Bearer good-hf-token'
    ? json(200, { name: 'fls-test' }) : json(401, { error: 'unauthorized' });
  if (u === '/hfwan/gradio_api/queue/status') return json(200, { queue_size: 0 });
  if (req.method === 'POST' && u === '/hfwan/gradio_api/upload') { hits.hfUpload++; req.resume(); req.on('end', () => json(200, ['/tmp/scene.png'])); return; }
  if (req.method === 'POST' && u === '/hfwan/gradio_api/call/generate_video') return readBody((b) => {
    bodies.push({ route: u, body: b }); hits.hfCall++;
    json(200, { event_id: 'hf-event-1' });
  });
  if (u === '/hfwan/gradio_api/call/generate_video/hf-event-1') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    return res.end('event: complete\ndata: [{"path":"/tmp/clip.mp4","url":"' + fakeBase + '/clip.mp4"},42]\n\n');
  }
  // fal (paid — must stay untouched while free-only is on)
  if (req.method === 'POST' && u.startsWith('/fal-ai/')) return readBody(() => {
    hits.fal++;
    json(200, { request_id: 'f1', status_url: fakeBase + '/fal-status', response_url: fakeBase + '/fal-response' });
  });
  if (u === '/fal-status') return json(200, { status: 'COMPLETED' });
  if (u === '/fal-response') return json(200, { video: { url: fakeBase + '/clip.mp4' } });
  // Flow browser fixture
  if (u === '/flow') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(flowLogin
      ? '<html><body><h1>Sign in</h1><p>Log in to continue</p></body></html>'
      : `<html><body><h1>Flow</h1><p>50 credits</p><textarea placeholder="Describe your video"></textarea>
         <button onclick="const v=document.createElement('video');v.src='/clip.mp4';document.body.appendChild(v)">Generate</button></body></html>`);
  }
  res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
});
await new Promise(r => fake.listen(0, '127.0.0.1', r));
const fakeBase = `http://127.0.0.1:${fake.address().port}`;
setupEnv('v163', { MSA_MOCK_MODULE: path.join(HERE, 'mock-creative.js'), MSA_ADMIN_PHONE: '+16465550163',
  MSA_POLLINATIONS_BASE: fakeBase, MSA_AGNES_BASE: fakeBase, MSA_BIGMODEL_BASE: fakeBase + '/api/paas/v4',
  MSA_HF_BASE: fakeBase, MSA_HF_WAN_BASE: fakeBase + '/hfwan', MSA_FLOW_URL: fakeBase + '/flow',
  MSA_FAL_BASE: fakeBase, MSA_REAL_VIDEO_POLL_MS: '10', MSA_FREE_VIDEO_TIMEOUT_MS: '60000', MSA_ALLOW_LOCAL: '1' });

import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const db = await import('../src/db.js');
const users = await import('../src/users.js');
const REAL = await import('../src/realvideo.js');
const FREE = await import('../src/freevideo.js');
const { TOOLS } = await import('../src/tools/index.js');
const runTool = (name, args, ctx) => TOOLS.find(x => x.name === name).run(args, ctx);
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.47');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); fake.close(); });
auth.setPassword('admin-pass-163', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-163' });
const t = Date.now();
const uid = Number(db.run("INSERT INTO users(phone,name,status,created,last_seen,account) VALUES(?,?,'approved',?,?,1)",
  '+16465551063', 'Maker', t - 86400000, t).lastInsertRowid);
const SCENES = 'Welcome | golden sunrise over hills, camera pushing in, clouds drifting | Welcome to our story.\n' +
  'The market | colorful spice market, people walking past stalls | Every morning begins here.';
db.setSetting('gen_provider_order', 'pollinations');

test('free-only is DEFAULT ON: paid key saved but never offered/spent; Agnes free clip -> MP4, no YES/$ question', async () => {
  assert.equal(FREE.freeOnly(), true, 'free-only defaults on');
  db.setSecret('gen_fal_key', 'good-fal-key');   // paid route ready — must be locked out
  assert.ok(!REAL.readyProviders(uid).includes('fal'), 'paid fal not in ready list under free-only');
  const save = await adm.post('/api/generate/keys', { agnes_key: 'good-agnes-key' });
  assert.equal(save.status, 200, JSON.stringify(save.data));
  assert.match(JSON.stringify(save.data.results), /Agnes key works/);
  assert.ok(!JSON.stringify(save.data).includes('good-agnes-key'), 'key never echoed');
  db.setSetting('gen_free_video_order', 'agnes,hfwan');
  const est = REAL.estimatePlan(uid, 2, 5);
  assert.equal(est.total, 0); assert.equal(est.free, true); assert.equal(est.provider, 'agnes');
  const ctx = { userId: uid, files: [], channel: 'text' };
  const out = await runTool('video_make', { title: 'Sunrise', scenes: SCENES, seconds: 10, aspect: '9:16' }, ctx);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.provider, 'agnes'); assert.equal(out.real_scenes, true); assert.equal(out.approx_cost, 0);
  assert.match(out.note, /FREE real motion scenes/); assert.match(out.note, /\$0 charged/);
  assert.equal(ctx.files.length, 1, 'MP4 attached as file');
  assert.equal(hits.agnes, 2, 'one free clip per scene');
  assert.equal(hits.fal, 0, 'paid route never touched');
  const yes = db.get("SELECT COUNT(*) n FROM outbox WHERE user_id=? AND text LIKE '%YES VIDEO%'", uid);
  assert.equal(yes.n, 0, 'no cost-confirmation message in free-only');
  const ab = bodies.find(b => b.route === '/v1/videos');
  assert.equal(ab.body.model, 'agnes-video-2.5-flash'); assert.equal(ab.body.mode, 'text'); assert.equal(ab.body.size, '720P');
});

test('free quota exhausted: plain message + canvas offer, NO paid offer, nothing made; canvas labelled', async () => {
  agnesQuotaOut = true;
  db.setSetting('gen_free_video_order', 'agnes');
  try {
    const ctx = { userId: uid, files: [], channel: 'text' };
    const out = await runTool('video_make', { title: 'Sunrise', scenes: SCENES, seconds: 10, aspect: '9:16' }, ctx);
    assert.equal(out.free_unavailable, true, JSON.stringify(out));
    assert.match(out.note, /free quota|used up/i);
    assert.match(out.note, /Nothing was charged/);
    assert.match(out.note, /canvas/i); assert.match(out.note, /not real motion/);
    assert.doesNotMatch(out.note, /\$0\.10|fal\.ai.*per clip|YES VIDEO/, 'no paid offer in free-only');
    assert.equal(ctx.files.length, 0);
    assert.equal(hits.fal, 0, 'still no paid spend');
    const c = await runTool('video_make', { title: 'Sunrise', scenes: SCENES, seconds: 9, aspect: '9:16', style: 'canvas' },
      { userId: uid, files: [], channel: 'text' });
    assert.equal(c.ok, true); assert.equal(c.provider, 'canvas'); assert.equal(c.real_scenes, false);
  } finally { agnesQuotaOut = false; }
});

test('HF Wan ZeroGPU Space route: upload scene picture -> Gradio queue -> MP4; HF token tested/sealed', async () => {
  const bad = await adm.post('/api/generate/keys', { hf_token: 'dead-token' });
  assert.notEqual(bad.status, 200); assert.match(JSON.stringify(bad.data), /did not accept/);
  const ok = await adm.post('/api/generate/keys', { hf_token: 'good-hf-token' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.match(JSON.stringify(ok.data.results), /Hugging Face token works/);
  assert.ok(!JSON.stringify(ok.data).includes('good-hf-token'));
  db.setSetting('gen_free_video_order', 'hfwan');
  const out = await runTool('video_make', { title: 'Sunrise', scenes: SCENES.split('\n')[0], seconds: 5, aspect: '9:16' },
    { userId: uid, files: [], channel: 'text' });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.provider, 'hfwan'); assert.equal(out.approx_cost, 0);
  assert.ok(hits.hfUpload >= 1 && hits.hfCall >= 1, 'scene picture uploaded, Space called');
  const hb = bodies.find(b => b.route.includes('gradio_api/call'));
  assert.equal(hb.body.data[1].includes('sunrise'), true, 'motion prompt sent');
});

test('BigModel CogVideoX-Flash route + dead free key refused/not saved + free-test endpoint ($0)', async () => {
  const bad = await adm.post('/api/generate/keys', { bigmodel_key: 'dead-key' });
  assert.notEqual(bad.status, 200);
  let st = await adm.get('/api/generate');
  assert.equal(st.data.generate.keys.bigmodel, false, 'dead key not saved');
  const ok = await adm.post('/api/generate/keys', { bigmodel_key: 'good-bigmodel-key' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.match(JSON.stringify(ok.data.results), /BigModel key works/);
  db.setSetting('gen_free_video_order', 'bigmodel');
  const clip = await FREE.generateFreeClip({ userId: uid, prompt: 'waves rolling in, camera panning', aspect: '16:9', seconds: 5,
    image: { data: PNG.toString('base64'), mime: 'image/png' } });
  assert.equal(clip.provider, 'bigmodel'); assert.equal(clip.approx_cost, 0);
  assert.ok(REAL.looksLikeVideo(clip.buf));
  const bb = bodies.find(b => b.route.includes('videos/generations'));
  assert.equal(bb.body.model, 'cogvideox-flash'); assert.ok(bb.body.image_url[0].startsWith('data:image/'));
  const ft = await adm.post('/api/generate/free-test', {});
  assert.equal(ft.status, 200, JSON.stringify(ft.data));
  assert.match(ft.data.test.words, /Free real-scene routes/);
  assert.match(ft.data.test.words, /bigmodel/);
  st = await adm.get('/api/generate');
  assert.equal(st.data.generate.free_only, true);
  assert.ok(st.data.generate.free_providers.some(p => p.id === 'agnes' && p.ready));
  const mon = await adm.get('/api/monitor');
  assert.equal(mon.data.generation.free_only, true);
  assert.ok(mon.data.generation.free_providers.length >= 8);
});

test('duplicate YES VIDEO fix: paid mode sends exactly ONE confirmation; ctx flag suppresses brain line', async () => {
  db.setSetting('gen_video_free_only', '0');
  db.setSetting('gen_free_video_order', 'agnes');   // agnes key ready would answer free first...
  db.setSecret('gen_agnes_key', '');                // ...so remove it: paid fal is the route here
  db.setSetting('gen_real_video_order', 'fal');
  const u2 = Number(db.run("INSERT INTO users(phone,name,status,created,last_seen,account) VALUES(?,?,'approved',?,?,1)",
    '+16465551064', 'Payer', t - 86400000, t).lastInsertRowid);
  const ctx = { userId: u2, files: [], channel: 'text' };
  const out = await runTool('video_make', { title: 'Sunrise', scenes: SCENES, seconds: 10, aspect: '9:16' }, ctx);
  assert.equal(out.confirmation_asked, true, JSON.stringify(out));
  assert.equal(ctx.confirmationSent, true, 'agent suppresses its own final line (no duplicate)');
  assert.match(out.note, /Say NOTHING more/);
  const rows = db.all("SELECT text FROM outbox WHERE user_id=? AND text LIKE '%YES VIDEO%'", u2);
  assert.equal(rows.length, 1, 'exactly one YES VIDEO message');
  assert.equal(hits.fal, 0, 'nothing spent before YES');
  db.setSetting('gen_video_free_only', '1');
  const save = await adm.post('/api/generate/keys', { agnes_key: 'good-agnes-key' });
  assert.equal(save.status, 200);
});

test('settings: free-only + free order round-trip, bad order refused', async () => {
  const ok = await adm.post('/api/settings', { settings: { gen_video_free_only: '1',
    gen_free_video_order: 'agnes,hfwan,local', gen_free_browser_flow: '0' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const got = await adm.get('/api/settings');
  assert.equal(got.data.settings.gen_video_free_only, '1');
  assert.equal(got.data.settings.gen_free_video_order, 'agnes,hfwan,local');
  const bad = await adm.post('/api/settings', { settings: { gen_free_video_order: 'agnes,unknown' } });
  assert.equal(bad.status, 400);
  db.setSetting('gen_free_video_order', 'agnes,bigmodel,hfspace,hfwan,flow,kling,pixverse,local');
});

test('Flow browser free-credit route (fixture): prompt -> Generate -> MP4; login-needed plain', { skip: !canRun && 'no Chromium rig' }, async () => {
  db.setSetting('gen_free_browser_flow', '1');
  const clip = await FREE.generateFreeClip({ userId: uid, prompt: 'sunrise over hills, clouds drifting', aspect: '9:16', seconds: 5, only: 'flow' });
  assert.equal(clip.provider, 'flow'); assert.equal(clip.approx_cost, 0);
  assert.ok(REAL.looksLikeVideo(clip.buf));
  flowLogin = true;
  try {
    await assert.rejects(
      FREE.generateFreeClip({ userId: uid, prompt: 'waves', aspect: '16:9', seconds: 5, only: 'flow' }),
      /needs login|nothing was charged/);
  } finally { flowLogin = false; db.setSetting('gen_free_browser_flow', '0'); }
});

test('admin UI: Free real scenes section + free-only + monitor free providers (real Chromium)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    await page.goto(base + '/admin');
    await page.waitForSelector('#login:not(.hidden)');
    await page.click('#chooseAdmin');
    await page.fill('#lUser', 'admin'); await page.fill('#lPass', 'admin-pass-163');
    await page.click('#fPass button[type=submit]');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await page.click('#nav button[data-v="settings"]'); await page.waitForSelector('#v-settings:not(.hidden)');
    await page.waitForTimeout(600);
    await page.locator('[data-setpage="genCard"]').click();
    await page.waitForTimeout(800);
    const text = await page.locator('#genCard').innerText();
    assert.match(text, /Free real scenes/i);
    assert.match(text, /Free-only/i);
    assert.match(text, /Agnes/); assert.match(text, /Hugging Face/); assert.match(text, /BigModel/);
    assert.match(text, /\$0/);
    await page.screenshot({ path: path.join(SHOTS, 'settings-free-scenes-phone.png'), fullPage: true });
    await page.evaluate(() => { document.querySelector('[data-tile="monitor"]')?.click(); });
    await page.waitForTimeout(1500);
    const mon = await page.locator('#monGen').innerText();
    assert.match(mon, /Free-only video/);
    assert.match(mon, /Free real scene providers/);
    await page.screenshot({ path: path.join(SHOTS, 'monitor-free-scenes-phone.png'), fullPage: true });
  } finally { await browser.close(); }
});
