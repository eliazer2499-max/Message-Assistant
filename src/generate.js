// 1.1.45: image generator + voiceover routes (FLS: "make a image generator and a video
// generator... add our own canvas and our own system so it should be possible to use the
// regular API tokens and create videos" + voiceovers may use external platforms/API keys).
//
// What the regular tokens can really do (checked Dec 2026):
//  - Cloudflare Workers AI (his existing token): pictures, 10,000 free Neurons/day per
//    account, resets 00:00 UTC. The dependable free picture route. No video model there.
//  - Gemini image model (gemini-2.5-flash-image): same Gemini key, but Google's free tier
//    for image models is "Not available" — an unbilled key answers limit 0 / 429. A billed
//    key works, and it can also EDIT a sent picture. Tried in the chain, never promised free.
//  - OpenAI-compatible keys ticked "Pictures": /images/generations (or chat pictures).
//  - Pollinations classic: no key, ~1 picture/45s per address, 768px area, small logo.
//    Last-resort fallback only, admin can switch it off.
//  - True AI video (Veo etc.) has no free tier on regular tokens, so video is our own
//    canvas (canvas.js); an optional paid AI-video provider slot can be added by the admin.
//  - Voiceover: external keys first when the admin adds them (ElevenLabs, OpenAI TTS —
//    tested on entry), then Gemini TTS (gemini-3.8-flash-tts, free tier, best Hebrew/Yiddish),
//    Cloudflare Aura (English/Spanish), Groq Orpheus (English), local ffmpeg flite, else
//    captions + music only — said plainly, never silent.
import { all, get, run, now, setting, setSetting, secret, setSecret, audit, log } from './db.js';
import { cfg } from './config.js';
import * as aikeys from './aikeys.js';
import { cfGenerate, cfPlan, cfModelsFor, cfAddUsage, cfCost, cfBase, CF_AUTO } from './cloudflare.js';
import { realProviderStatus, testRealKey, scenesMode, realOrder, maxClips, clipSeconds, confirmBeforeSpend, money, freeOnly, freeProviderStatus } from './realvideo.js';
import { testFreeKey, testFreeRoutes, freeOrder } from './freevideo.js';
import { yiddishEnabled, yiddishReady, yiddishStatus, speakYiddish, looksYiddish } from './yiddishvoice.js'; // 1.1.53 Avremi Yiddish voice
export { testFreeRoutes };   // 1.1.46 real motion scenes

export const imageEnabled = () => setting('gen_image_enabled') !== '0';
export const videoEnabled = () => setting('gen_video_enabled') !== '0';
export const providerOrder = () => String(setting('gen_provider_order') || 'cloudflare,gemini,openai,pollinations')
  .split(',').map(x => x.trim().toLowerCase()).filter(x => ['cloudflare', 'gemini', 'openai', 'pollinations'].includes(x));
export const ttsOrder = () => String(setting('gen_tts_order') || 'elevenlabs,openai,gemini,cloudflare,groq,local')
  .split(',').map(x => x.trim().toLowerCase()).filter(x => ['yiddish', 'elevenlabs', 'openai', 'gemini', 'cloudflare', 'groq', 'local'].includes(x));

// ---------- generation jobs (monitor + counts) ----------
let jobsReady = false;
function ensureJobs() {
  if (jobsReady) return; jobsReady = true;
  run(`CREATE TABLE IF NOT EXISTS gen_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, kind TEXT,
    status TEXT, stage TEXT, provider TEXT, detail TEXT, created INTEGER, updated INTEGER)`);
  const cols = all('PRAGMA table_info(gen_jobs)').map(c => c.name);   // 1.1.46: real-scene clips + approx cost
  if (!cols.includes('clips')) run('ALTER TABLE gen_jobs ADD COLUMN clips INTEGER DEFAULT 0');
  if (!cols.includes('approx_cost')) run('ALTER TABLE gen_jobs ADD COLUMN approx_cost REAL');
}
export function startJob(userId, kind) {
  ensureJobs();
  const r = run('INSERT INTO gen_jobs(user_id,kind,status,stage,created,updated) VALUES(?,?,?,?,?,?)',
    Number(userId) || 0, kind, 'working', 'starting', now(), now());
  return Number(r.lastInsertRowid);
}
export function jobStage(id, stage, provider = '') {
  if (!id) return; ensureJobs();
  run('UPDATE gen_jobs SET stage=?, provider=CASE WHEN ?<>\'\' THEN ? ELSE provider END, updated=? WHERE id=?',
    String(stage).slice(0, 120), provider, provider, now(), id);
}
export function finishJob(id, ok, detail = '', provider = '', extra = {}) {
  if (!id) return; ensureJobs();
  run(`UPDATE gen_jobs SET status=?, stage=?, detail=?, provider=CASE WHEN ?<>'' THEN ? ELSE provider END,
    clips=?, approx_cost=?, updated=? WHERE id=?`,
    ok ? 'done' : 'failed', ok ? 'done' : 'failed', String(detail).slice(0, 300), provider, provider,
    Number(extra.clips) || 0, extra.approx_cost == null ? null : Number(extra.approx_cost), now(), id);
}
export function genSummary() {
  ensureJobs();
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const today = all('SELECT kind,status,COUNT(*) n FROM gen_jobs WHERE created>=? GROUP BY kind,status', dayStart.getTime());
  const count = (kind, status) => (today.find(r => r.kind === kind && r.status === status) || {}).n || 0;
  const active = all(`SELECT g.id,g.kind,g.stage,g.provider,g.created,u.name,u.phone FROM gen_jobs g
    LEFT JOIN users u ON u.id=g.user_id WHERE g.status='working' AND g.updated>? ORDER BY g.id DESC LIMIT 10`, now() - 15 * 60000);
  const recent = all(`SELECT g.id,g.kind,g.status,g.provider,g.detail,g.created,u.name,u.phone FROM gen_jobs g
    LEFT JOIN users u ON u.id=g.user_id WHERE g.status<>'working' ORDER BY g.id DESC LIMIT 8`);
  const realToday = get(`SELECT COALESCE(SUM(clips),0) clips, COALESCE(SUM(approx_cost),0) cost FROM gen_jobs
    WHERE created>=? AND kind='video' AND status='done'`, dayStart.getTime()) || {};
  return {
    image_enabled: imageEnabled(), video_enabled: videoEnabled(), order: providerOrder(),
    scenes_mode: scenesMode(), real_order: realOrder(), real_providers: realProviderStatus(),
    free_only: freeOnly(), free_order: freeOrder(), free_providers: freeProviderStatus(),
    today: { images: count('image', 'done'), videos: count('video', 'done'), failed: count('image', 'failed') + count('video', 'failed'),
      real_clips: Number(realToday.clips) || 0, approx_cost: Math.round((Number(realToday.cost) || 0) * 100) / 100,
      approx_cost_words: money(Math.round((Number(realToday.cost) || 0) * 100) / 100) },
    active: active.map(r => ({ id: r.id, kind: r.kind, stage: r.stage, provider: r.provider || '', who: r.name || r.phone || '', seconds: Math.round((now() - r.created) / 1000) })),
    recent: recent.map(r => ({ id: r.id, kind: r.kind, status: r.status, provider: r.provider || '', detail: r.detail || '', who: r.name || r.phone || '', at: r.created })),
    providers: providerStatus(),
  };
}

// ---------- provider status (admin + monitor) ----------
export function providerStatus(userId = 0) {
  const cf = aikeys.otherPictureKeys(userId).filter(k => k.kind === 'cloudflare');
  const oa = aikeys.otherPictureKeys(userId).filter(k => k.kind !== 'cloudflare');
  const gem = aikeys.geminiKeys(userId);
  return [
    { id: 'cloudflare', label: 'Cloudflare Workers AI (free daily pictures)', ready: cf.length > 0,
      note: cf.length ? cf.map(k => k.name).join(', ') + ' — 10,000 free Neurons/day per account' : 'No Cloudflare key ticked “Pictures” yet (Brain → AI keys).' },
    { id: 'gemini', label: 'Gemini image model (same Gemini key; needs billing)', ready: gem.length > 0,
      note: gem.length ? setting('gen_image_model') + ' — Google gives image models no free tier, so an unbilled key answers “limit 0”. Can also edit a sent picture.' : 'No Gemini key yet.' },
    { id: 'openai', label: 'OpenAI-compatible picture keys', ready: oa.length > 0,
      note: oa.length ? oa.map(k => k.name).join(', ') : 'No other key ticked “Pictures” yet.' },
    { id: 'pollinations', label: 'Pollinations (free, no key, slow)', ready: setting('gen_pollinations') !== '0',
      note: setting('gen_pollinations') !== '0' ? 'Last-resort fallback: about 1 picture per 45 seconds, smaller, small logo.' : 'Switched off.' },
  ];
}
export function ttsStatus() {
  const yv = yiddishStatus();
  return [
    { id: 'yiddish', label: 'Yiddish voice — Avremi (free/local, this server)', ready: yv.state === 'ready' && yv.enabled, note: yv.words + ' Used for Yiddish narration/recordings.' },
    { id: 'elevenlabs', label: 'ElevenLabs (external key)', ready: !!secret('gen_elevenlabs_key'), note: secret('gen_elevenlabs_key') ? 'Key saved (sealed).' : 'No key saved.' },
    { id: 'openai', label: 'OpenAI TTS (external key)', ready: !!secret('gen_openai_tts_key'), note: secret('gen_openai_tts_key') ? 'Key saved (sealed).' : 'No key saved.' },
    { id: 'gemini', label: 'Gemini voice (regular Gemini key, free tier)', ready: aikeys.geminiKeys().length > 0, note: 'gemini-3.8-flash-tts, voice ' + (setting('gen_tts_voice') || 'Kore') + '. Best for Hebrew/Yiddish.' },
    { id: 'cloudflare', label: 'Cloudflare Aura voice (English/Spanish)', ready: aikeys.otherPictureKeys().some(k => k.kind === 'cloudflare'), note: 'Uses the free daily Neurons.' },
    { id: 'local', label: 'Local voice on this server (ffmpeg flite, English)', ready: true, note: 'Robotic but always there when ffmpeg has it; captions + music if not.' },
  ];
}
export const videoProviderReady = () => !!(setting('gen_video_provider_url') && secret('gen_video_provider_key'));

// ---------- image generation ----------
export const ASPECTS = { '1:1': [1024, 1024], '16:9': [1280, 720], '9:16': [720, 1280], '4:3': [1152, 864], '3:4': [864, 1152] };
const sniff = (buf) => {
  if (!buf || buf.length < 100) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return '';
};
const plainErr = (e) => String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 220);

async function viaCloudflare({ userId, prompt }) {
  const keys = aikeys.otherPictureKeys(userId).filter(k => k.kind === 'cloudflare');
  if (!keys.length) throw new Error('no Cloudflare picture key');
  let last;
  for (const k of keys) {
    const models = k.model === CF_AUTO
      ? cfPlan({ quality: 'auto', available: await cfModelsFor({ keyId: k.id, accountId: k.base_url, token: k.key }).catch(() => []) })
      : [k.model];
    for (const model of models.slice(0, 3)) {
      try {
        const buf = await cfGenerate({ accountId: k.base_url, token: k.key, model, prompt });
        if (!sniff(buf)) throw new Error('Cloudflare answered without a picture');
        cfAddUsage(k.id, cfCost(model));
        aikeys.markOk(k.id);
        return { buf, mime: sniff(buf), provider: 'cloudflare', model, keyName: k.name };
      } catch (e) { last = e; }
    }
  }
  throw last || new Error('Cloudflare could not make the picture');
}

async function viaGemini({ userId, prompt, editImage }) {
  const keys = aikeys.geminiKeys(userId);
  if (!keys.length) throw new Error('no Gemini key');
  const model = setting('gen_image_model') || 'gemini-2.5-flash-image';
  const base = (cfg.geminiBase || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  let last;
  for (const k of keys.slice(0, 3)) {
    try {
      const parts = [{ text: prompt }];
      if (editImage && editImage.data) parts.push({ inlineData: { mimeType: editImage.mime || 'image/jpeg', data: editImage.data } });
      const r = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', signal: AbortSignal.timeout(120000),
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k.key },
        body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        const msg = j?.error?.message || ('HTTP ' + r.status);
        if (r.status === 429 || /limit|quota/i.test(msg)) throw new Error('Gemini image needs a billed key (free tier limit is 0): ' + msg.slice(0, 120));
        throw new Error('Gemini: ' + msg.slice(0, 160));
      }
      const out = (j.candidates?.[0]?.content?.parts || []).find(p => p.inlineData && p.inlineData.data);
      if (!out) throw new Error('Gemini answered without a picture' + (j.candidates?.[0]?.finishReason ? ' (' + j.candidates[0].finishReason + ')' : ''));
      const buf = Buffer.from(out.inlineData.data, 'base64');
      aikeys.markOk(k.id);
      return { buf, mime: out.inlineData.mimeType || sniff(buf) || 'image/png', provider: 'gemini', model, keyName: k.name };
    } catch (e) { last = e; if (/billed key/.test(e.message)) break; }
  }
  throw last || new Error('Gemini could not make the picture');
}

async function viaOpenAi({ userId, prompt, aspect }) {
  const keys = aikeys.otherPictureKeys(userId).filter(k => k.kind !== 'cloudflare');
  if (!keys.length) throw new Error('no OpenAI-compatible picture key');
  const [w, h] = ASPECTS[aspect] || ASPECTS['1:1'];
  let last;
  for (const k of keys.slice(0, 3)) {
    try {
      const base = String(k.base_url || '').replace(/\/+$/, '');
      if (k.pictures_via === 'chat') {
        const r = await fetch(base + '/chat/completions', {
          method: 'POST', signal: AbortSignal.timeout(120000),
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + k.key },
          body: JSON.stringify({ model: k.model, messages: [{ role: 'user', content: prompt }], modalities: ['image', 'text'] }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((j?.error?.message || 'HTTP ' + r.status).slice(0, 160));
        const img = j.choices?.[0]?.message?.images?.[0]?.image_url?.url || '';
        const m = /^data:([^;]+);base64,(.+)$/.exec(img);
        if (!m) throw new Error('that key answered without a picture');
        const buf = Buffer.from(m[2], 'base64');
        aikeys.markOk(k.id);
        return { buf, mime: m[1], provider: 'openai', model: k.model, keyName: k.name };
      }
      const r = await fetch(base + '/images/generations', {
        method: 'POST', signal: AbortSignal.timeout(120000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + k.key },
        body: JSON.stringify({ model: k.model, prompt, n: 1, size: `${w}x${h}` }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j?.error?.message || 'HTTP ' + r.status).slice(0, 160));
      const d = j.data?.[0] || {};
      if (d.b64_json) { const buf = Buffer.from(d.b64_json, 'base64'); aikeys.markOk(k.id); return { buf, mime: sniff(buf) || 'image/png', provider: 'openai', model: k.model, keyName: k.name }; }
      if (d.url) {
        const ir = await fetch(d.url, { signal: AbortSignal.timeout(60000) });
        if (!ir.ok) throw new Error('picture address answered ' + ir.status);
        const buf = Buffer.from(await ir.arrayBuffer());
        if (!sniff(buf)) throw new Error('that key sent something that is not a picture');
        aikeys.markOk(k.id);
        return { buf, mime: sniff(buf), provider: 'openai', model: k.model, keyName: k.name };
      }
      throw new Error('that key answered without a picture');
    } catch (e) { last = e; }
  }
  throw last || new Error('picture key could not make the picture');
}

async function viaPollinations({ prompt, aspect }) {
  if (setting('gen_pollinations') === '0') throw new Error('free fallback switched off');
  const [w, h] = ASPECTS[aspect] || ASPECTS['1:1'];
  const scale = Math.min(1, 768 / Math.max(w, h));
  const url = `${cfg.pollinationsBase}/prompt/${encodeURIComponent(prompt.slice(0, 900))}?width=${Math.round(w * scale)}&height=${Math.round(h * scale)}&seed=${Math.floor(Math.random() * 1e9)}&nologo=true`;
  const r = await fetch(url, { signal: AbortSignal.timeout(90000), headers: { 'User-Agent': 'MessageAssistant/1.1.45' } });
  if (!r.ok) throw new Error('free picture service answered ' + r.status + (r.status === 429 ? ' (its free lane is busy — about one picture per 45 seconds)' : ''));
  const buf = Buffer.from(await r.arrayBuffer());
  if (!sniff(buf)) throw new Error('free picture service did not send a picture');
  return { buf, mime: sniff(buf), provider: 'pollinations', model: 'pollinations-classic', keyName: '' };
}

const ROUTES = { cloudflare: viaCloudflare, gemini: viaGemini, openai: viaOpenAi, pollinations: viaPollinations };

/** Make one picture, trying the admin's provider order. Edit needs Gemini (or a chat-picture key). */
export async function generateImage({ userId = 0, prompt, aspect = '1:1', editImage = null, onStage = null, freeOnlyVideo = false }) {
  const clean = String(prompt || '').trim().slice(0, 4000);
  if (!clean) throw new Error('Tell me what picture to make.');
  let order = providerOrder();
  if (freeOnlyVideo) order = order.filter(x => ['cloudflare', 'pollinations'].includes(x)); // 1.1.47: no billed Gemini/OpenAI pictures inside a free video
  if (editImage) order = [...order.filter(x => x === 'gemini' || x === 'openai'), ...order.filter(x => x !== 'gemini' && x !== 'openai')];
  const tries = [];
  for (const id of order) {
    if (onStage) onStage('making picture (' + id + ')', id);
    try {
      const out = await ROUTES[id]({ userId, prompt: clean, aspect, editImage });
      audit('gen', 'image.done', `${id} ${out.model || ''} ${out.buf.length}b`);
      return { ...out, tries };
    } catch (e) {
      tries.push({ provider: id, error: plainErr(e) });
      log('gen', 'image route', id, 'failed:', plainErr(e));
    }
  }
  audit('gen', 'image.failed', tries.map(t => t.provider + ': ' + t.error).join(' | ').slice(0, 400));
  const err = new Error('I tried every picture route I have and none could make it right now. ' +
    tries.map(t => t.provider + ' — ' + t.error).join('; ') +
    '. A Cloudflare key ticked “Pictures” (Brain → AI keys) gives free pictures every day; try again in a few minutes too.');
  err.tries = tries;
  throw err;
}

// ---------- voiceover (external keys first, then free/local) ----------
async function ttsElevenLabs(text) {
  const key = secret('gen_elevenlabs_key');
  if (!key) throw new Error('no ElevenLabs key saved');
  const voice = setting('gen_elevenlabs_voice') || '21m00Tcm4TlvDq8ikWAM';   // Rachel (default voice)
  const r = await fetch(`${cfg.elevenlabsBase}/v1/text-to-speech/${encodeURIComponent(voice)}`, {
    method: 'POST', signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json', 'xi-api-key': key, Accept: 'audio/mpeg' },
    body: JSON.stringify({ text: text.slice(0, 5000), model_id: setting('gen_elevenlabs_model') || 'eleven_multilingual_v2' }),
  });
  if (!r.ok) throw new Error('ElevenLabs answered ' + r.status + ': ' + (await r.text()).slice(0, 140));
  return { buf: Buffer.from(await r.arrayBuffer()), ext: 'mp3', provider: 'elevenlabs' };
}
async function ttsOpenAi(text) {
  const key = secret('gen_openai_tts_key');
  if (!key) throw new Error('no OpenAI TTS key saved');
  const r = await fetch(cfg.openaiTtsBase + '/audio/speech', {
    method: 'POST', signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ model: setting('gen_openai_tts_model') || 'gpt-4o-mini-tts', voice: setting('gen_openai_tts_voice') || 'alloy', input: text.slice(0, 4000), response_format: 'mp3' }),
  });
  if (!r.ok) throw new Error('OpenAI TTS answered ' + r.status + ': ' + (await r.text()).slice(0, 140));
  return { buf: Buffer.from(await r.arrayBuffer()), ext: 'mp3', provider: 'openai-tts' };
}
async function ttsGemini(text, userId) {
  const keys = aikeys.geminiKeys(userId);
  if (!keys.length) throw new Error('no Gemini key');
  const base = (cfg.geminiBase || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  let last;
  for (const k of keys.slice(0, 2)) {
    try {
      const r = await fetch(`${base}/models/gemini-3.8-flash-tts:generateContent`, {
        method: 'POST', signal: AbortSignal.timeout(90000),
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k.key },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'Say this warmly and clearly, like a friendly narrator: ' + text.slice(0, 6000) }] }],
          generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: setting('gen_tts_voice') || 'Kore' } } } },
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error('Gemini voice: ' + (j?.error?.message || 'HTTP ' + r.status).slice(0, 140));
      const part = (j.candidates?.[0]?.content?.parts || []).find(p => p.inlineData && p.inlineData.data);
      if (!part) throw new Error('Gemini voice answered without audio');
      const buf = Buffer.from(part.inlineData.data, 'base64');
      const mime = part.inlineData.mimeType || '';
      if (buf.toString('ascii', 0, 4) === 'RIFF') return { buf, ext: 'wav', provider: 'gemini-tts' };
      const rate = Number((/rate=(\d+)/.exec(mime) || [])[1]) || 24000;   // raw PCM needs its rate kept
      return { buf, ext: 'pcm', rate, provider: 'gemini-tts' };
    } catch (e) { last = e; }
  }
  throw last;
}
async function ttsCloudflare(text, userId) {
  const k = aikeys.otherPictureKeys(userId).find(x => x.kind === 'cloudflare');
  if (!k) throw new Error('no Cloudflare key');
  const r = await fetch(`${cfBase()}/accounts/${k.base_url}/ai/run/@cf/deepgram/aura-1`, {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + k.key },
    body: JSON.stringify({ text: text.slice(0, 2000), speaker: 'luna' }),
  });
  if (!r.ok) throw new Error('Cloudflare voice answered ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  cfAddUsage(k.id, Math.ceil(text.length * 1.364));   // aura-1: ~1,364 Neurons / 1k chars
  return { buf, ext: 'mp3', provider: 'cloudflare-aura' };
}
async function ttsGroq(text, userId) {
  const keys = aikeys.groqKeys(userId);
  if (!keys.length) throw new Error('no Groq key');
  const k = keys[0];
  const chunks = [];
  let rest = text;
  while (rest.length) {   // Orpheus takes at most 200 characters a request
    let cut = rest.slice(0, 200);
    if (rest.length > 200) { const at = cut.lastIndexOf('. '); if (at > 60) cut = cut.slice(0, at + 1); }
    chunks.push(cut.trim()); rest = rest.slice(cut.length).trim();
    if (chunks.length > 12) break;
  }
  const bufs = [];
  for (const c of chunks) {
    const r = await fetch(k.base_url + '/audio/speech', {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + k.key },
      body: JSON.stringify({ model: 'canopylabs/orpheus-v1-english', voice: 'hannah', input: c, response_format: 'wav' }),
    });
    if (!r.ok) throw new Error('Groq voice answered ' + r.status + ' (its model terms may need accepting in the Groq console)');
    bufs.push(Buffer.from(await r.arrayBuffer()));
  }
  return { parts: bufs, ext: 'wav', provider: 'groq-orpheus' };
}
/** One narration track for the whole video (one request keeps the voice steady). */
export async function voiceover(text, userId = 0, onStage = null, freeOnlyVideo = false) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const tries = [];
  // 1.1.53: Yiddish narration goes to Avremi first (free/local, also inside a
  // free-only video); other languages never touch it. Not ready = skipped
  // plainly in tries (a video never waits on the 63 MB first download).
  let order = ttsOrder().filter(x => !freeOnlyVideo || ['yiddish', 'gemini', 'cloudflare', 'groq', 'local'].includes(x)); // 1.1.47: no paid ElevenLabs/OpenAI voice inside a free video
  if (looksYiddish(clean) && yiddishEnabled()) order = ['yiddish', ...order.filter(x => x !== 'yiddish')];
  else order = order.filter(x => x !== 'yiddish');
  for (const id of order) {
    if (id === 'local') continue;   // local flite is rendered by canvas.js (needs ffmpeg anyway)
    if (onStage) onStage('recording voiceover (' + id + ')', id);
    try {
      if (id === 'yiddish') {
        if (!yiddishReady()) throw new Error('Yiddish voice not downloaded yet (Settings → Image & video → Yiddish voice → Download)');
        const out = await speakYiddish(clean);
        audit('gen', 'voice.done', out.provider + ' ' + clean.length + ' chars');
        return { ...out, tries };
      }
      const fn = { elevenlabs: ttsElevenLabs, openai: ttsOpenAi, gemini: ttsGemini, cloudflare: ttsCloudflare, groq: ttsGroq }[id];
      const out = await fn(clean, userId);
      audit('gen', 'voice.done', out.provider + ' ' + clean.length + ' chars');
      return { ...out, tries };
    } catch (e) { tries.push({ provider: id, error: plainErr(e) }); log('gen', 'voice route', id, 'failed:', plainErr(e)); }
  }
  return { local: true, tries };   // canvas tries local flite, else captions + music, said plainly
}

// ---------- admin: save + test external keys (test on entry, sealed) ----------
export async function saveGenKeys(b = {}, actor = 'admin') {
  const out = {};
  const test = async (kind, key) => {
    if (kind === 'elevenlabs') {
      const r = await fetch(cfg.elevenlabsBase + '/v1/user', { signal: AbortSignal.timeout(20000), headers: { 'xi-api-key': key } });
      if (!r.ok) throw new Error('ElevenLabs did not accept that key (' + r.status + '). Check it and paste again — nothing was saved.');
      const j = await r.json().catch(() => ({}));
      return 'ElevenLabs key works' + (j.subscription?.tier ? ' (' + j.subscription.tier + ' plan)' : '') + '.';
    }
    if (kind === 'fal' || kind === 'replicate') return testRealKey(kind, key);   // 1.1.46: auth check only, never spends
    if (['agnes', 'bigmodel', 'hf'].includes(kind)) return testFreeKey(kind, key); // 1.1.47 free keys, no generation
    if (kind === 'openai_tts') {
      const r = await fetch(cfg.openaiTtsBase + '/models', { signal: AbortSignal.timeout(20000), headers: { Authorization: 'Bearer ' + key } });
      if (!r.ok) throw new Error('OpenAI did not accept that key (' + r.status + '). Check it and paste again — nothing was saved.');
      return 'OpenAI key works.';
    }
    // real AI-video provider slot: any HTTPS endpoint that takes {model,prompt,duration,aspect}
    const url = String(b.gen_video_provider_url ?? setting('gen_video_provider_url') ?? '').trim();
    if (!/^https:\/\//.test(url)) throw new Error('The video provider address must start with https:// — nothing was saved.');
    return 'Video provider saved. It is tried first for “make a video”; if it fails, our own canvas makes the video.';
  };
  for (const [field, secretName, kind] of [['elevenlabs_key', 'gen_elevenlabs_key', 'elevenlabs'],
    ['openai_tts_key', 'gen_openai_tts_key', 'openai_tts'], ['video_provider_key', 'gen_video_provider_key', 'video'],
    ['fal_key', 'gen_fal_key', 'fal'], ['replicate_key', 'gen_replicate_key', 'replicate'],
    ['agnes_key', 'gen_agnes_key', 'agnes'], ['bigmodel_key', 'gen_bigmodel_key', 'bigmodel'],
    ['hf_token', 'gen_hf_token', 'hf']]) {
    if (b[field] === undefined) continue;
    const v = String(b[field] || '').trim();
    if (!v) { setSecret(secretName, ''); out[field] = 'Removed.'; continue; }
    out[field] = await test(kind, v);            // plain result BEFORE saving (no silent dead key)
    setSecret(secretName, v);
  }
  for (const k of ['gen_video_provider_url', 'gen_video_provider_model', 'gen_elevenlabs_voice', 'gen_elevenlabs_model',
    'gen_openai_tts_model', 'gen_openai_tts_voice', 'gen_fal_model', 'gen_replicate_model', 'gen_gemini_video_model',
    'gen_custom_clip_cost', 'gen_hf_space_url', 'gen_hf_space_api', 'gen_hf_space_mode',
    'gen_agnes_model', 'gen_bigmodel_model', 'gen_local_video_cmd']) if (b[k] !== undefined) setSetting(k, String(b[k]).slice(0, 300));
  audit(actor, 'gen.keys_saved', Object.keys(out).join(',') || 'settings');
  return { results: out, status: genAdminStatus() };
}
export function genAdminStatus() {
  return {
    image_enabled: imageEnabled(), video_enabled: videoEnabled(), order: providerOrder(), tts_order: ttsOrder(),
    providers: providerStatus(), tts: ttsStatus(),
    keys: { elevenlabs: !!secret('gen_elevenlabs_key'), openai_tts: !!secret('gen_openai_tts_key'), video_provider: videoProviderReady(),
      fal: !!secret('gen_fal_key'), replicate: !!secret('gen_replicate_key'),
      agnes: !!secret('gen_agnes_key'), bigmodel: !!secret('gen_bigmodel_key'), hf: !!secret('gen_hf_token') },
    free_only: freeOnly(), free_order: freeOrder(), free_providers: freeProviderStatus(),
    hf_space_url: setting('gen_hf_space_url'), hf_space_api: setting('gen_hf_space_api'), hf_space_mode: setting('gen_hf_space_mode'),
    agnes_model: setting('gen_agnes_model'), bigmodel_model: setting('gen_bigmodel_model'),
    local_video_cmd: setting('gen_local_video_cmd'),
    real_providers: realProviderStatus(), scenes_mode: scenesMode(), real_order: realOrder(),
    real_max_clips: maxClips(), real_clip_seconds: clipSeconds(), real_confirm: confirmBeforeSpend(),
    fal_model: setting('gen_fal_model'), replicate_model: setting('gen_replicate_model'),
    gemini_video_model: setting('gen_gemini_video_model'), custom_clip_cost: setting('gen_custom_clip_cost'),
    video_provider_url: setting('gen_video_provider_url'), video_provider_model: setting('gen_video_provider_model'),
    elevenlabs_voice: setting('gen_elevenlabs_voice'), elevenlabs_model: setting('gen_elevenlabs_model'),
    openai_tts_model: setting('gen_openai_tts_model'), openai_tts_voice: setting('gen_openai_tts_voice'),
    last_test: Number(setting('gen_last_test')) || 0, last_error: setting('gen_last_error'),
    yiddish: yiddishStatus(),   // 1.1.53
    summary: genSummary(),
  };
}
/** Admin "Test picture routes": one small real picture through the chain; says which route answered. */
export async function testPictureRoutes(actor = 'admin') {
  try {
    const out = await generateImage({ userId: 0, prompt: 'A simple red apple on a white table, bright daylight, photograph', aspect: '1:1' });
    setSetting('gen_last_test', String(now())); setSetting('gen_last_error', '');
    audit(actor, 'gen.test', 'ok via ' + out.provider);
    return { ok: true, provider: out.provider, model: out.model || '', bytes: out.buf.length,
      words: 'Picture routes work — ' + out.provider + (out.model ? ' (' + out.model + ')' : '') + ' made a test picture (' + Math.round(out.buf.length / 1024) + ' KB).' };
  } catch (e) {
    setSetting('gen_last_test', String(now())); setSetting('gen_last_error', plainErr(e));
    audit(actor, 'gen.test', 'failed: ' + plainErr(e));
    return { ok: false, words: plainErr(e) };
  }
}

// ---------- intent + refusal guard (thinking brain backstop) ----------
export function creativeIntent(text) {
  const t = String(text || '').toLowerCase();
  const video = /\b(make|create|generate|edit|produce|film|animate)\b[^.?!]{0,40}\b(video|movie|clip|reel|film)\b|\bvideo\b[^.?!]{0,30}\b(of|about|for|with)\b|סרטון|וידאו/.test(t);
  const image = /\b(make|create|generate|draw|paint|design|edit)\b[^.?!]{0,40}\b(picture|image|photo|drawing|painting|poster|logo|illustration|art)\b|\b(picture|image|drawing)\b[^.?!]{0,30}\b(of|with|showing)\b|צייר|תמונה של/.test(t);
  return video ? 'video' : image ? 'image' : '';
}
export const CREATIVE_REFUSAL = /\b(can'?t|cannot|can not|unable to|not able to|don'?t have the (ability|capability)|no (ability|capability|tool)|not (possible|supported)|isn'?t something i can)\b[^.?!]{0,60}\b(video|image|picture|photo|draw|generate|create|make|animate)\b|\b(video|image|picture) (generation|creation) is(n'?t| not)\b/i;
