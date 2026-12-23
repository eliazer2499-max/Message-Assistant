// 1.1.46 (FLS 2026-12-23: "the videos I want pls real seans") — REAL motion scenes.
// Fake providers with the real shapes: fal queue (submit/status/response), Replicate
// predictions, Gemini Omni Interactions + Veo predictLongRunning. No real keys, no spend:
// key tests are auth-only, cost is estimated + confirmed by YES VIDEO before any clip call,
// canvas is only the plainly-labelled fallback.
import { setupEnv, client, until, sleep } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---- fake media: a real 3s motion clip + a scene picture + a voice mp3 ----
const tmpClip = path.join(HERE, '.v161-clip.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24:d=3',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmpClip]);
const CLIP = fs.readFileSync(tmpClip); fs.rmSync(tmpClip, { force: true });
const tmpPng = path.join(HERE, '.v161-scene.png');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'gradients=s=720x1280:c0=0x1e3a5f:c1=0x2e7d6b:c2=0xf2c14e:nb_colors=3', '-frames:v', '1', tmpPng]);
const PNG = fs.readFileSync(tmpPng); fs.rmSync(tmpPng, { force: true });
const tmpMp3 = path.join(HERE, '.v161-voice.mp3');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=6', '-q:a', '5', tmpMp3]);
const MP3 = fs.readFileSync(tmpMp3); fs.rmSync(tmpMp3, { force: true });

const hits = { falSubmit: 0, falI2v: 0, falKeyTest: 0, repSubmit: 0, repI2v: 0, omni: 0, veo: 0, elevenTts: 0 };
let falDown = false;
const bodies = [];
const fake = http.createServer((req, res) => {
  const u = req.url || '';
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const readBody = (fn) => { let b = ''; req.on('data', c => b += c); req.on('end', () => fn(b ? JSON.parse(b) : {})); };
  if (u === '/clip.mp4') { res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(CLIP); }
  if (u.startsWith('/prompt/')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
  if (u === '/v1/user') return json(200, { subscription: { tier: 'creator' } });
  if (u.startsWith('/v1/text-to-speech/')) { hits.elevenTts++; res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); return res.end(MP3); }
  // fal.ai queue shape
  if (u === '/fal-ai/wan/requests/key-test-0000/status') {
    hits.falKeyTest++;
    return req.headers.authorization === 'Key good-fal-key' ? json(404, { detail: 'not found' }) : json(401, { detail: 'unauthorized' });
  }
  if (req.method === 'POST' && u.startsWith('/fal-ai/wan/')) return readBody((b) => {
    bodies.push({ route: u, body: b });
    if (falDown) return json(500, { detail: 'fake fal down' });
    hits.falSubmit++; if (u.includes('image-to-video')) hits.falI2v++;
    json(200, { request_id: 'fal-' + hits.falSubmit, status: 'IN_QUEUE',
      status_url: fakeBase + '/fal-status', response_url: fakeBase + '/fal-response' });
  });
  if (u === '/fal-status') return json(200, { status: 'COMPLETED' });
  if (u === '/fal-response') return json(200, { video: { url: fakeBase + '/clip.mp4' }, seed: 7 });
  // Replicate predictions shape
  if (u === '/v1/account') return req.headers.authorization === 'Bearer good-rep-key'
    ? json(200, { username: 'fls-test' }) : json(401, { detail: 'unauthorized' });
  if (req.method === 'POST' && u.startsWith('/v1/models/')) return readBody((b) => {
    bodies.push({ route: u, body: b });
    hits.repSubmit++; if (u.includes('i2v')) hits.repI2v++;
    json(201, { id: 'pred1', status: 'processing', urls: { get: fakeBase + '/v1/predictions/pred1' } });
  });
  if (u === '/v1/predictions/pred1') return json(200, { id: 'pred1', status: 'succeeded', output: fakeBase + '/clip.mp4' });
  // Gemini Omni Interactions shape
  if (req.method === 'POST' && u === '/v1beta/interactions') return readBody((b) => {
    bodies.push({ route: u, body: b }); hits.omni++;
    json(200, { id: 'int1', status: 'processing' });
  });
  if (u === '/v1beta/interactions/int1') return json(200, { id: 'int1', status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: CLIP.toString('base64') }] }] });
  // Veo predictLongRunning shape
  if (req.method === 'POST' && u.includes(':predictLongRunning')) return readBody((b) => {
    bodies.push({ route: u, body: b }); hits.veo++;
    json(200, { name: 'models/veo-x/operations/op1' });
  });
  if (u === '/v1beta/models/veo-x/operations/op1') return json(200, { done: true,
    response: { generateVideoResponse: { generatedSamples: [{ video: { uri: fakeBase + '/clip.mp4' } }] } } });
  res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
});
await new Promise(r => fake.listen(0, '127.0.0.1', r));
const fakeBase = `http://127.0.0.1:${fake.address().port}`;
setupEnv('v161', { MSA_MOCK_MODULE: path.join(HERE, 'mock-creative.js'), MSA_ADMIN_PHONE: '+16465550161',
  MSA_POLLINATIONS_BASE: fakeBase, MSA_ELEVENLABS_BASE: fakeBase,
  MSA_FAL_BASE: fakeBase, MSA_REPLICATE_BASE: fakeBase + '/v1', MSA_GEMINI_BASE: fakeBase + '/v1beta',
  MSA_REAL_VIDEO_POLL_MS: '10' });

import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const db = await import('../src/db.js');
const users = await import('../src/users.js');
const router = await import('../src/router.js');
const REAL = await import('../src/realvideo.js');
const { TOOLS } = await import('../src/tools/index.js');
const runTool = (name, args, ctx) => TOOLS.find(x => x.name === name).run(args, ctx);
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.46');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); fake.close(); });
auth.setPassword('admin-pass-161', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-161' });
const t = Date.now();
const uid = Number(db.run("INSERT INTO users(phone,name,status,created,last_seen,account) VALUES(?,?,'approved',?,?,1)",
  '+16465551061', 'Maker', t - 86400000, t).lastInsertRowid);
async function makeUser(phone) {
  ch.inject({ phone, text: 'hi' });
  const u = await until(() => users.userByPhone(phone));
  router.approveAndWelcome(u.id); await sleep(50);
  return users.userById(u.id);
}
const SCENES = 'Welcome | golden sunrise over hills, camera pushing in, clouds drifting | Welcome to our story.\n' +
  'The market | colorful spice market, people walking past stalls | Every morning begins here.\n' +
  'Good night | calm evening sky, village lights turning on | And the day ends in peace.';
db.setSetting('gen_provider_order', 'pollinations');
db.setSetting('gen_video_free_only', '0');   // 1.1.47: this file tests the PAID routes; free-only default is v163
db.setSetting('gen_real_video_order', 'fal,gemini,replicate,custom');
db.setSetting('gen_free_video_order', 'agnes');   // no free key saved here, so paid chain is what answers

test('no real key: plain cheapest-option message + canvas offer, nothing made/spent; canvas labelled not-real', async () => {
  assert.deepEqual(REAL.readyProviders(uid), []);
  const ctx = { userId: uid, files: [], channel: 'text' };
  const out = await runTool('video_make', { title: 'Sunrise', scenes: SCENES, seconds: 15, aspect: '9:16' }, ctx);
  assert.equal(out.needs_real_key, true);
  assert.match(out.note, /fal\.ai/); assert.match(out.note, /\$0\.10/);
  assert.match(out.note, /no free real-motion|no free real-video/);
  assert.match(out.note, /canvas/i); assert.match(out.note, /not real motion/);
  assert.equal(ctx.files.length, 0); assert.equal(hits.falSubmit, 0);
  const c = await runTool('video_make', { title: 'Sunrise', scenes: SCENES, seconds: 9, aspect: '9:16', style: 'canvas' }, ctx);
  assert.equal(c.ok, true); assert.equal(c.provider, 'canvas'); assert.equal(c.real_scenes, false);
  assert.match(c.notes.join(' '), /not real motion/);
});

test('key test on entry: dead fal key refused + not saved; good fal/Replicate keys sealed, never echoed, no spend', async () => {
  const bad = await adm.post('/api/generate/keys', { fal_key: 'dead-key' });
  assert.notEqual(bad.status, 200);
  assert.match(JSON.stringify(bad.data), /did not accept/);
  let st = await adm.get('/api/generate');
  assert.equal(st.data.generate.keys.fal, false, 'dead key not saved');
  const ok = await adm.post('/api/generate/keys', { fal_key: 'good-fal-key', replicate_key: 'good-rep-key', elevenlabs_key: 'fake-eleven' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.match(JSON.stringify(ok.data.results), /fal\.ai key works/);
  assert.match(JSON.stringify(ok.data.results), /Replicate key works/);
  assert.ok(!JSON.stringify(ok.data).includes('good-fal-key') && !JSON.stringify(ok.data).includes('good-rep-key'), 'keys never echoed');
  assert.equal(hits.falSubmit, 0, 'key test spent nothing');
  st = await adm.get('/api/generate');
  const fal = st.data.generate.real_providers.find(p => p.id === 'fal');
  assert.equal(fal.ready, true); assert.equal(fal.approx_clip, '$0.10');
  assert.match(fal.note, /Cheapest/);
});

test('cost confirm gate: approx cost question first, zero clips until YES VIDEO, then stitched real MP4', async () => {
  const u = await makeUser('+17185550761');
  const ctx = { userId: u.id, files: [], channel: 'text' };
  const out = await runTool('video_make', { title: 'Sunrise Story', scenes: SCENES, seconds: 15, aspect: '9:16' }, ctx);
  assert.equal(out.confirmation_asked, true);
  assert.equal(out.approx_cost, 0.30, '3 clips x $0.10');
  assert.equal(hits.falSubmit, 0, 'nothing spent before YES');
  const q = db.get("SELECT text FROM outbox WHERE user_id=? AND text LIKE '%YES VIDEO%' ORDER BY id DESC", u.id);
  assert.ok(q && /\$0\.30/.test(q.text) && /fal/.test(q.text), 'question names approx cost: ' + (q && q.text));
  // NO first on a second plan would cancel; here YES VIDEO runs it
  const r = await router.handleIncoming({ phone: u.phone, text: 'YES VIDEO', extId: 'v161-yes' });
  assert.equal(r.action, 'video_confirmed');
  const media = await until(() => db.get(
    "SELECT * FROM media WHERE user_id=? AND kind='video' AND direction='out' ORDER BY created DESC", u.id), 90000, 'real MP4 delivered');
  assert.ok(fs.existsSync(media.file));
  assert.equal(hits.falSubmit, 3, 'one real clip per scene');
  assert.equal(hits.falI2v, 3, 'image-to-video from drawn scene pictures');
  assert.ok(bodies.some(b => b.route.includes('image-to-video') && String(b.body.image_url || '').startsWith('data:image/')), 'scene picture sent');
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-show_entries', 'stream=codec_type,codec_name,width,height', '-of', 'json', media.file], { encoding: 'utf8' }));
  const v = probe.streams.find(s => s.codec_type === 'video'), a = probe.streams.find(s => s.codec_type === 'audio');
  assert.equal(v.codec_name, 'h264'); assert.equal(v.width, 720); assert.equal(v.height, 1280);
  assert.equal(a.codec_name, 'aac', 'voice/music track stitched in');
  assert.ok(Number(probe.format.duration) > 6, '3 clips stitched: ' + probe.format.duration);
  const said = await until(() => db.get(
    "SELECT text FROM outbox WHERE user_id=? AND text LIKE '%real motion scenes via fal%' ORDER BY id DESC", u.id), 10000, 'delivery words');
  assert.ok(said);
  const mon = await adm.get('/api/monitor');
  assert.ok(mon.data.generation.today.real_clips >= 3, 'monitor clips today');
  assert.ok(mon.data.generation.today.approx_cost >= 0.30, 'monitor approx cost today: ' + mon.data.generation.today.approx_cost);
  assert.ok(mon.data.generation.real_providers.some(p => p.id === 'fal' && p.ready));
});

test('NO cancels with nothing spent; max-clips cap trims the plan', async () => {
  const u = await makeUser('+17185550762');
  const many = Array.from({ length: 7 }, (_, i) => `S${i} | scene ${i} moving | line ${i}.`).join('\n');
  const before = hits.falSubmit;
  const out = await runTool('video_make', { title: 'Many', scenes: many, seconds: 20 }, { userId: u.id, files: [], channel: 'text' });
  assert.equal(out.confirmation_asked, true);
  assert.equal(out.approx_cost, 0.40, 'capped at 4 clips x $0.10, not 7');
  const r = await router.handleIncoming({ phone: u.phone, text: 'NO VIDEO', extId: 'v161-no' });
  assert.equal(r.action, 'video_cancelled');
  await sleep(100);
  assert.equal(hits.falSubmit, before, 'NO = nothing spent');
});

test('fallback chain: fal down -> Replicate answers (image-to-video); Gemini Omni + Veo shapes', async () => {
  falDown = true;
  try {
    const out = await REAL.generateRealClip({ userId: uid, prompt: 'a river flowing', aspect: '16:9', seconds: 5,
      image: { data: PNG.toString('base64'), mime: 'image/png' } });
    assert.equal(out.provider, 'replicate');
    assert.ok(out.tries.some(x => x.provider === 'fal'), 'fal tried first, failure recorded');
    assert.ok(hits.repI2v >= 1);
    assert.ok(REAL.looksLikeVideo(out.buf));
  } finally { falDown = false; }
  const aikeys = await import('../src/aikeys.js');
  aikeys.addKey({ kind: 'gemini', name: 'Gemini main', key: 'fake-gemini-key' });
  db.setSetting('gen_gemini_video_model', 'gemini-omni-1.2-flash');
  const omni = await REAL.generateRealClip({ userId: uid, prompt: 'waves moving', aspect: '9:16', seconds: 5, only: 'gemini' });
  assert.equal(omni.provider, 'gemini'); assert.ok(hits.omni >= 1); assert.ok(REAL.looksLikeVideo(omni.buf));
  assert.equal(omni.approx_cost, 0.35, 'Omni approx $0.07/s x 5');
  db.setSetting('gen_gemini_video_model', 'veo-3.1-lite-generate-preview');
  const veo = await REAL.generateRealClip({ userId: uid, prompt: 'waves moving', aspect: '16:9', seconds: 6, only: 'gemini',
    image: { data: PNG.toString('base64'), mime: 'image/png' } });
  assert.equal(veo.provider, 'gemini'); assert.ok(hits.veo >= 1);
  assert.equal(veo.approx_cost, 0.30, 'Veo Lite approx $0.05/s x 6');
  const vb = bodies.find(b => b.route.includes('predictLongRunning'));
  assert.ok(vb.body.instances[0].image.bytesBase64Encoded, 'Veo image-to-video input');
  db.setSetting('gen_gemini_video_model', 'gemini-omni-1.2-flash');
});

test('settings: real-scene guards round-trip, bad values refused', async () => {
  const ok = await adm.post('/api/settings', { settings: { gen_video_scenes: 'real_only', gen_real_max_clips: '3',
    gen_real_resolution: '480p', gen_real_confirm: '1', gen_canvas_fallback: '0' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const got = await adm.get('/api/settings');
  assert.equal(got.data.settings.gen_video_scenes, 'real_only');
  assert.equal(got.data.settings.gen_real_max_clips, '3');
  for (const badBody of [{ gen_video_scenes: 'sometimes' }, { gen_real_max_clips: '99' },
    { gen_real_resolution: '4k' }, { gen_real_video_order: 'fal,unknown' }]) {
    const bad = await adm.post('/api/settings', { settings: badBody });
    assert.equal(bad.status, 400, JSON.stringify(badBody));
  }
  await adm.post('/api/settings', { settings: { gen_video_scenes: 'real_first', gen_real_max_clips: '4',
    gen_real_resolution: '720p', gen_canvas_fallback: '1' } });
});

test('admin UI: real motion scenes slots + price notes + monitor cost (real Chromium)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    await page.goto(base + '/admin');
    await page.waitForSelector('#login:not(.hidden)');
    await page.click('#chooseAdmin');
    await page.fill('#lUser', 'admin'); await page.fill('#lPass', 'admin-pass-161');
    await page.click('#fPass button[type=submit]');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await page.click('#nav button[data-v="settings"]'); await page.waitForSelector('#v-settings:not(.hidden)');
    await page.waitForTimeout(600);
    await page.locator('[data-setpage="genCard"]').click();
    await page.waitForTimeout(800);
    const text = await page.locator('#genCard').innerText();
    assert.match(text, /real motion scenes/i);
    assert.match(text, /free-only/i); assert.match(text, /Free real scenes/i);
    assert.match(text, /fal\.ai/); assert.match(text, /\$0\.10/);
    assert.match(text, /YES VIDEO|approx cost/i);
    assert.match(text, /Replicate/); assert.match(text, /Gemini video/);
    await page.screenshot({ path: path.join(SHOTS, 'settings-real-scenes-phone.png'), fullPage: true });
    await page.evaluate(() => { document.querySelector('[data-tile="monitor"]')?.click(); });
    await page.waitForTimeout(1500);
    const mon = await page.locator('#monGen').innerText();
    assert.match(mon, /real scene clips today/);
    assert.match(mon, /approx real-scene cost today/);
    assert.match(mon, /Free real scene providers/); assert.match(mon, /Paid real motion scene providers/);
    await page.screenshot({ path: path.join(SHOTS, 'monitor-real-scenes-phone.png'), fullPage: true });
  } finally { await browser.close(); }
});
