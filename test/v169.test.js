// 1.1.53: Yiddish voice — Avremi, local/free (FLS: "Add Yiddish voice to
// Message-Assistant"). Real synthesis runs against the local model copy at
// ~/workspace/yiddish-tts when present (skipped gracefully where absent);
// download failure is mocked; the 63 MB model is never in the package.
import { setupEnv, client } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
const HERE = path.dirname(new URL(import.meta.url).pathname);
const LOCAL = path.join(os.homedir(), 'workspace', 'yiddish-tts');
const haveLocal = fs.existsSync(path.join(LOCAL, 'avremi.onnx')) && fs.existsSync(path.join(LOCAL, 'venv', 'bin', 'python'));
setupEnv('v169', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: '+16465550169',
  ...(haveLocal ? { MSA_YIDDISH_DIR: LOCAL, MSA_YIDDISH_PYTHON: path.join(LOCAL, 'venv', 'bin', 'python') } : {}) });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const db = await import('../src/db.js');
const YV = await import('../src/yiddishvoice.js');
const GEN = await import('../src/generate.js');
const TOOLS = await import('../src/tools/index.js');
const agent = await import('../src/agent.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
const SHOTS = path.join(process.cwd(), '..', '..', 'screenshots-1.1.53');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
const ua = users.approve(users.arrive({ phone: '+17185550691', name: 'Yid', text: 'hi' }).user.id);
auth.setPassword('admin-pass-169', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-169' });

test('chunking + Yiddish detection', () => {
  const long = ('דאָס איז אַ לאַנגער זאַץ מיט אַ סך ווערטער וואָס מען דאַרף לייענען הויך און קלאָר. ').repeat(30);
  const chunks = YV.chunkYiddish(long);
  assert.ok(chunks.length > 3, 'long text chunks: ' + chunks.length);
  assert.ok(chunks.every(c => c.length <= 360), 'chunk size capped');
  assert.equal(chunks.join(' ').replace(/\s+/g, ' ').trim(), long.replace(/\s+/g, ' ').trim(), 'no words lost');
  assert.equal(YV.looksYiddish('און דער עולם איז זיך צוזאַמענגעקומען אין זאַל מיט גרויס שמחה'), true);
  assert.equal(YV.looksYiddish('Welcome to our story, every morning begins here in the market.'), false);
  assert.equal(YV.looksYiddish('ברוך הבא'), false, 'short Hebrew greeting alone is not Yiddish narration');
});

test('real synthesis with the local Avremi copy: mp3, duration, correct romanization', { skip: !haveLocal && 'no local Avremi copy' }, async () => {
  assert.equal(YV.yiddishStatus().state, 'ready', YV.yiddishStatus().words);
  const out = await YV.speakYiddish('אַ דערהויבענעם מאַאַמאַד טוירע אוטפֿילע, איז פֿאָרגעקומען דעם פֿאַרגאַנגענעם זונטאָג. דערנאָך האָט מען געהאַט די זכיע צו הערן דיבּרויס קוידעש.');
  assert.equal(out.provider, 'avremi-yiddish');
  assert.equal(out.ext, 'mp3');
  assert.ok(out.buf.length > 20000, 'real mp3 bytes: ' + out.buf.length);
  assert.ok(out.seconds > 3, 'duration: ' + out.seconds);
  assert.match(out.romanized, /maamad/, 'pointed מעמד romanizes with vowels, not memd: ' + out.romanized);
  assert.match(out.romanized, /toyre/, out.romanized);
  const slow = await YV.speakYiddish('שלום עליכם, ווי גייט עס אײַך?', { speed: 0.7 });
  assert.ok(slow.seconds > 1, 'speed option synthesizes');
});

test('brain tool sends the recording as a file; prompt teaches nekudos; switch hides it', { skip: !haveLocal && 'no local Avremi copy' }, async () => {
  assert.ok(TOOLS.declarations(TOOLS.TOOLS, ua).some(t => t.name === 'yiddish_speak'), 'tool offered');
  assert.match(agent.systemPrompt(ua), /yiddish_speak[\s\S]*nekudos/, 'prompt: nekudos before synthesis');
  assert.match(agent.systemPrompt(ua), /קוואָד קדושאַס מאַרן אַדמויר שליטאַ/, 'prompt: phonetic loshn-koydesh example');
  const ctx = { userId: ua.id, channel: 'web', files: [] };
  const r = await TOOLS.execTool('yiddish_speak', { text: 'שלום עליכם! דאָס איז אַ ייִדישע רעקאָרדירונג.', name: 'test-yiddish' }, ctx);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.provider, 'avremi-yiddish');
  assert.match(r.note, /Yiddish voice \(Avremi, free\/local\)/, 'route named beside the file');
  assert.equal(ctx.files.length, 1, 'file attached to the reply');
  assert.match(ctx.files[0].type, /audio/);
  const media = db.get('SELECT * FROM media WHERE token=?', ctx.files[0].media.token);
  assert.equal(media.kind, 'audio'); assert.equal(media.direction, 'out', 'assistant-made, lands in My Stuff');
  db.setSetting('gen_yiddish_voice', '0');
  assert.ok(!TOOLS.declarations(TOOLS.TOOLS, ua).some(t => t.name === 'yiddish_speak'), 'admin off hides the tool');
  const off = await TOOLS.execTool('yiddish_speak', { text: 'שלום' }, { userId: ua.id, files: [] });
  assert.match(off.error, /turned off/);
  db.setSetting('gen_yiddish_voice', '1');
});

test('video voiceover: Yiddish narration -> Avremi (free chain), English untouched', { skip: !haveLocal && 'no local Avremi copy' }, async () => {
  const vo = await GEN.voiceover('און דער עולם איז זיך צוזאַמענגעקומען אין זאַל, און מען האָט געהערט דברי תורה מיט גרויס שמחה.', ua.id, null, true);
  assert.equal(vo.provider, 'avremi-yiddish', 'free-only video Yiddish narration is Avremi $0');
  assert.ok(vo.buf.length > 10000);
  const tts = GEN.ttsStatus().find(t => t.id === 'yiddish');
  assert.equal(tts.ready, true); assert.match(tts.label, /Avremi/);
});

test('admin status/test/download endpoints + speed validation', { skip: !haveLocal && 'no local Avremi copy' }, async () => {
  const g = await adm.get('/api/generate');
  assert.equal(g.data.generate.yiddish.state, 'ready');
  assert.equal(g.data.generate.yiddish.enabled, true);
  const t = await adm.post('/api/generate/yiddish/test', {});
  assert.equal(t.data.test.ok, true, JSON.stringify(t.data.test));
  assert.match(t.data.test.words, /Yiddish voice works/);
  assert.ok(t.data.test.sample.includes('/m/'), 'sample playable: ' + t.data.test.sample);
  const d = await adm.post('/api/generate/yiddish/download', {});
  assert.equal(d.data.yiddish.state, 'ready', 'download when ready is a no-op ready');
  const bad = await adm.post('/api/settings', { gen_yiddish_speed: '9' });
  assert.equal(bad.status, 400, 'speed range validated');
  const ok = await adm.post('/api/settings', { gen_yiddish_speed: '0.9' });
  assert.equal(ok.status, 200);
  db.setSetting('gen_yiddish_speed', '1');
});

test('download failure is plain + status failed; not-ready speak kicks download, never fakes', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'msa-yv-'));
  const srv = http.createServer((req, res) => { res.writeHead(404); res.end('nope'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const saved = { dir: process.env.MSA_YIDDISH_DIR, py: process.env.MSA_YIDDISH_PYTHON, base: process.env.MSA_YIDDISH_BASE };
  process.env.MSA_YIDDISH_DIR = empty;
  process.env.MSA_YIDDISH_PYTHON = path.join(empty, 'venv', 'bin', 'python');
  process.env.MSA_YIDDISH_BASE = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal(YV.yiddishStatus().state, 'not_downloaded');
    await assert.rejects(() => YV.ensureYiddish('admin'), /404|answered/);
    const st = YV.yiddishStatus();
    assert.equal(st.state, 'failed', st.words);
    assert.match(st.words, /download failed/i);
    await assert.rejects(() => YV.speakYiddish('שלום עליכם'), /could not download|downloading/);
    for (let i = 0; i < 100 && ['downloading', 'installing'].includes(YV.yiddishStatus().state); i++)
      await new Promise(r => setTimeout(r, 50));   // the kicked retry fails fast (404)
    const rm = YV.removeYiddish('admin');
    assert.equal(rm.state, 'not_downloaded');
    assert.ok(!fs.existsSync(empty), 'remove deletes the model dir');
  } finally {
    srv.close();
    for (const [k, v] of [['MSA_YIDDISH_DIR', saved.dir], ['MSA_YIDDISH_PYTHON', saved.py], ['MSA_YIDDISH_BASE', saved.base]])
      v === undefined ? delete process.env[k] : process.env[k] = v;
    db.setSetting('gen_yiddish_error', '');
  }
});

test('UI in real Chromium: admin Yiddish voice section + Help card (screenshots)', { skip: !canRun && 'no Chromium rig' }, async () => {
  const { chromium } = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const browser = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  fs.mkdirSync(SHOTS, { recursive: true });
  try {
    const actx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const apage = await actx.newPage();
    await apage.goto(base + '/admin');
    await apage.waitForSelector('#login:not(.hidden)', { timeout: 15000 });
    await apage.click('#chooseAdmin');
    await apage.fill('#lUser', 'admin'); await apage.fill('#lPass', 'admin-pass-169');
    await apage.click('#fPass button[type=submit]');
    await apage.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await apage.click('#nav button[data-v="settings"]');
    await apage.waitForSelector('#v-settings:not(.hidden)', { timeout: 15000 });
    await apage.locator('[data-setpage="genCard"]').click();
    await apage.waitForSelector('#genCard:not(.hidden)', { timeout: 15000 });
    await apage.waitForFunction(() => document.querySelector('#genYiddish').textContent.includes('Avremi'), null, { timeout: 15000 });
    const genText = await apage.locator('#genCard').innerText();
    assert.match(genText, /Yiddish voice — Avremi \(free\/local, no key\)/i);
    assert.match(genText, /Download Yiddish voice/);
    await apage.evaluate(() => document.querySelector('#genYiddish').scrollIntoView({ block: 'center' }));
    await apage.waitForTimeout(400);
    await apage.screenshot({ path: path.join(SHOTS, 'admin-yiddish-voice-phone.png') });
    await apage.click('#nav button[data-v="help"]');
    await apage.waitForSelector('[data-help-card="yiddishvoice"]', { timeout: 15000 });
    await apage.click('[data-help-card="yiddishvoice"] summary');
    const helpText = await apage.locator('[data-help-card="yiddishvoice"]').innerText();
    assert.match(helpText, /read this in Yiddish/i);
    await apage.evaluate(() => document.querySelector('[data-help-card="yiddishvoice"]').scrollIntoView());
    await apage.waitForTimeout(400);
    await apage.screenshot({ path: path.join(SHOTS, 'help-yiddish-voice-phone.png') });
  } finally { await browser.close(); }
});
