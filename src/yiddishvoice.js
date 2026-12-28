// 1.1.53: Yiddish voice — Avremi, local/free (FLS: "Add Yiddish voice to
// Message-Assistant", after a Yiddish recording made with this engine).
// Avremi is the open-source neural Yiddish voice (SoratoGroup/avremi-voice,
// CC BY-SA 4.0, Piper VITS, CPU only, no API key, $0). The 63 MB model is
// NOT in the release package: on first enable/use it downloads once into the
// data dir (sha256-verified), with a small Python venv (piper-tts + yiddish)
// installed beside it, like yt-dlp. Download/install run in the background
// and never block boot or update; status is plain in admin.
// Pronunciation: unpointed Hasidic spelling drops vowels (מעמד -> "memd"), so
// the brain rewrites with nekudos + phonetic loshn-koydesh before synthesis
// (see the yiddish_speak tool + system prompt); here we transliterate
// (yiddish lib) -> respell for espeak (repo's espeak_respell.py) -> Piper.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { cfg } from './config.js';
import { setting, setSetting, audit, log } from './db.js';

export const yiddishEnabled = () => setting('gen_yiddish_voice') !== '0';
export const yiddishSpeed = () => Math.max(0.6, Math.min(1.6, Number(setting('gen_yiddish_speed')) || 1));

const FILES = [
  { name: 'avremi.onnx', size: 63516050, sha256: '38bc4987dcad3d1728a8d99f768776dc4083dccafeb4ecd93765aa213f640836' },
  { name: 'avremi.onnx.json', size: 6763, sha256: '771da1d0865d1ffc257b1ce7680fcc73857f03912c50943f3fdc4c7e90d1ce5f' },
  { name: 'espeak_respell.py', size: 6727, sha256: 'e73f4a6b1bf4d78a51ea9efd84fdc7071b92526c7d3e9234d0c76896a171c630' },
];
const baseUrl = () => (process.env.MSA_YIDDISH_BASE || 'https://raw.githubusercontent.com/SoratoGroup/avremi-voice/main').replace(/\/+$/, '');
export const yiddishDir = () => process.env.MSA_YIDDISH_DIR || path.join(cfg.dataDir, 'yiddish-voice');
const venvPython = () => process.env.MSA_YIDDISH_PYTHON || path.join(yiddishDir(), 'venv', 'bin', 'python');
const modelPath = () => path.join(yiddishDir(), 'avremi.onnx');

const SYNTH_PY = `# Message Assistant Yiddish voice synth (Avremi/Piper). Reads JSON on stdin:
# {"chunks":[pointed Yiddish...], "speed":1.0, "out":"/path/out.wav"}
# Prints JSON {"ok":true,"romanized":"..."} — romanized is for tests/diagnosis.
import sys, os, json, wave, io
here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, here)
import yiddish
from espeak_respell import respell_for_espeak
from piper import PiperVoice
try:
    from piper import SynthesisConfig
except Exception:
    SynthesisConfig = None

req = json.load(sys.stdin)
voice = PiperVoice.load(os.path.join(here, "avremi.onnx"))
speed = float(req.get("speed") or 1.0)
cfg = None
if SynthesisConfig is not None and speed != 1.0:
    try:
        cfg = SynthesisConfig(length_scale=1.0 / speed)
    except Exception:
        cfg = None
frames, params, romanized_all = [], None, []
for chunk in req["chunks"]:
    romanized = yiddish.transliterate(chunk)
    romanized_all.append(romanized.strip())
    respelled = respell_for_espeak(romanized)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        if cfg is not None:
            voice.synthesize_wav(respelled, wav, syn_config=cfg)
        else:
            voice.synthesize_wav(respelled, wav)
    buf.seek(0)
    with wave.open(buf, "rb") as wav:
        params = wav.getparams()
        frames.append(wav.readframes(wav.getnframes()))
    # a short breath between sentences
    if params:
        frames.append(b"\\x00" * int(params.framerate * 0.25) * params.nchannels * params.sampwidth)
with wave.open(req["out"], "wb") as wav:
    wav.setparams(params)
    for f in frames:
        wav.writeframes(f)
print(json.dumps({"ok": True, "romanized": " ".join(romanized_all)}))
`;

let job = null;   // {state:'downloading'|'installing', progress:0-100, detail, started}
const plain = (e) => String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 240);

function fileOk(f) {
  try {
    const p = path.join(yiddishDir(), f.name);
    if (fs.statSync(p).size !== f.size) return false;
    if (process.env.MSA_YIDDISH_SKIP_SHA === '1') return true;   // tests with a stand-in copy
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') === f.sha256;
  } catch { return false; }
}
const modelReady = () => FILES.every(fileOk);
const pythonReady = () => { try { return fs.existsSync(venvPython()); } catch { return false; } };

export function yiddishStatus() {
  const enabled = yiddishEnabled();
  let state, detail;
  if (job) { state = job.state; detail = job.detail; }
  else if (modelReady() && pythonReady()) { state = 'ready'; detail = 'Avremi Yiddish voice is ready on this server (free/local, no key).'; }
  else if (setting('gen_yiddish_error')) { state = 'failed'; detail = setting('gen_yiddish_error'); }
  else { state = 'not_downloaded'; detail = 'Not downloaded yet. First download is about 63 MB (model) + a small Python voice engine; a few minutes on a normal connection, once only.'; }
  return { enabled, state, detail, progress: job ? job.progress : (state === 'ready' ? 100 : 0),
    model_mb: 63, speed: yiddishSpeed(), dir: yiddishDir(),
    words: !enabled ? 'Yiddish voice is switched off.'
      : state === 'ready' ? 'Yiddish voice ready ✓ — Avremi, free/local on this server.'
      : state === 'downloading' ? `Downloading the Yiddish voice… ${job.progress}%`
      : state === 'installing' ? 'Installing the Yiddish voice engine…'
      : state === 'failed' ? 'Yiddish voice download failed: ' + detail + ' Press Download to try again.'
      : 'Yiddish voice not downloaded yet (about 63 MB, once). Press Download, or it starts by itself the first time someone asks for a Yiddish recording.' };
}
export const yiddishReady = () => yiddishEnabled() && !job && modelReady() && pythonReady();

function run(cmd, args, ms, input = null) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error(cmd + ' took too long')); }, ms);
    p.stdout.on('data', d => { out += d; if (out.length > 200000) out = out.slice(-200000); });
    p.stderr.on('data', d => { err += d; if (err.length > 200000) err = err.slice(-200000); });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve({ out, err }) : reject(new Error((err || out || (cmd + ' exit ' + code)).trim().slice(-300))); });
    if (input !== null) p.stdin.end(input); else p.stdin.end();
  });
}

async function downloadFile(f, onBytes) {
  const dest = path.join(yiddishDir(), f.name);
  if (fileOk(f)) { onBytes(f.size); return; }
  const r = await fetch(baseUrl() + '/' + f.name, { signal: AbortSignal.timeout(20 * 60000), headers: { 'User-Agent': 'MessageAssistant' } });
  if (!r.ok || !r.body) throw new Error('download of ' + f.name + ' answered ' + r.status);
  const tmp = dest + '.tmp';
  const hash = crypto.createHash('sha256');
  const ws = fs.createWriteStream(tmp);
  let got = 0;
  for await (const chunk of r.body) { hash.update(chunk); got += chunk.length; onBytes(chunk.length); ws.write(chunk); }
  await new Promise((res, rej) => ws.end(e => e ? rej(e) : res()));
  if (got !== f.size) { fs.rmSync(tmp, { force: true }); throw new Error(f.name + ' downloaded ' + got + ' bytes, expected ' + f.size + ' — try again'); }
  if (process.env.MSA_YIDDISH_SKIP_SHA !== '1' && hash.digest('hex') !== f.sha256) {
    fs.rmSync(tmp, { force: true }); throw new Error(f.name + ' checksum did not match — not used, try again');
  }
  fs.renameSync(tmp, dest);
}

/** Start (or join) the one-time download+install. Background; never blocks boot/update. */
export function ensureYiddish(actor = 'system') {
  if (!yiddishEnabled()) return Promise.resolve(yiddishStatus());
  if (yiddishReady()) return Promise.resolve(yiddishStatus());
  if (job) return job.promise;
  const total = FILES.reduce((n, f) => n + f.size, 0);
  let done = 0;
  job = { state: 'downloading', progress: 0, detail: 'Downloading the Avremi Yiddish voice (about 63 MB)…', started: Date.now() };
  job.promise = (async () => {
    try {
      fs.mkdirSync(yiddishDir(), { recursive: true, mode: 0o700 });
      setSetting('gen_yiddish_error', '');
      for (const f of FILES) await downloadFile(f, n => { done += n; job.progress = Math.min(99, Math.round(done / total * 100)); });
      fs.writeFileSync(path.join(yiddishDir(), 'synth.py'), SYNTH_PY);
      if (!pythonReady()) {
        job.state = 'installing'; job.detail = 'Installing the voice engine (Python piper-tts + yiddish)…';
        const py = process.env.MSA_PYTHON || 'python3';
        await run(py, ['-m', 'venv', path.join(yiddishDir(), 'venv')], 5 * 60000);
        await run(venvPython(), ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', 'piper-tts', 'yiddish'], 15 * 60000);
      }
      if (!yiddishReady() && !(modelReady() && pythonReady())) throw new Error('voice files are there but the engine is not ready');
      audit(actor, 'yiddish.ready', 'Avremi model + engine ready in ' + yiddishDir());
      log('yiddish', 'ready');
      job = null;   // so the returned status already says ready (finally is a no-op then)
      return yiddishStatus();
    } catch (e) {
      setSetting('gen_yiddish_error', plain(e));
      audit(actor, 'yiddish.download_failed', plain(e));
      log('yiddish', 'download/install failed:', plain(e));
      throw e;
    } finally { const j = job; job = null; if (j) j.progress = 100; }
  })();
  job.promise.catch(() => {});   // background callers must not crash the app
  return job.promise;
}

export function removeYiddish(actor = 'admin') {
  if (job) throw Object.assign(new Error('The Yiddish voice is downloading/installing right now — wait for it to finish, then remove.'), { status: 409 });
  fs.rmSync(yiddishDir(), { recursive: true, force: true });
  setSetting('gen_yiddish_error', '');
  audit(actor, 'yiddish.removed', yiddishDir());
  return yiddishStatus();
}

/** Split long text into sentence chunks the voice handles well. */
export function chunkYiddish(text, max = 350) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?…:;]+[.!?…:;]?\s*/g) || [clean];
  const chunks = [];
  let cur = '';
  for (const s of sentences) {
    if ((cur + s).length > max && cur) { chunks.push(cur.trim()); cur = ''; }
    if (s.length > max) {   // one very long sentence: split on commas, then hard
      for (const part of s.split(/(?<=,)\s+/)) {
        if ((cur + part).length > max && cur) { chunks.push(cur.trim()); cur = ''; }
        cur += (cur ? ' ' : '') + part;
        while (cur.length > max) { chunks.push(cur.slice(0, max).trim()); cur = cur.slice(max); }
      }
    } else cur += s;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks.filter(Boolean);
}

/** Does this narration look like Yiddish (Hebrew script + Yiddish words)? */
export function looksYiddish(text) {
  const t = String(text || '');
  const hebrew = (t.match(/[\u0590-\u05FF]/g) || []).length;
  if (hebrew < 10) return false;
  const words = t.replace(/[^\u0590-\u05FF\s]/g, ' ').split(/\s+/).filter(Boolean);
  const markers = new Set(['און', 'איז', 'דער', 'די', 'דאס', 'דאָס', 'מיט', 'פון', 'פֿון', 'צו', 'ניט', 'נישט', 'איך', 'ער', 'זי', 'מיר', 'איר', 'וואס', 'וואָס', 'אין', 'אויף', 'פאר', 'פֿאַר', 'עס', 'זענען', 'האט', 'האָט', 'וועט', 'אײַך', 'איך']);
  const hits = words.filter(w => markers.has(w.replace(/[\u05B0-\u05BD\u05BF-\u05C7]/g, '')) || markers.has(w)).length;
  return hits >= 2 || hebrew / Math.max(1, t.length) > 0.5 && hits >= 1;
}

/**
 * Synthesize pointed Yiddish text -> {buf (mp3), ext, provider, romanized, seconds}.
 * Throws plainly when not ready (and kicks off the one-time download).
 */
export async function speakYiddish(text, { speed = null } = {}) {
  if (!yiddishEnabled()) throw new Error('The Yiddish voice is turned off by the admin.');
  const chunks = chunkYiddish(String(text || '').slice(0, 12000));
  if (!chunks.length) throw new Error('No Yiddish text to read.');
  if (!yiddishReady()) {
    ensureYiddish('system');   // first use starts the one-time download by itself
    const s = yiddishStatus();
    const err = new Error(s.state === 'failed'
      ? 'The Yiddish voice could not download (' + s.detail + '). The admin can retry in Settings → Image & video → Yiddish voice. I can send the text meanwhile.'
      : 'The Yiddish voice is downloading to this server for the first time (about 63 MB, a few minutes, once only). Ask me again in a few minutes and I will send the recording; I can send the text meanwhile.');
    err.yiddishNotReady = true; err.yiddishState = s.state;
    throw err;
  }
  fs.writeFileSync(path.join(yiddishDir(), 'synth.py'), SYNTH_PY);
  const tmpDir = fs.mkdtempSync(path.join(yiddishDir(), 'synth-'));
  try {
    const wav = path.join(tmpDir, 'out.wav');
    const { out } = await run(venvPython(), [path.join(yiddishDir(), 'synth.py')], 10 * 60000,
      JSON.stringify({ chunks, speed: speed || yiddishSpeed(), out: wav }));
    const info = JSON.parse(out.trim().split('\n').pop() || '{}');
    if (!fs.existsSync(wav) || fs.statSync(wav).size < 1000) throw new Error('the Yiddish voice made no audio');
    const mp3 = path.join(tmpDir, 'out.mp3');
    let buf, ext = 'mp3';
    try {
      await run('ffmpeg', ['-y', '-v', 'error', '-i', wav, '-codec:a', 'libmp3lame', '-q:a', '3', mp3], 120000);
      buf = fs.readFileSync(mp3);
    } catch { buf = fs.readFileSync(wav); ext = 'wav'; }
    // duration from the WAV header (exact, no ffprobe dependency)
    const head = fs.readFileSync(wav).subarray(0, 44);
    const rate = head.readUInt32LE(24), channels = head.readUInt16LE(22), bits = head.readUInt16LE(34);
    const seconds = rate && channels && bits ? (fs.statSync(wav).size - 44) / (rate * channels * bits / 8) : 0;
    audit('gen', 'yiddish.done', chunks.length + ' chunk(s), ' + Math.round(seconds) + 's, ' + buf.length + 'b');
    return { buf, ext, provider: 'avremi-yiddish', romanized: info.romanized || '', seconds, chunks: chunks.length };
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

export const YIDDISH_SAMPLE = 'שלום עליכם! דאָס איז אַבֿרמי, די ייִדישע שטימע. איך קען לייענען ייִדיש הויך, פֿריי און אָן אַ שליסל.';
export async function testYiddish(actor = 'admin') {
  if (!yiddishReady()) {
    ensureYiddish(actor);
    return { ok: false, downloading: true, status: yiddishStatus(),
      words: yiddishStatus().words + ' Press Test again when it says ready.' };
  }
  const out = await speakYiddish(YIDDISH_SAMPLE);
  audit(actor, 'yiddish.test', 'ok ' + Math.round(out.seconds) + 's');
  return { ok: true, ...out, status: yiddishStatus(),
    words: 'Yiddish voice works ✓ — Avremi read the sample in ' + Math.round(out.seconds) + ' seconds (free/local, no key).' };
}
