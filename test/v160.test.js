// 1.1.45 (FLS 2026-12-22): image generator + video generator with our own canvas +
// thinking brain. "make a picture of X" / "create me the video" end-to-end: regular
// tokens first (Cloudflare free daily, Gemini billed-only, picture keys), Pollinations
// free fallback; video = brain-planned scenes drawn, animated locally (Ken Burns,
// crossfades, captions, title), voiceover (external ElevenLabs/OpenAI key tested on
// entry, else Gemini/Cloudflare/local), generated music ducked under the voice, MP4
// sent as the file itself + My Stuff. Flat "I can't make videos" never reaches a person.
import { setupEnv, client, until, sleep } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---- fake providers (real HTTP, no real keys) ----
const tmpPng = path.join(HERE, '.v160-scene.png');
execFileSync('ffmpeg', ['-v','error','-y', '-f', 'lavfi', '-i', 'gradients=s=720x1280:c0=0x1e3a5f:c1=0x2e7d6b:c2=0xf2c14e:nb_colors=3', '-frames:v', '1', tmpPng]);
const PNG = fs.readFileSync(tmpPng); fs.rmSync(tmpPng, { force: true });
const tmpMp3 = path.join(HERE, '.v160-voice.mp3');
execFileSync('ffmpeg', ['-v','error','-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=6', '-q:a', '5', tmpMp3]);
const MP3 = fs.readFileSync(tmpMp3); fs.rmSync(tmpMp3, { force: true });
const hits = { pollinations: 0, cf: 0, elevenTest: 0, elevenTts: 0 };
const fake = http.createServer((req, res) => {
  const u = req.url || '';
  if (u.startsWith('/prompt/')) { hits.pollinations++; res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
  if (u.includes('/ai/run/')) { hits.cf++; res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ success: false, errors: [{ message: 'fake cf down' }] })); }
  if (u === '/v1/user') { hits.elevenTest++; res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ subscription: { tier: 'creator' } })); }
  if (u.startsWith('/v1/text-to-speech/')) { hits.elevenTts++; res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); return res.end(MP3); }
  res.writeHead(404); res.end('{}');
});
await new Promise(r => fake.listen(0, '127.0.0.1', r));
const fakeBase = `http://127.0.0.1:${fake.address().port}`;
setupEnv('v160', { MSA_MOCK_MODULE: path.join(HERE, 'mock-creative.js'), MSA_ADMIN_PHONE: '+16465550160',
  MSA_POLLINATIONS_BASE: fakeBase, MSA_ELEVENLABS_BASE: fakeBase, MSA_CLOUDFLARE_BASE: fakeBase + '/client/v4' });

import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const db = await import('../src/db.js');
const users = await import('../src/users.js');
const router = await import('../src/router.js');
const GEN = await import('../src/generate.js');
const portal = await import('../src/portal.js');
const { TOOLS, declarations } = await import('../src/tools/index.js');
const runTool = (name, args, ctx) => TOOLS.find(x => x.name === name).run(args, ctx);
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.45');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); fake.close(); });
auth.setPassword('admin-pass-160', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-160' });
const t = Date.now();
const uid = Number(db.run("INSERT INTO users(phone,name,status,created,last_seen,account) VALUES(?,?,'approved',?,?,1)",
  '+16465551060', 'Maker', t - 86400000, t).lastInsertRowid);
async function makeUser(phone) {
  ch.inject({ phone, text: 'hi' });
  const u = await until(() => users.userByPhone(phone));
  router.approveAndWelcome(u.id); await sleep(50);
  return users.userById(u.id);
}
async function lastJobDone(userId, re, ms = 60000) {
  return until(() => {
    const j = db.get("SELECT * FROM jobs WHERE user_id=? AND status='done' ORDER BY id DESC", userId);
    return j && re.test(j.result || '') ? j.result : null;
  }, ms, 'job result ' + re);
}

test('tools offered only when admin switches on; prompt carries thinking brain', async () => {
  const names = declarations(undefined, users.userById(uid)).map(d => d.name);
  assert.ok(names.includes('image_generate') && names.includes('video_make'));
  db.setSetting('gen_video_enabled', '0');
  assert.ok(!declarations(undefined, users.userById(uid)).map(d => d.name).includes('video_make'), 'off = tool leaves');
  db.setSetting('gen_video_enabled', '1');
  const agent = await import('../src/agent.js');
  const prompt = agent.systemPrompt(users.userById(uid));
  assert.match(prompt, /Thinking brain/);
  assert.match(prompt, /never answer "I can't make videos\/pictures"/);
  assert.equal(GEN.creativeIntent('create me the video about my shop'), 'video');
  assert.equal(GEN.creativeIntent('draw a picture of a cat'), 'image');
});

test('image_generate: fake provider picture delivered as file + My Stuff', async () => {
  db.setSetting('gen_provider_order', 'pollinations');
  db.setSetting('gen_video_free_only', '0'); // 1.1.47: free-only default would block paid ElevenLabs voice; this test covers the external-voice route
  const ctx = { userId: uid, files: [] };
  const out = await runTool('image_generate', { prompt: 'A red apple, photograph', name: 'apple' }, ctx);
  assert.equal(out.ok, true); assert.equal(out.provider, 'pollinations');
  assert.equal(ctx.files.length, 1);
  assert.ok(fs.existsSync(ctx.files[0].media.file) && fs.statSync(ctx.files[0].media.file).size > 1000);
  const row = db.get('SELECT * FROM media WHERE token=?', ctx.files[0].media.token);
  assert.equal(row.kind, 'image'); assert.equal(row.direction, 'out');
  const stuff = portal.myStuff(uid);
  assert.ok(JSON.stringify(stuff).includes('apple'), 'in My Stuff as assistant-made');
});

test('provider fallback: Cloudflare down -> next route answers, plain tries recorded', async () => {
  const aikeys = await import('../src/aikeys.js');
  aikeys.addKey({ kind: 'cloudflare', name: 'CF fake', account_id: 'a'.repeat(32), key: 'fake-cf-token', model: '@cf/black-forest-labs/flux-1-schnell', use_for: ['pictures'] });
  db.setSetting('gen_provider_order', 'cloudflare,pollinations');
  const before = hits.cf;
  const out = await GEN.generateImage({ userId: uid, prompt: 'A blue house', aspect: '1:1' });
  assert.equal(out.provider, 'pollinations');
  assert.ok(hits.cf > before, 'cloudflare was really tried first');
  assert.equal(out.tries[0].provider, 'cloudflare');
  // every route down -> plain failure naming each route, never silent
  db.setSetting('gen_provider_order', 'cloudflare');
  await assert.rejects(() => GEN.generateImage({ userId: uid, prompt: 'x' }), /tried every picture route/);
  db.setSetting('gen_provider_order', 'cloudflare,gemini,openai,pollinations');
});

test('external voice key: tested on entry, sealed, bad key refused plainly', async () => {
  const r = await adm.post('/api/generate/keys', { elevenlabs_key: 'fake-eleven-key' });
  assert.equal(r.status, 200);
  assert.match(JSON.stringify(r.data.results), /ElevenLabs key works/);
  assert.ok(hits.elevenTest >= 1, 'key really tested before saving');
  assert.equal(r.data.generate.keys.elevenlabs, true);
  assert.ok(!JSON.stringify(r.data).includes('fake-eleven-key'), 'key never echoed back');
  const st = await adm.get('/api/generate');
  assert.equal(st.data.generate.tts.find(t => t.id === 'elevenlabs').ready, true);   // 1.1.53: tts[0] is the Yiddish voice now
  assert.ok(st.data.generate.providers.length === 4);
});

test('video_make own canvas: scenes + captions + voiceover + music -> valid MP4 file', async () => {
  db.setSetting('gen_provider_order', 'pollinations');
  db.setSetting('gen_video_free_only', '0'); // 1.1.47: free-only default would block paid ElevenLabs voice; this test covers the external-voice route
  const ctx = { userId: uid, files: [] };
  const out = await runTool('video_make', { title: 'Sunrise Story', seconds: 9, aspect: '9:16', mood: 'warm', style: 'canvas',   // 1.1.46: canvas is now the labelled fallback, real scenes are default
    scenes: 'Welcome | golden sunrise over hills | Welcome to our story.\nThe market | colorful spice market | Every morning begins here.\nGood night | calm evening sky | And the day ends in peace.' }, ctx);
  assert.equal(out.ok, true, JSON.stringify(out));
  db.setSetting('gen_video_free_only', '1');
  assert.equal(out.provider, 'canvas');
  assert.ok(out.notes.join(' ').includes('elevenlabs'), 'external voice used: ' + out.notes.join(' '));
  assert.ok(out.notes.join(' ').includes('music'), 'music noted');
  assert.ok(hits.elevenTts >= 1);
  const file = ctx.files[0].media.file;
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type,codec_name,width,height', '-of', 'json', file], { encoding: 'utf8' }));
  const v = probe.streams.find(s => s.codec_type === 'video'), a = probe.streams.find(s => s.codec_type === 'audio');
  assert.equal(v.codec_name, 'h264'); assert.equal(v.width, 720); assert.equal(v.height, 1280);
  assert.equal(a.codec_name, 'aac');
  assert.ok(Math.abs(Number(probe.format.duration) - 9) < 1.5, 'duration ~9s: ' + probe.format.duration);
  const row = db.get('SELECT * FROM media WHERE token=?', ctx.files[0].media.token);
  assert.equal(row.kind, 'video'); assert.equal(row.direction, 'out');
  // monitor shows generation jobs + counts
  const mon = await adm.get('/api/monitor');
  assert.ok(mon.data.generation.today.videos >= 1 && mon.data.generation.today.images >= 1);
  assert.ok(mon.data.generation.recent.some(j => j.kind === 'video' && j.status === 'done'));
});

test('end-to-end chat: "create me the video" delivers MP4; flat refusal replaced', async () => {
  db.setSetting('gen_video_scenes', 'canvas_only');   // 1.1.46: this test is the canvas path; real scenes are v161
  const u = await makeUser('+17185550760');
  await router.handleIncoming({ phone: u.phone, text: 'create me the video about sunrise', extId: 'v160-1' });
  const reply = await lastJobDone(u.id, /Here it is/, 90000);
  assert.match(reply, /video_make/);
  const media = db.get("SELECT * FROM media WHERE user_id=? AND kind='video' AND direction='out' ORDER BY created DESC", u.id);
  assert.ok(media && fs.existsSync(media.file), 'MP4 attached/saved for the person');
  const u2 = await makeUser('+17185550761');
  await router.handleIncoming({ phone: u2.phone, text: 'refuse-video please make a video of my shop', extId: 'v160-2' });
  const r2 = await lastJobDone(u2.id, /I can make that video for you/);
  assert.doesNotMatch(r2, /can't make videos/);
  assert.ok(db.get("SELECT 1 FROM audit WHERE action='creative.refusal_replaced'"), 'guard audited');
  db.setSetting('gen_video_scenes', 'real_first');
});

test('settings save: Image & Video switches/defaults round-trip, bad values refused', async () => {
  const ok = await adm.post('/api/settings', { settings: { gen_video_seconds: '25', gen_video_aspect: '9:16', gen_music: '1' } });
  assert.equal(ok.status, 200);
  const got = await adm.get('/api/settings');
  assert.equal(got.data.settings.gen_video_seconds, '25');
  assert.equal(got.data.settings.gen_video_aspect, '9:16');
  const bad = await adm.post('/api/settings', { settings: { gen_video_aspect: 'wide' } });
  assert.equal(bad.status, 400);
  db.setSetting('gen_video_seconds', '20'); db.setSetting('gen_video_aspect', '16:9');
});

test('admin UI: Image & Video section + monitor card (real Chromium)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(base + '/admin');
    await page.waitForSelector('#login:not(.hidden)');
    await page.click('#chooseAdmin');
    await page.fill('#lUser', 'admin'); await page.fill('#lPass', 'admin-pass-160');
    await page.click('#fPass button[type=submit]');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await page.click('#nav button[data-v="settings"]'); await page.waitForSelector('#v-settings:not(.hidden)');
    await page.waitForTimeout(600);
    await page.locator('[data-setpage="genCard"]').click();
    await page.waitForTimeout(800);
    const text = await page.locator('#genCard').innerText();
    assert.match(text, /Image & video generator/);
    assert.match(text, /external voice keys/i);
    assert.match(text, /real motion scenes/i);
    await page.screenshot({ path: path.join(SHOTS, 'settings-image-video.png'), fullPage: true });
    await page.evaluate(() => { document.querySelector('[data-tile="monitor"]')?.click(); });
    await page.waitForTimeout(1500);
    const mon = await page.locator('#monGen').innerText();
    assert.match(mon, /pictures today/);
    assert.match(mon, /Picture routes/);
    await page.screenshot({ path: path.join(SHOTS, 'monitor-generation.png'), fullPage: true });
  } finally { await browser.close(); }
});
