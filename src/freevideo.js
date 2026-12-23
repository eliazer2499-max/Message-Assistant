// 1.1.47: FREE real-motion scenes (FLS: "I need it free").
// Research Dec 2026: no dependable unlimited free video API. Best real routes:
//  - Agnes agnes-video-2.5-flash: real API, $0 promotional/trial price (list $0.025/s),
//    queue-limited, promotion can end. Key required (free signup).
//  - Zhipu BigModel CogVideoX-Flash: listed free on China platform (open.bigmodel.cn);
//    signup may need mainland phone/ID, rate limits unpublished. Key required.
//  - Hugging Face ZeroGPU Wan 2.2 Spaces: Gradio API, no watermark; free account
//    ~5 GPU-min/day (anonymous less). Community Space default + admin's own Space slot.
//  - Browser free-credit sites (Google Flow ~50 credits/day ≈5 Veo Lite clips, Kling,
//    PixVerse 30/day): OPTIONAL, off by default — consumer terms/automation fragile,
//    login/CAPTCHA plainly reported. Uses the person's own browser session.
//  - Local model command (admin-installed, e.g. Wan/LTX): never auto-downloads;
//    CPU-only is hours-class, GPU recommended. Admin must press/enable + set command.
// Pollinations video = paid-only (Quest Pollen cannot pay), Cloudflare = no free video,
// fal/Replicate/Runway/Hailuo = one-time trials. Those are NOT free routes here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setting, secret, audit, log, now } from './db.js';
import { cfg } from './config.js';
import { userPage } from './browser.js';

export const FREE_PROVIDERS = ['agnes', 'bigmodel', 'hfspace', 'hfwan', 'flow', 'kling', 'pixverse', 'local'];
export const freeOnly = () => setting('gen_video_free_only') !== '0';   // default ON (FLS: free)
export const freeOrder = () => {
  const list = String(setting('gen_free_video_order') || 'agnes,bigmodel,hfspace,hfwan,flow,kling,pixverse,local')
    .split(',').map(x => x.trim().toLowerCase()).filter(x => FREE_PROVIDERS.includes(x));
  return list.length ? [...new Set(list)] : [...FREE_PROVIDERS];
};
const browserRouteOn = (id) => setting('gen_free_browser_' + id) === '1';   // off by default (terms/fragile)
export function freeReady(id) {
  if (id === 'agnes') return !!secret('gen_agnes_key');
  if (id === 'bigmodel') return !!secret('gen_bigmodel_key');
  if (id === 'hfspace') return !!String(setting('gen_hf_space_url') || '').trim();
  if (id === 'hfwan') return setting('gen_free_hfwan') !== '0';
  if (id === 'local') return setting('gen_local_video_enabled') === '1' && !!String(setting('gen_local_video_cmd') || '').trim();
  if (['flow', 'kling', 'pixverse'].includes(id)) return browserRouteOn(id);
  return false;
}
export const readyFreeProviders = () => freeOrder().filter(freeReady);
export const FREE_LABEL = {
  agnes: 'Agnes Video 2.5 Flash (free $0 promotion — may end/queue)',
  bigmodel: 'Zhipu BigModel CogVideoX-Flash (listed free, China platform)',
  hfspace: 'Your own Hugging Face Wan Space (ZeroGPU free quota)',
  hfwan: 'Hugging Face Wan 2.2 community Space (ZeroGPU, shared quota)',
  flow: 'Google Flow free credits (browser, your Google login)',
  kling: 'Kling free credits (browser, your login)',
  pixverse: 'PixVerse free credits (browser, your login)',
  local: 'Local video model on this server (admin-installed)',
};
export function freeProviderStatus() {
  const note = {
    agnes: 'Free signup at agnes-ai.com → API key. Currently $0/second promotional price (list $0.025/s) — promotion can end, queue can be full. 720p, 4–12s clips, no watermark reported.',
    bigmodel: 'Free signup at open.bigmodel.cn → API key; CogVideoX-Flash listed free. Chinese console; signup may ask mainland phone/ID; rate limits unpublished.',
    hfspace: 'Your own free ZeroGPU Space (Wan 2.2) — paste its https://…hf.space address + optional HF token. Free account ≈5 GPU-min/day (≈2–5 short clips). Hosting needs verified HF account older than 30 days.',
    hfwan: 'Public Wan 2.2 image-to-video Space, no key needed; optional HF token gives your own daily ZeroGPU quota instead of anonymous. Shared queue; quota runs out = plain message.',
    flow: 'Optional browser route, OFF unless you enable: ~50 free Flow credits/day ≈5 Veo 3.1 Lite clips. Needs the person signed into Google in the assistant browser; peak-hour blocks; consumer-terms/automation risk is yours.',
    kling: 'Optional browser route, OFF unless you enable: free credits are small/monthly per Dec 2026 checks (not 66/day), watermark. Needs own login in assistant browser.',
    pixverse: 'Optional browser route, OFF unless you enable: 60 signup + 30 credits/day ≈1 low-res clip/day, watermark. Needs own login in assistant browser.',
    local: 'Optional: admin installs a Wan/LTX/CogVideo runner and sets the command. Never auto-downloads gigabytes. CPU-only = hours per clip; a GPU is strongly recommended.',
  };
  const ordered = [...freeOrder(), ...FREE_PROVIDERS.filter(id => !freeOrder().includes(id))];
  return ordered.map(id => ({ id, label: FREE_LABEL[id], ready: freeReady(id), free: true, approx_clip: '$0.00', note: note[id] }));
}
export const freeUnavailableWords = (tries = []) =>
  'I tried the free real-scene routes and none could make it right now' +
  (tries.length ? ' (' + tries.map(t => t.provider + ': ' + t.error).join('; ') + ')' : ' (no free route is connected yet)') +
  '. Nothing was charged — free-only is on, so I will not offer a paid video. ' +
  'Free options: add a free Agnes API key (agnes-ai.com, currently $0 promotion) or a Hugging Face token for more Wan quota in Settings → Image & video → Free real scenes, or wait for the daily free quota to reset. ' +
  'Meanwhile say “canvas” and I will make the animated drawn-scenes version now (captions, voiceover, music) — that one is not real motion, and I will label it so.';

const plainErr = (e) => String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 240);
export function looksLikeVideoBuf(buf) {
  if (!buf || buf.length < 1000) return false;
  return buf.toString('ascii', 4, 8) === 'ftyp' || (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3);
}
function assertFetchable(url) {
  let u; try { u = new URL(url); } catch { throw new Error('provider sent a bad video address'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('provider sent a non-web video address');
  const host = u.hostname.toLowerCase();
  const priv = host === 'localhost' || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1' || host.endsWith('.local');
  if (priv && !cfg.testMode) throw new Error('provider sent a private video address — refused');
  return u.toString();
}
async function downloadVideo(url, headers = {}) {
  const r = await fetch(assertFetchable(url), { signal: AbortSignal.timeout(180000), headers });
  if (!r.ok) throw new Error('video file answered ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (!looksLikeVideoBuf(buf)) throw new Error('provider sent something that is not a video file');
  return buf;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function pollUntil(fn, what) {
  const deadline = now() + cfg.freeVideoTimeoutMs;
  for (;;) {
    const out = await fn();
    if (out) return out;
    if (now() > deadline) throw new Error(what + ' took too long (over ' + Math.round(cfg.freeVideoTimeoutMs / 60000) + ' minutes) — free queues can be slow; try again later');
    await sleep(cfg.realVideoPollMs);
  }
}
const errText = async (r) => {
  const t = await r.text().catch(() => '');
  try { const j = JSON.parse(t); return String(j?.error?.message || j?.detail || j?.error || j?.message || t).slice(0, 200); }
  catch { return t.replace(/\s+/g, ' ').slice(0, 200); }
};
function classify(id, status, msg) {
  const m = String(msg || '');
  if (/quota|credit|balance|insufficient|exceeded|limit|429|queue_full|queue full/i.test(m) || status === 429 || status === 402)
    return new Error(id + ' free quota/credits are used up or its free queue is full right now: ' + m.slice(0, 140));
  if (status === 401 || status === 403) return new Error(id + ' did not accept the saved key/login (' + status + ') — admin: check it in Settings → Image & video → Free real scenes');
  return new Error(id + ' answered ' + status + ': ' + m.slice(0, 160));
}

// ---------- Agnes (free $0 promotion) ----------
async function agnesClip({ prompt, aspect, seconds }) {
  const key = secret('gen_agnes_key');
  if (!key) throw new Error('no Agnes key saved (free signup at agnes-ai.com)');
  const model = setting('gen_agnes_model') || 'agnes-video-2.5-flash';
  const base = cfg.agnesBase.replace(/\/+$/, '');
  // text mode only: keyframe/reference need publicly reachable media URLs, which a
  // text-only person's scene picture is not — never expose their file to get one.
  let r;
  for (let attempt = 0; attempt < 3; attempt++) {
    r = await fetch(base + '/v1/videos', {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, prompt, mode: 'text', seconds: String(Math.max(4, Math.min(12, Math.round(seconds) || 5))),
        size: '720P', aspect_ratio: aspect, n: 1 }),
    });
    if (r.status !== 503 && r.status !== 429) break;
    await sleep(cfg.realVideoPollMs * (attempt + 1));   // free queue full: polite backoff, still $0
  }
  if (!r.ok) throw classify('Agnes', r.status, await errText(r));
  const j = await r.json().catch(() => ({}));
  const vid = j.video_id || j.id || j.task_id;
  if (j.url && j.status === 'completed') return { buf: await downloadVideo(j.url), model };
  if (!vid) throw new Error('Agnes answered without a video job');
  const url = await pollUntil(async () => {
    const s = await fetch(`${base}/agnesapi?video_id=${encodeURIComponent(vid)}&model_name=${encodeURIComponent(model)}`,
      { signal: AbortSignal.timeout(60000), headers: { Authorization: 'Bearer ' + key } });
    if (!s.ok) throw classify('Agnes', s.status, await errText(s));
    const sj = await s.json().catch(() => ({}));
    if (sj.status === 'completed') {
      const u = sj.url || sj.metadata?.url;
      if (!u) throw new Error('Agnes finished without a video address');
      return u;
    }
    if (sj.status === 'failed') throw new Error('Agnes job failed: ' + String(sj.error?.message || sj.error || '').slice(0, 160));
    return null;
  }, 'Agnes free video');
  return { buf: await downloadVideo(url), model };
}

// ---------- Zhipu BigModel CogVideoX-Flash (listed free) ----------
async function bigmodelClip({ prompt, image, aspect, seconds }) {
  const key = secret('gen_bigmodel_key');
  if (!key) throw new Error('no BigModel key saved (free signup at open.bigmodel.cn)');
  const model = setting('gen_bigmodel_model') || 'cogvideox-flash';
  const base = cfg.bigmodelBase.replace(/\/+$/, '');
  const size = aspect === '9:16' ? '720x1280' : aspect === '1:1' ? '1024x1024' : '1280x720';
  const body = { model, prompt: String(prompt).slice(0, 512), size, fps: 30, duration: seconds > 7 ? 10 : 5 };
  if (image) body.image_url = ['data:' + (image.mime || 'image/png') + ';base64,' + image.data];
  const r = await fetch(base + '/videos/generations', {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body),
  });
  if (!r.ok) throw classify('BigModel', r.status, await errText(r));
  let j = await r.json().catch(() => ({}));
  const done = await pollUntil(async () => {
    if (j.task_status === 'SUCCESS' || j.status === 'completed' || j.video_result?.[0]?.url) return j;
    if (j.task_status === 'FAIL' || j.status === 'failed') throw new Error('BigModel job failed: ' + String(j.error?.message || '').slice(0, 160));
    const id = j.id || j.task_id;
    if (!id) throw new Error('BigModel answered without a job to follow');
    await sleep(cfg.realVideoPollMs);
    const s = await fetch(`${base}/async-result/${encodeURIComponent(id)}`,
      { signal: AbortSignal.timeout(60000), headers: { Authorization: 'Bearer ' + key } });
    if (!s.ok) throw classify('BigModel', s.status, await errText(s));
    j = await s.json().catch(() => ({}));
    return null;
  }, 'BigModel free video');
  const url = done.video_result?.[0]?.url || done.url || done.data?.[0]?.url;
  if (!url) throw new Error('BigModel finished without a video');
  return { buf: await downloadVideo(url), model };
}

// ---------- Hugging Face Gradio Spaces (ZeroGPU) ----------
async function gradioClip({ space, api, data, token, what }) {
  const base = String(space).replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) };
  const r = await fetch(`${base}/gradio_api/call/${String(api).replace(/^\/+/, '')}`, {
    method: 'POST', signal: AbortSignal.timeout(60000), headers, body: JSON.stringify({ data }),
  });
  if (!r.ok) throw classify(what, r.status, await errText(r));
  const j = await r.json().catch(() => ({}));
  if (!j.event_id) throw new Error(what + ' answered without a queue job');
  const result = await pollUntil(async () => {
    const s = await fetch(`${base}/gradio_api/call/${String(api).replace(/^\/+/, '')}/${encodeURIComponent(j.event_id)}`,
      { signal: AbortSignal.timeout(120000), headers: token ? { Authorization: 'Bearer ' + token } : {} });
    if (!s.ok) throw classify(what, s.status, await errText(s));
    const text = await s.text();
    if (/event:\s*error/.test(text)) {
      const m = /data:\s*(.+)/.exec(text.split(/event:\s*error/)[1] || '');
      throw classify(what, 429, m ? m[1].slice(0, 180) : 'Space error (quota/queue?)');
    }
    const done = text.split(/event:\s*complete/)[1];
    if (!done) return null;   // still queued/generating: reconnect to the event stream
    const m = /data:\s*(\[[\s\S]*?\])\s*(?:\n|$)/.exec(done) || /data:\s*(.+)/.exec(done);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  }, what);
  const findUrl = (x) => {
    if (!x) return '';
    if (typeof x === 'string') return /^https?:\/\//.test(x) ? x : (/\.(mp4|webm)(\?|$)/i.test(x) ? base + '/gradio_api/file=' + x.replace(/^\/+/, '') : '');
    if (Array.isArray(x)) { for (const v of x) { const u = findUrl(v); if (u) return u; } return ''; }
    if (typeof x === 'object') return x.url || (x.path ? base + '/gradio_api/file=' + String(x.path).replace(/^\/+/, '') : '') || findUrl(Object.values(x));
    return '';
  };
  const url = findUrl(result);
  if (!url) throw new Error(what + ' finished without a video file');
  return downloadVideo(url, token ? { Authorization: 'Bearer ' + token } : {});
}
async function hfUpload(space, image, token) {
  const form = new FormData();
  form.append('files', new Blob([Buffer.from(image.data, 'base64')], { type: image.mime || 'image/png' }), 'scene.png');
  const r = await fetch(String(space).replace(/\/+$/, '') + '/gradio_api/upload', {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: token ? { Authorization: 'Bearer ' + token } : {}, body: form,
  });
  if (!r.ok) throw classify('Hugging Face Space upload', r.status, await errText(r));
  const j = await r.json().catch(() => []);
  const p = Array.isArray(j) ? j[0] : j.path || j[0];
  if (!p) throw new Error('Hugging Face Space upload answered without a file path');
  return { path: p, orig_name: 'scene.png', mime_type: image.mime || 'image/png', meta: { _type: 'gradio.FileData' } };
}
async function hfwanClip({ prompt, image, seconds }) {
  if (!image) throw new Error('Hugging Face Wan community Space animates a scene picture, and no scene picture could be drawn');
  const space = cfg.hfWanBase;
  const token = secret('gen_hf_token') || '';
  const file = await hfUpload(space, image, token);
  // zerogpu-aoti/wan2-2-fp8da-aoti-faster /generate_video inputs (checked Dec 2026):
  // image, prompt, steps, negative prompt, duration_seconds, guidance, guidance2, seed, randomize
  const buf = await gradioClip({ space, api: 'generate_video', token, what: 'Hugging Face Wan (free ZeroGPU)',
    data: [file, prompt, 6, 'blurry, distorted, watermark, text', Math.max(2, Math.min(5, seconds || 3.5)), 1, 1, 42, true] });
  return { buf, model: 'Wan2.2-I2V-A14B (ZeroGPU Space)' };
}
async function hfspaceClip({ prompt, image, aspect, seconds }) {
  const space = String(setting('gen_hf_space_url') || '').trim();
  if (!/^https:\/\//.test(space) && !cfg.testMode) throw new Error('own Hugging Face Space address is not set (https://…hf.space)');
  const token = secret('gen_hf_token') || '';
  const api = setting('gen_hf_space_api') || 'generate_video';
  const mode = setting('gen_hf_space_mode') || 'prompt_duration_aspect_image';
  let data;
  if (mode === 'image_prompt') {
    if (!image) throw new Error('own Space is set to image-to-video and no scene picture could be drawn');
    data = [await hfUpload(space, image, token), prompt];
  } else if (mode === 'prompt_only') data = [prompt];
  else data = [prompt, Math.max(2, Math.min(10, Math.round(seconds) || 5)), aspect,
    image ? await hfUpload(space, image, token) : null];
  const buf = await gradioClip({ space, api, data, token, what: 'Your Hugging Face Space (free ZeroGPU)' });
  return { buf, model: 'own HF Space ' + api };
}

// ---------- optional browser free-credit sites (off by default) ----------
const BROWSER_SITES = {
  flow: { label: 'Google Flow', url: () => cfg.flowUrl },
  kling: { label: 'Kling', url: () => cfg.klingUrl },
  pixverse: { label: 'PixVerse', url: () => cfg.pixverseUrl },
};
async function browserFreeClip(id, { userId, prompt }) {
  const site = BROWSER_SITES[id];
  const page = await userPage(userId || 0);
  await page.goto(site.url(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(cfg.testMode ? 100 : 3000);
  const text = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
  if (/captcha|verify you are human|unusual traffic/i.test(text))
    throw new Error(site.label + ' is asking for a CAPTCHA/human check in the assistant browser — a person must open it and clear that; nothing was charged');
  const box = page.locator('textarea, [contenteditable="true"], input[type="text"]').first();
  if (!(await box.count().catch(() => 0)) || /sign in|log in|create account/i.test(text.slice(0, 2000)) && !(await box.isVisible().catch(() => false)))
    throw new Error(site.label + ' needs login in the assistant browser first (sign in there with your own free account, then ask again) — nothing was charged');
  if (/out of credits|no credits|credits exhausted|insufficient credits|daily limit/i.test(text))
    throw new Error(site.label + ' free credits are used up for today — nothing was charged');
  await box.click({ timeout: 10000 });
  await box.fill(prompt).catch(async () => { await page.keyboard.type(prompt); });
  const btn = page.locator('button').filter({ hasText: /generate|create|animate|make video/i }).first();
  if (!(await btn.count().catch(() => 0))) throw new Error(site.label + ' page changed — no Generate button found; nothing was charged');
  await btn.click({ timeout: 10000 });
  const deadline = now() + cfg.freeVideoTimeoutMs;
  for (;;) {
    await page.waitForTimeout(cfg.testMode ? 200 : 5000);
    const found = await page.evaluate(() => {
      const v = document.querySelector('video[src], video source[src]');
      const a = [...document.querySelectorAll('a[href]')].find(x => /\.mp4(\?|$)/i.test(x.href) || /download/i.test(x.textContent || ''));
      return { src: v ? (v.src || v.querySelector('source')?.src || '') : '', href: a ? a.href : '',
        text: (document.body?.innerText || '').slice(0, 3000) };
    }).catch(() => ({ src: '', href: '', text: '' }));
    const url = found.src || found.href;
    if (url && /^https?:/.test(url)) return { buf: await downloadVideo(url), model: site.label + ' free credits (browser)' };
    if (/out of credits|no credits|insufficient credits|daily limit|failed|error/i.test(found.text) && !/generating|in queue|processing/i.test(found.text))
      throw new Error(site.label + ' could not make it free right now (credits/limit/error on the page) — nothing was charged');
    if (now() > deadline) throw new Error(site.label + ' free generation took too long in the browser queue — try again later; nothing was charged');
  }
}

// ---------- local model command (admin-installed; never auto-download) ----------
async function localClip({ prompt, image, aspect, seconds }) {
  const tpl = String(setting('gen_local_video_cmd') || '').trim();
  if (setting('gen_local_video_enabled') !== '1' || !tpl) throw new Error('local video model is not enabled/set up by the admin');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msa-local-video-'));
  try {
    const out = path.join(dir, 'clip.mp4');
    let imgPath = '';
    if (image) { imgPath = path.join(dir, 'scene.png'); fs.writeFileSync(imgPath, Buffer.from(image.data, 'base64')); }
    const parts = tpl.match(/"[^"]+"|'[^']+'|\S+/g).map(p => p.replace(/^["']|["']$/g, '')
      .replaceAll('{prompt}', prompt).replaceAll('{image}', imgPath).replaceAll('{out}', out)
      .replaceAll('{seconds}', String(seconds || 5)).replaceAll('{aspect}', aspect));
    if (!parts.length || !tpl.includes('{out}')) throw new Error('local video command must include {out} (and usually {prompt} {image} {seconds} {aspect})');
    await new Promise((resolve, reject) => execFile(parts[0], parts.slice(1),
      { timeout: cfg.localVideoTimeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (e, stdout, stderr) => e ? reject(new Error('local video model failed: ' + String(stderr || e.message).slice(-240))) : resolve()));
    const buf = fs.readFileSync(out);
    if (!looksLikeVideoBuf(buf)) throw new Error('local video model did not write a video file to {out}');
    return { buf, model: 'local model (' + path.basename(parts[0]) + ')' };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const CLIP = { agnes: agnesClip, bigmodel: bigmodelClip, hfwan: hfwanClip, hfspace: hfspaceClip, local: localClip,
  flow: (a) => browserFreeClip('flow', a), kling: (a) => browserFreeClip('kling', a), pixverse: (a) => browserFreeClip('pixverse', a) };
/** One FREE real-motion clip. Throws with every free route named; never touches a paid route. */
export async function generateFreeClip({ userId = 0, prompt, image = null, aspect = '16:9', seconds = 5, onStage = null, only = null }) {
  const order = only ? [only] : readyFreeProviders();
  const tries = [];
  for (const id of order) {
    if (onStage) onStage('filming free real scene (' + id + ')', id);
    try {
      const out = await CLIP[id]({ userId, prompt, image, aspect, seconds });
      audit('gen', 'free_clip.done', `${id} ${out.model || ''} ${out.buf.length}b cost $0`);
      return { ...out, provider: id, approx_cost: 0, free: true, tries };
    } catch (e) {
      tries.push({ provider: id, error: plainErr(e) });
      log('gen', 'free clip route', id, 'failed:', plainErr(e));
    }
  }
  const err = new Error(freeUnavailableWords(tries));
  err.freeUnavailable = true; err.tries = tries;
  throw err;
}
/** Test a free key/route on entry WITHOUT generating (no quota spent where possible). */
export async function testFreeKey(id, key) {
  if (id === 'agnes') {
    const r = await fetch(cfg.agnesBase.replace(/\/+$/, '') + '/agnesapi?video_id=key-test-0000&model_name=' +
      encodeURIComponent(setting('gen_agnes_model') || 'agnes-video-2.5-flash'),
      { signal: AbortSignal.timeout(20000), headers: { Authorization: 'Bearer ' + key } })
      .catch(e => { throw new Error('Could not reach Agnes to test that key (' + e.message + ') — nothing was saved.'); });
    if (r.status === 401 || r.status === 403) throw new Error('Agnes did not accept that key (' + r.status + '). Check it and paste again — nothing was saved.');
    return 'Agnes key works ✓ (checked without generating). Video is currently $0 promotional price — if that ends, free-only mode will refuse rather than charge.';
  }
  if (id === 'bigmodel') {
    const r = await fetch(cfg.bigmodelBase.replace(/\/+$/, '') + '/async-result/key-test-0000',
      { signal: AbortSignal.timeout(20000), headers: { Authorization: 'Bearer ' + key } })
      .catch(e => { throw new Error('Could not reach BigModel to test that key (' + e.message + ') — nothing was saved.'); });
    if (r.status === 401 || r.status === 403) throw new Error('BigModel did not accept that key (' + r.status + '). Check it and paste again — nothing was saved.');
    return 'BigModel key works ✓ (checked without generating). CogVideoX-Flash is listed free; rate limits are unpublished.';
  }
  if (id === 'hf') {
    const r = await fetch(cfg.hfBase.replace(/\/+$/, '') + '/api/whoami-v2',
      { signal: AbortSignal.timeout(20000), headers: { Authorization: 'Bearer ' + key } })
      .catch(e => { throw new Error('Could not reach Hugging Face to test that token (' + e.message + ') — nothing was saved.'); });
    if (!r.ok) throw new Error('Hugging Face did not accept that token (' + r.status + '). Check it and paste again — nothing was saved.');
    const j = await r.json().catch(() => ({}));
    return 'Hugging Face token works ✓' + (j.name ? ' (account ' + j.name + ')' : '') + ' — Wan clips now use your free ZeroGPU daily quota.';
  }
  throw new Error('Unknown free video provider.');
}
/** Admin "Test free routes": reachability only — generates nothing, spends no quota. */
export async function testFreeRoutes() {
  const lines = [];
  for (const p of freeProviderStatus()) {
    if (!p.ready) { lines.push(p.id + ': not connected'); continue; }
    try {
      if (p.id === 'hfwan' || p.id === 'hfspace') {
        const space = p.id === 'hfwan' ? cfg.hfWanBase : String(setting('gen_hf_space_url')).replace(/\/+$/, '');
        const r = await fetch(space + '/gradio_api/queue/status', { signal: AbortSignal.timeout(20000),
          headers: secret('gen_hf_token') ? { Authorization: 'Bearer ' + secret('gen_hf_token') } : {} });
        lines.push(p.id + ': Space answered ' + r.status + ' (no clip made, no quota spent)');
      } else if (p.id === 'agnes') lines.push(p.id + ': ' + await testFreeKey('agnes', secret('gen_agnes_key')));
      else if (p.id === 'bigmodel') lines.push(p.id + ': ' + await testFreeKey('bigmodel', secret('gen_bigmodel_key')));
      else lines.push(p.id + ': enabled (browser/local — tested by making a video; login/credits checked then)');
    } catch (e) { lines.push(p.id + ': ' + plainErr(e)); }
  }
  return { ok: readyFreeProviders().length > 0, words: 'Free real-scene routes (nothing generated, $0):\n' + lines.join('\n') };
}
