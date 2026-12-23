// 1.1.46: REAL motion scenes (FLS, 2026-12-23: "the videos I want pls real seans").
// The 1.1.45 canvas animates still pictures — honest, but not real generated motion.
// Research (checked Dec 2026, provider pages): there is NO dependable free real-motion
// video API on regular tokens. Google video has no free tier (Veo preview ids retired
// 2026-10-22; Gemini Omni Flash is the Gemini-API successor, ~$0.07/s at 720p, paid tier
// only — an unbilled Gemini key answers limit 0). Cloudflare Workers AI has no usable
// video model; Pollinations video is alpha behind paid Pollen credits; Hugging Face free
// users get no Inference credits. Cheapest real clips: fal.ai Wan 2.2 Turbo $0.10/clip
// at 720p ($0.05 at 480p) and LTX distilled ~$0.02/s; Replicate Wan 2.2 fast ~$0.05/clip
// at 480p. Runway Gen-4 Turbo $0.05/s, Hailuo 2.3 ~$0.28/6s, Luma/Pika similar — all paid.
// So: named provider slots, keys sealed + tested on entry WITHOUT spending, approx cost
// shown before, YES confirmation before spending, max-clips cap, and canvas only as a
// plainly-labelled fallback — never passed off as real scenes.
import { all, get, run, now, setting, secret, audit, log } from './db.js';
import { cfg } from './config.js';
import * as aikeys from './aikeys.js';
import { freeOnly, readyFreeProviders, generateFreeClip, freeUnavailableWords, freeProviderStatus, FREE_LABEL } from './freevideo.js';
export { freeOnly, readyFreeProviders, freeUnavailableWords, freeProviderStatus };

export const REAL_PROVIDERS = ['fal', 'gemini', 'replicate', 'custom'];
export const scenesMode = () => ['real_first', 'real_only', 'canvas_only'].includes(setting('gen_video_scenes'))
  ? setting('gen_video_scenes') : 'real_first';
export const canvasFallbackAllowed = () => setting('gen_canvas_fallback') !== '0' && scenesMode() !== 'real_only';
export const realOrder = () => {
  const list = String(setting('gen_real_video_order') || 'fal,gemini,replicate,custom')
    .split(',').map(x => x.trim().toLowerCase()).filter(x => REAL_PROVIDERS.includes(x));
  return list.length ? [...new Set(list)] : [...REAL_PROVIDERS];
};
export const maxClips = () => Math.max(1, Math.min(8, Number(setting('gen_real_max_clips')) || 4));
export const clipSeconds = () => Math.max(3, Math.min(15, Number(setting('gen_real_clip_seconds')) || 5));
export const realResolution = () => ['480p', '720p', '1080p'].includes(setting('gen_real_resolution')) ? setting('gen_real_resolution') : '720p';
export const confirmBeforeSpend = () => setting('gen_real_confirm') !== '0';

export const modelFor = (id) => FREE_LABEL[id] ? FREE_LABEL[id] : id === 'fal' ? (setting('gen_fal_model') || 'fal-ai/wan/v2.2-a14b/text-to-video/turbo')
  : id === 'replicate' ? (setting('gen_replicate_model') || 'wan-video/wan-2.2-t2v-fast')
  : id === 'gemini' ? (setting('gen_gemini_video_model') || 'gemini-omni-1.2-flash')
  : (setting('gen_video_provider_model') || '');

/** Approx USD for ONE clip (list prices checked Dec 2026 — labelled approx everywhere). null = unknown. */
export function clipCost(id, seconds = clipSeconds(), resolution = realResolution()) {
  const v = clipCostRaw(id, seconds, resolution);
  return v == null ? null : Math.round(v * 1000) / 1000;
}
function clipCostRaw(id, seconds, resolution) {
  if (FREE_LABEL[id]) return 0;
  const m = modelFor(id).toLowerCase();
  if (id === 'fal') {
    if (m.includes('turbo')) return resolution === '480p' ? 0.05 : resolution === '720p' ? 0.10 : 0.10; // Wan turbo: flat per video
    if (m.includes('ltxv') || m.includes('ltx-video')) return 0.02 * seconds;                          // LTX distilled $0.02/s
    if (m.includes('ltx')) return Math.round(0.036 * seconds * 1000) / 1000;                           // LTX-2.3 ~$0.179/5s at 720p
    if (m.includes('wan')) return (resolution === '480p' ? 0.04 : 0.08) * seconds;                     // Wan A14B per video-second
    if (m.includes('kling')) return 0.07 * seconds;
    return 0.08 * seconds;
  }
  if (id === 'replicate') {
    if (m.includes('fast')) return resolution === '480p' ? 0.05 : 0.10;                                // Wan 2.2 fast flat-ish
    if (m.includes('wan')) return 0.10 * seconds;
    return 0.08 * seconds;
  }
  if (id === 'gemini') {
    if (m.includes('veo') && m.includes('lite')) return (resolution === '1080p' ? 0.08 : 0.05) * seconds;
    if (m.includes('veo') && m.includes('fast')) return (resolution === '1080p' ? 0.12 : 0.10) * seconds;
    if (m.includes('veo')) return 0.40 * seconds;
    return (resolution === '1080p' ? 0.104 : 0.07) * seconds;                                         // Gemini Omni Flash ~token-priced
  }
  const c = Number(setting('gen_custom_clip_cost'));
  return Number.isFinite(c) && c > 0 ? c : null;
}
export const money = (v) => v == null ? 'unknown (provider sets it)' : '$' + (v < 1 ? v.toFixed(2) : v.toFixed(2));

export function providerReady(id, userId = 0) {
  if (id === 'fal') return !!secret('gen_fal_key');
  if (id === 'replicate') return !!secret('gen_replicate_key');
  if (id === 'gemini') return aikeys.geminiVideoKeys(userId).length > 0;
  if (id === 'custom') return !!(setting('gen_video_provider_url') && secret('gen_video_provider_key'));
  return false;
}
export const readyPaidProviders = (userId = 0) => realOrder().filter(id => providerReady(id, userId));
/** Providers that may be used right now: free-only (default) = free routes ONLY, paid never offered. */
export const readyProviders = (userId = 0) => freeOnly() ? readyFreeProviders() : [...readyFreeProviders(), ...readyPaidProviders(userId)];

export function realProviderStatus(userId = 0) {
  const note = {
    fal: 'Cheapest good route: Wan 2.2 Turbo ≈ $0.10 per clip at 720p ($0.05 at 480p). Prepaid credits at fal.ai. Key tested on entry without spending.',
    gemini: 'Uses your existing Gemini key — but Google video has NO free tier: the Google project must have billing on (≈ $0.07/second at 720p for Gemini Omni; Veo Lite ≈ $0.05/second). An unbilled key answers “limit 0”.',
    replicate: 'Wan 2.2 fast ≈ $0.05 per clip at 480p. Prepaid credit at replicate.com. Key tested on entry without spending.',
    custom: 'Your own HTTPS endpoint: POST {model, prompt, duration_seconds, aspect_ratio, image?} with the key as Bearer; answer an MP4, a video_url, or a status_url to poll.',
  };
  const label = { fal: 'fal.ai (Wan / LTX / Kling)', gemini: 'Google Gemini video (Omni / Veo, existing Gemini key)', replicate: 'Replicate (Wan)', custom: 'Custom video endpoint' };
  return realOrder().map(id => ({
    id, label: label[id], ready: providerReady(id, userId), model: modelFor(id),
    approx_clip: money(clipCost(id)), note: note[id],
  }));
}
/** Plain words when no real-scene key can work — cheapest option named, canvas offered, never a flat refusal. */
export const noKeyWords = () => freeOnly() ? freeUnavailableWords() :
  'Real motion scenes need a paid video key — there is no free real-video route on the regular tokens (Google video has no free tier, and Cloudflare has no video model). ' +
  'The cheapest is fal.ai: about $0.10 per real clip at 720p (Wan 2.2 Turbo), so a 4-scene video is about $0.40. ' +
  'The admin adds the key in Settings → Image & video → Real motion scenes (tested on entry, nothing spent on the test), or turns on billing for the existing Gemini key (about $0.07 per second). ' +
  'Meanwhile I can make it right now on our own canvas — animated drawn scenes with captions, voiceover and music. That is not real motion, and I will say so on the video reply. Say “canvas” and I will make that one now.';

// ---------- key tests on entry (auth only — never spend) ----------
export async function testRealKey(id, key) {
  if (id === 'fal') {
    // status of a made-up request: a dead key answers 401/403; a live key gets past auth (404/422/200).
    const r = await fetch(`${cfg.falBase}/fal-ai/wan/requests/key-test-0000/status`, {
      signal: AbortSignal.timeout(20000), headers: { Authorization: 'Key ' + key },
    }).catch(e => { throw new Error('Could not reach fal.ai to test that key (' + e.message + ') — nothing was saved.'); });
    if (r.status === 401 || r.status === 403) throw new Error('fal.ai did not accept that key (' + r.status + '). Check it and paste again — nothing was saved.');
    return 'fal.ai key works ✓ (checked without spending). Real clips are about ' + money(clipCost('fal')) + ' each with the model below; make sure the fal account has credit.';
  }
  if (id === 'replicate') {
    const r = await fetch(cfg.replicateBase + '/account', {
      signal: AbortSignal.timeout(20000), headers: { Authorization: 'Bearer ' + key },
    }).catch(e => { throw new Error('Could not reach Replicate to test that key (' + e.message + ') — nothing was saved.'); });
    if (!r.ok) throw new Error('Replicate did not accept that key (' + r.status + '). Check it and paste again — nothing was saved.');
    const j = await r.json().catch(() => ({}));
    return 'Replicate key works ✓' + (j.username ? ' (account ' + j.username + ')' : '') + ' — checked without spending. Real clips are about ' + money(clipCost('replicate')) + ' each; make sure the account has credit.';
  }
  throw new Error('Unknown video provider.');
}

// ---------- clip download / validation ----------
const plainErr = (e) => String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 240);
function assertFetchable(url) {
  let u; try { u = new URL(url); } catch { throw new Error('provider sent a bad video address'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('provider sent a non-web video address');
  const host = u.hostname.toLowerCase();
  const priv = host === 'localhost' || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1' || host.endsWith('.local');
  if (priv && !cfg.testMode) throw new Error('provider sent a private video address — refused');
  return u.toString();
}
export function looksLikeVideo(buf) {
  if (!buf || buf.length < 1000) return false;
  if (buf.toString('ascii', 4, 8) === 'ftyp') return true;                       // MP4/MOV
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true; // WebM
  return false;
}
async function downloadVideo(url, headers = {}) {
  const r = await fetch(assertFetchable(url), { signal: AbortSignal.timeout(180000), headers });
  if (!r.ok) throw new Error('video file answered ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (!looksLikeVideo(buf)) throw new Error('provider sent something that is not a video file');
  return buf;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function pollUntil(fn, what) {
  const deadline = now() + cfg.realVideoTimeoutMs;
  for (;;) {
    const out = await fn();
    if (out) return out;
    if (now() > deadline) throw new Error(what + ' took too long (over ' + Math.round(cfg.realVideoTimeoutMs / 60000) + ' minutes)');
    await sleep(cfg.realVideoPollMs);
  }
}
const errText = async (r) => {
  const t = await r.text().catch(() => '');
  try { const j = JSON.parse(t); return String(j?.error?.message || j?.detail || j?.error || j?.message || t).slice(0, 200); }
  catch { return t.replace(/\s+/g, ' ').slice(0, 200); }
};

// ---------- fal.ai (queue API) ----------
async function falClip({ prompt, image, aspect, seconds }) {
  const key = secret('gen_fal_key');
  if (!key) throw new Error('no fal.ai key saved');
  const baseModel = modelFor('fal');
  const tryModel = async (model, withImage) => {
    const input = { prompt, aspect_ratio: aspect, resolution: realResolution() };
    if (/ltx/.test(model)) { input.num_frames = Math.round(seconds * 24) + 1; input.fps = 24; delete input.resolution; delete input.aspect_ratio; }
    if (withImage && image) input.image_url = 'data:' + (image.mime || 'image/png') + ';base64,' + image.data;
    const r = await fetch(`${cfg.falBase}/${model.replace(/^\/+/, '')}`, {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Key ' + key }, body: JSON.stringify(input),
    });
    if (!r.ok) throw Object.assign(new Error('fal.ai answered ' + r.status + ': ' + await errText(r)), { status: r.status });
    const j = await r.json().catch(() => ({}));
    if (j.video?.url) return downloadVideo(j.video.url);
    const statusUrl = j.status_url, responseUrl = j.response_url;
    if (!statusUrl || !responseUrl) throw new Error('fal.ai answered without a job to follow');
    return pollUntil(async () => {
      const s = await fetch(assertFetchable(statusUrl), { signal: AbortSignal.timeout(60000), headers: { Authorization: 'Key ' + key } });
      const sj = await s.json().catch(() => ({}));
      if (sj.status === 'COMPLETED') {
        const rr = await fetch(assertFetchable(responseUrl), { signal: AbortSignal.timeout(60000), headers: { Authorization: 'Key ' + key } });
        if (!rr.ok) throw new Error('fal.ai result answered ' + rr.status + ': ' + await errText(rr));
        const rj = await rr.json().catch(() => ({}));
        const url = rj.video?.url || rj.output?.video?.url || rj.data?.video?.url;
        if (!url) throw new Error('fal.ai finished without a video' + (rj.error ? ': ' + String(rj.error).slice(0, 140) : ''));
        return downloadVideo(url);
      }
      if (sj.status && !['IN_QUEUE', 'IN_PROGRESS'].includes(sj.status)) throw new Error('fal.ai job ended: ' + sj.status);
      return null;
    }, 'fal.ai');
  };
  // image-to-video where the model family supports it: swap text-to-video -> image-to-video;
  // a 4xx there (endpoint/schema) retries plain text-to-video before giving up on fal.
  if (image && baseModel.includes('text-to-video')) {
    try { return { buf: await tryModel(baseModel.replace('text-to-video', 'image-to-video'), true), model: baseModel.replace('text-to-video', 'image-to-video') }; }
    catch (e) { if (!(e.status >= 400 && e.status < 500)) throw e; log('gen', 'fal image-to-video refused, text-to-video instead:', plainErr(e)); }
  }
  return { buf: await tryModel(baseModel, false), model: baseModel };
}

// ---------- Replicate (predictions API) ----------
async function replicateClip({ prompt, image, aspect, seconds }) {
  const key = secret('gen_replicate_key');
  if (!key) throw new Error('no Replicate key saved');
  const baseModel = modelFor('replicate');
  const tryModel = async (model, withImage) => {
    const input = { prompt, aspect_ratio: aspect, resolution: realResolution(), num_frames: Math.round(seconds * 16) + 1, frames_per_second: 16 };
    if (withImage && image) input.image = 'data:' + (image.mime || 'image/png') + ';base64,' + image.data;
    const r = await fetch(`${cfg.replicateBase}/models/${model}/predictions`, {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify({ input }),
    });
    if (!r.ok) throw Object.assign(new Error('Replicate answered ' + r.status + ': ' + await errText(r)), { status: r.status });
    let j = await r.json().catch(() => ({}));
    const done = await pollUntil(async () => {
      if (j.status === 'succeeded') return j;
      if (['failed', 'canceled'].includes(j.status)) throw new Error('Replicate job ' + j.status + (j.error ? ': ' + String(j.error).slice(0, 140) : ''));
      const poll = j.urls?.get;
      if (!poll) throw new Error('Replicate answered without a job to follow');
      await sleep(cfg.realVideoPollMs);
      const s = await fetch(assertFetchable(poll), { signal: AbortSignal.timeout(60000), headers: { Authorization: 'Bearer ' + key } });
      if (!s.ok) throw new Error('Replicate status answered ' + s.status);
      j = await s.json().catch(() => ({}));
      return null;
    }, 'Replicate');
    const out = Array.isArray(done.output) ? done.output[0] : done.output;
    const url = typeof out === 'string' ? out : out?.url;
    if (!url) throw new Error('Replicate finished without a video');
    return downloadVideo(url);
  };
  if (image && /t2v|text-to-video/.test(baseModel)) {
    const i2v = baseModel.replace('t2v', 'i2v').replace('text-to-video', 'image-to-video');
    try { return { buf: await tryModel(i2v, true), model: i2v }; }
    catch (e) { if (!(e.status >= 400 && e.status < 500)) throw e; log('gen', 'replicate image-to-video refused, text-to-video instead:', plainErr(e)); }
  }
  return { buf: await tryModel(baseModel, false), model: baseModel };
}

// ---------- Google Gemini video (Omni Interactions API; Veo predictLongRunning if a veo-* model is set) ----------
async function geminiClip({ userId, prompt, image, aspect, seconds }) {
  const keys = aikeys.geminiVideoKeys(userId);
  if (!keys.length) throw new Error('no Gemini key');
  const model = modelFor('gemini');
  const base = (cfg.geminiBase || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  let last;
  for (const k of keys.slice(0, 2)) {
    try {
      const buf = /^veo-/i.test(model)
        ? await veoClip({ base, key: k.key, model, prompt, image, aspect, seconds })
        : await omniClip({ base, key: k.key, model, prompt, image, aspect, seconds });
      aikeys.markOk?.(k.id);
      return { buf, model };
    } catch (e) {
      last = e;
      if (/limit 0|free tier|billing/i.test(e.message)) break;   // every key on an unbilled project answers the same
    }
  }
  throw last || new Error('Gemini video could not make the clip');
}
const googleErr = async (r, what) => {
  const msg = await errText(r);
  if (r.status === 429 || /limit|quota|billing|free tier/i.test(msg))
    return new Error('Google video needs billing on that Google project (no free tier, limit 0): ' + msg.slice(0, 140));
  return new Error(what + ' answered ' + r.status + ': ' + msg.slice(0, 160));
};
async function omniClip({ base, key, model, prompt, image, aspect, seconds }) {
  const input = [{ type: 'text', text: prompt + ` (${seconds} seconds, ${aspect}, real motion, cinematic)` }];
  if (image) input.push({ type: 'image', data: image.data, mime_type: image.mime || 'image/png' });
  const post = (body) => fetch(base + '/interactions', {
    method: 'POST', signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body),
  });
  let r = await post({ model, input, response_modalities: ['video'] });
  if (!r.ok && image && r.status === 400) r = await post({ model, input: [input[0]], response_modalities: ['video'] }); // image shape refused: text-only
  if (!r.ok) throw await googleErr(r, 'Gemini video');
  let j = await r.json().catch(() => ({}));
  const extract = (x) => {
    for (const step of x.steps || []) for (const c of step.content || []) {
      if (c.data && /video/.test(c.mime_type || c.mimeType || 'video')) return Buffer.from(c.data, 'base64');
      if (c.uri && /^https?:/.test(c.uri)) return c.uri;
    }
    const part = (x.candidates?.[0]?.content?.parts || []).find(p => p.inlineData?.data);
    if (part) return Buffer.from(part.inlineData.data, 'base64');
    return null;
  };
  const found = await pollUntil(async () => {
    const got = extract(j);
    if (got) return got;
    if (j.status && ['failed', 'cancelled', 'canceled'].includes(String(j.status).toLowerCase()))
      throw new Error('Gemini video job ' + j.status + (j.error?.message ? ': ' + j.error.message.slice(0, 140) : ''));
    if (!j.id) throw new Error('Gemini video answered without a job or a video');
    await sleep(cfg.realVideoPollMs);
    const s = await fetch(`${base}/interactions/${encodeURIComponent(j.id)}`, {
      signal: AbortSignal.timeout(60000), headers: { 'x-goog-api-key': key },
    });
    if (!s.ok) throw await googleErr(s, 'Gemini video status');
    j = await s.json().catch(() => ({}));
    return null;
  }, 'Gemini video');
  const buf = Buffer.isBuffer(found) ? found : await downloadVideo(found, { 'x-goog-api-key': key });
  if (!looksLikeVideo(buf)) throw new Error('Gemini sent something that is not a video file');
  return buf;
}
async function veoClip({ base, key, model, prompt, image, aspect, seconds }) {
  const dur = [4, 6, 8].reduce((a, b) => Math.abs(b - seconds) < Math.abs(a - seconds) ? b : a, 8);
  const instance = { prompt };
  if (image) instance.image = { bytesBase64Encoded: image.data, mimeType: image.mime || 'image/png' };
  const r = await fetch(`${base}/models/${encodeURIComponent(model)}:predictLongRunning`, {
    method: 'POST', signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ instances: [instance], parameters: { aspectRatio: aspect === '1:1' ? '16:9' : aspect, durationSeconds: dur, resolution: realResolution() === '480p' ? '720p' : realResolution() } }),
  });
  if (!r.ok) throw await googleErr(r, 'Veo');
  let j = await r.json().catch(() => ({}));
  if (!j.name) throw new Error('Veo answered without a job to follow');
  const op = await pollUntil(async () => {
    if (j.done) return j;
    await sleep(cfg.realVideoPollMs);
    const s = await fetch(`${base}/${j.name.replace(/^\/+/, '')}`, { signal: AbortSignal.timeout(60000), headers: { 'x-goog-api-key': key } });
    if (!s.ok) throw await googleErr(s, 'Veo status');
    j = await s.json().catch(() => ({}));
    if (j.error) throw new Error('Veo job failed: ' + String(j.error.message || '').slice(0, 160));
    return null;
  }, 'Veo');
  const sample = op.response?.generateVideoResponse?.generatedSamples?.[0]
    || op.response?.generatedVideos?.[0] || op.result?.generated_videos?.[0];
  const uri = sample?.video?.uri || sample?.video?.url;
  if (sample?.video?.bytesBase64Encoded) {
    const buf = Buffer.from(sample.video.bytesBase64Encoded, 'base64');
    if (!looksLikeVideo(buf)) throw new Error('Veo sent something that is not a video file');
    return buf;
  }
  if (!uri) throw new Error('Veo finished without a video' + (op.response?.generateVideoResponse?.raiMediaFilteredReasons?.length ? ' (safety filter)' : ''));
  return downloadVideo(uri, { 'x-goog-api-key': key });
}

// ---------- custom endpoint (1.1.45 slot, now per scene) ----------
async function customClip({ prompt, image, aspect, seconds }) {
  const url = setting('gen_video_provider_url'), key = secret('gen_video_provider_key');
  if (!url || !key) throw new Error('no custom video endpoint saved');
  const post = (u, body) => fetch(u, {
    method: 'POST', signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body),
  });
  let r = await post(url, {
    model: modelFor('custom') || undefined, prompt, duration_seconds: seconds, aspect_ratio: aspect,
    ...(image ? { image: 'data:' + (image.mime || 'image/png') + ';base64,' + image.data } : {}),
  });
  const found = await pollUntil(async () => {
    const ct = r.headers.get('content-type') || '';
    if (r.ok && ct.includes('video')) return Buffer.from(await r.arrayBuffer());
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('custom video provider answered ' + r.status + ': ' + JSON.stringify(j).slice(0, 160));
    const direct = j.video_url || j.url || j.output?.[0] || j.data?.[0]?.url || j.video?.url;
    if (direct) return downloadVideo(direct);
    const poll = j.status_url || j.poll_url;
    if (!poll) throw new Error('custom video provider answered without a video');
    await sleep(cfg.realVideoPollMs);
    r = await fetch(assertFetchable(poll), { signal: AbortSignal.timeout(60000), headers: { Authorization: 'Bearer ' + key } });
    return null;
  }, 'custom video provider');
  if (!looksLikeVideo(found)) throw new Error('custom video provider sent something that is not a video file');
  return { buf: found, model: modelFor('custom') };
}

const CLIP = { fal: falClip, replicate: replicateClip, gemini: geminiClip, custom: customClip };
/** One real-motion clip, trying the admin's provider order. Throws with every route named. */
export async function generateRealClip({ userId = 0, prompt, image = null, aspect = '16:9', seconds = clipSeconds(), onStage = null, only = null }) {
  // 1.1.47 free-only: paid CLIP routes below are unreachable; only free routes run.
  if (freeOnly() || (only && FREE_LABEL[only]))
    return generateFreeClip({ userId, prompt, image, aspect, seconds, onStage, only: only && FREE_LABEL[only] ? only : null });
  const order = only ? [only] : readyPaidProviders(userId);
  if (!only && readyFreeProviders().length) {
    try { return await generateFreeClip({ userId, prompt, image, aspect, seconds, onStage }); }
    catch (e) { if (!order.length) throw e; log('gen', 'free routes failed, paid allowed (free-only off):', plainErr(e)); }
  }
  if (!order.length) { const e = new Error(noKeyWords()); e.noRealKey = true; throw e; }
  const tries = [];
  for (const id of order) {
    if (onStage) onStage('filming real scene (' + id + ')', id);
    try {
      const out = await CLIP[id]({ userId, prompt, image, aspect, seconds });
      audit('gen', 'real_clip.done', `${id} ${out.model || ''} ${out.buf.length}b approx ${money(clipCost(id, seconds))}`);
      return { ...out, provider: id, approx_cost: clipCost(id, seconds), tries };
    } catch (e) {
      tries.push({ provider: id, error: plainErr(e) });
      log('gen', 'real clip route', id, 'failed:', plainErr(e));
    }
  }
  const err = new Error('Every real-scene route I have failed: ' + tries.map(t => t.provider + ' — ' + t.error).join('; '));
  err.tries = tries;
  throw err;
}
/** Approx total for a plan, from the first ready provider (the one tried first). */
export function estimatePlan(userId, clips, seconds = clipSeconds()) {
  if (freeOnly()) {
    const free = readyFreeProviders();
    return free.length ? { provider: free[0], model: FREE_LABEL[free[0]], clips, per_clip: 0, total: 0, free: true } : null;
  }
  const ready = readyPaidProviders(userId);
  if (!ready.length) return null;
  const per = clipCost(ready[0], seconds);
  return { provider: ready[0], model: modelFor(ready[0]), clips, per_clip: per, total: per == null ? null : Math.round(per * clips * 100) / 100 };
}

// ---------- YES-before-spend pending plan (server-side, like Google actions) ----------
let pendingReady = false;
function ensurePending() {
  if (pendingReady) return; pendingReady = true;
  run(`CREATE TABLE IF NOT EXISTS gen_video_pending (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    plan TEXT, provider TEXT, approx_total REAL, status TEXT, channel TEXT, chat_id INTEGER, created INTEGER, expires INTEGER,
    ss_account_id INTEGER, ss_to_phone TEXT, ss_from_number TEXT)`);
  const cols = all('PRAGMA table_info(gen_video_pending)').map(c => c.name);
  for (const [c, t] of [['ss_account_id', 'INTEGER'], ['ss_to_phone', 'TEXT'], ['ss_from_number', 'TEXT']])
    if (!cols.includes(c)) run(`ALTER TABLE gen_video_pending ADD COLUMN ${c} ${t}`);
}
export function requestSpendConfirmation(user, plan, estimate, channel = 'text', chatId = null, ss = null) {
  ensurePending();
  run("UPDATE gen_video_pending SET status='cancelled' WHERE user_id=? AND status='pending_confirmation'", user.id);
  const r = run(`INSERT INTO gen_video_pending(user_id, plan, provider, approx_total, status, channel, chat_id, created, expires, ss_account_id, ss_to_phone, ss_from_number)
    VALUES(?,?,?,?, 'pending_confirmation', ?, ?, ?, ?, ?, ?, ?)`,
    user.id, JSON.stringify(plan), estimate.provider, estimate.total, channel, chatId, now(), now() + 30 * 60000,
    ss ? Number(ss.accountId ?? ss.ownerId ?? 0) : null, ss?.toPhone || null, ss?.fromNumber || null);
  const p = get('SELECT * FROM gen_video_pending WHERE id=?', Number(r.lastInsertRowid));
  audit('assistant', 'gen.spend_confirmation_asked',
    `#${p.id} user ${user.id}: ${estimate.clips} real clip(s) via ${estimate.provider} approx ${money(estimate.total)}`);
  return p;
}
export const spendQuestion = (plan, estimate) =>
  `Real motion scenes cost money, so I ask first:\n• Video: “${plan.title}”\n• ${estimate.clips} real scene clip(s) via ${estimate.provider} (${estimate.model})\n• Approx cost: ${money(estimate.total)}${estimate.per_clip != null ? ` (about ${money(estimate.per_clip)} a clip)` : ''} — charged to the admin's ${estimate.provider} account, approx only\n\nReply YES VIDEO to make it, or NO to cancel. Nothing is spent until you reply YES. (Say “canvas” instead for the free animated-stills version.)`;
export function pendingSpendFor(userId) {
  ensurePending();
  run("UPDATE gen_video_pending SET status='expired' WHERE status='pending_confirmation' AND expires<?", now());
  return get("SELECT * FROM gen_video_pending WHERE user_id=? AND status='pending_confirmation' ORDER BY id DESC LIMIT 1", Number(userId)) || null;
}
export function decideSpend(user, yes) {
  const p = pendingSpendFor(user.id);
  if (!p) return null;
  run('UPDATE gen_video_pending SET status=? WHERE id=?', yes ? 'confirmed' : 'cancelled', p.id);
  audit('user#' + user.id, yes ? 'gen.spend_confirmed' : 'gen.spend_cancelled',
    `#${p.id}: ${p.provider} approx ${money(p.approx_total)}`);
  return get('SELECT * FROM gen_video_pending WHERE id=?', p.id);
}
