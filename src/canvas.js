// 1.1.45: our own canvas video system (FLS: "add our own canvas and our own system so it
// should be possible to use the regular API tokens and create videos").
// True AI video (Veo etc.) has no free tier on regular tokens, so the brain plans scenes,
// the picture routes draw them, and this file animates them locally with ffmpeg: Ken Burns
// pan/zoom, crossfades, captions, a title card, a voiceover (external TTS key if the admin
// added one, else Gemini/Cloudflare/Groq/local) and our own generated background music
// (royalty-free — composed here in code, no one's recording) ducked under the voice.
// If the admin later adds a real AI-video provider key, it is tried first; the canvas is
// the always-works fallback, so "create me the video" never ends in a refusal.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { setting, secret, audit, log } from './db.js';
import { generateImage, voiceover, videoProviderReady } from './generate.js';

const run = (cmd, args, ms = 240000) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: ms, maxBuffer: 8 * 1024 * 1024 }, (e, stdout, stderr) => {
    if (e) { e.stderr = String(stderr || '').slice(-800); reject(e); } else resolve({ stdout, stderr });
  });
});
export async function ffmpegHas(filter) {
  try { const { stdout } = await run('ffmpeg', ['-hide_banner', '-filters'], 15000); return new RegExp('^\\s*\\S+\\s+' + filter + '\\s', 'm').test(stdout); }
  catch { return false; }
}
async function probe(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type,codec_name,width,height', '-of', 'json', file], 30000);
  return JSON.parse(stdout);
}
const FONT_CANDIDATES = ['/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/noto/NotoSansHebrew-Bold.ttf'];
const font = () => FONT_CANDIDATES.find(f => fs.existsSync(f)) || '';

function wrap(text, per) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = []; let cur = '';
  for (const w of words) { if ((cur + ' ' + w).trim().length > per && cur) { lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); }
  if (cur) lines.push(cur);
  return lines.slice(0, 3).join('\n');
}

/** Our own background music: a gentle chord pad + soft arpeggio, composed in code (no copyright). */
export function musicWav(seconds, mood = 'warm') {
  const rate = 22050, n = Math.ceil(seconds * rate);
  const chords = mood === 'bright' ? [[261.63, 329.63, 392], [349.23, 440, 523.25], [392, 493.88, 587.33], [329.63, 392, 493.88]]
    : mood === 'calm' ? [[220, 261.63, 329.63], [174.61, 220, 261.63], [196, 246.94, 293.66], [164.81, 196, 246.94]]
    : [[220, 261.63, 329.63], [174.61, 220, 349.23], [261.63, 329.63, 392], [196, 246.94, 392]];   // Am F C G
  const chordLen = 2.4, buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate, ci = Math.floor(t / chordLen) % chords.length, ct = (t % chordLen) / chordLen;
    const env = Math.min(1, ct * 6) * Math.min(1, (1 - ct) * 4 + 0.25);
    let v = 0;
    for (const f of chords[ci]) v += Math.sin(2 * Math.PI * f * t) * 0.16 + Math.sin(2 * Math.PI * f * 2 * t) * 0.035;
    const arpNote = chords[ci][Math.floor(t * 2) % 3] * 2, arpT = (t * 2) % 1;
    v += Math.sin(2 * Math.PI * arpNote * t) * 0.07 * Math.exp(-arpT * 4);
    const fade = Math.min(1, t / 0.8, Math.max(0, (seconds - t) / 1.2));
    const s = Math.max(-1, Math.min(1, v * env * fade));
    buf.writeInt16LE(Math.round(s * 32767 * 0.8), 44 + i * 4);
    buf.writeInt16LE(Math.round(s * 32767 * 0.8), 44 + i * 4 + 2);
  }
  return buf;
}

const GRADIENTS = [['0x1e3a5f', '0x2e7d6b', '0xf2c14e'], ['0x3b2d5c', '0xb5527a', '0xf6e3c5'],
  ['0x123c33', '0x2f9e6e', '0xd8f3c9'], ['0x5c2e1e', '0xc96f2e', '0xffe3b3'], ['0x1d3557', '0x457b9d', '0xa8dadc'], ['0x40284a', '0x8e5ea2', '0xf3d9fa']];
async function gradientPng(file, w, h, i) {
  const c = GRADIENTS[i % GRADIENTS.length];
  await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', `gradients=s=${w}x${h}:c0=${c[0]}:c1=${c[1]}:c2=${c[2]}:nb_colors=3:speed=0.01`, '-frames:v', '1', file], 30000);
}

/** Optional real AI-video provider (admin key). Throws plainly; caller falls back to canvas. */
export async function realVideoProvider({ prompt, seconds, aspect }) {
  const url = setting('gen_video_provider_url'), key = secret('gen_video_provider_key');
  if (!url || !key) throw new Error('no AI-video provider key saved');
  const post = async (u, body) => fetch(u, {
    method: 'POST', signal: AbortSignal.timeout(120000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body),
  });
  let r = await post(url, { model: setting('gen_video_provider_model') || undefined, prompt, duration_seconds: seconds, aspect_ratio: aspect });
  for (let i = 0; i < 30; i++) {
    const ct = r.headers.get('content-type') || '';
    if (r.ok && ct.includes('video')) return Buffer.from(await r.arrayBuffer());
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('video provider answered ' + r.status + ': ' + JSON.stringify(j).slice(0, 160));
    const direct = j.video_url || j.url || j.output?.[0] || j.data?.[0]?.url;
    if (direct) { const v = await fetch(direct, { signal: AbortSignal.timeout(120000) }); if (v.ok) return Buffer.from(await v.arrayBuffer()); throw new Error('video provider file answered ' + v.status); }
    const poll = j.status_url || j.poll_url;
    if (!poll) throw new Error('video provider answered without a video');
    await new Promise(res => setTimeout(res, 8000));
    r = await fetch(poll, { signal: AbortSignal.timeout(60000), headers: { Authorization: 'Bearer ' + key } });
  }
  throw new Error('video provider took too long');
}

/**
 * Make the video. scenes: [{image_prompt, caption, narration}]. Returns {buf, provider, notes[]}.
 * notes are plain facts for the reply (which voice, music on/off, canvas vs provider).
 */
export async function makeVideo({ userId = 0, title = '', prompt = '', scenes = [], seconds = 0, aspect = '', voice = true, music = true, mood = 'warm', onStage = null }) {
  const stage = (s, p) => { if (onStage) onStage(s, p); };
  const asp = ['16:9', '9:16', '1:1'].includes(aspect) ? aspect : (setting('gen_video_aspect') || '16:9');
  const totalWanted = Math.max(6, Math.min(90, Number(seconds) || Number(setting('gen_video_seconds')) || 20));
  const notes = [];
  if (videoProviderReady()) {
    try {
      stage('asking the AI-video provider', 'video-provider');
      const buf = await realVideoProvider({ prompt: prompt || title, seconds: totalWanted, aspect: asp });
      if (buf.length > 10000) { audit('gen', 'video.done', 'provider ' + buf.length + 'b'); return { buf, provider: 'video-provider', notes: ['Made by your AI-video provider.'] }; }
      throw new Error('provider sent an empty file');
    } catch (e) { notes.push('The AI-video provider could not do it (' + String(e.message).slice(0, 120) + '), so I made it on our own canvas instead.'); log('gen', 'video provider failed:', e.message); }
  }
  const list = (scenes && scenes.length ? scenes : [{ image_prompt: prompt || title, caption: title, narration: prompt }])
    .slice(0, 8).map(s => ({
      image_prompt: String(s.image_prompt || s.prompt || prompt || title).slice(0, 1200),
      caption: String(s.caption || '').slice(0, 160),
      narration: String(s.narration || '').slice(0, 700),
    }));
  const [W, H] = asp === '9:16' ? [720, 1280] : asp === '1:1' ? [960, 960] : [1280, 720];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msa-canvas-'));
  try {
    // 1) scene pictures (regular tokens; own-canvas gradient if every route is down)
    const imgFiles = [];
    for (let i = 0; i < list.length; i++) {
      stage(`drawing scene ${i + 1} of ${list.length}`, 'canvas');
      const file = path.join(dir, 'scene' + i + '.png');
      try {
        const img = await generateImage({ userId, prompt: list[i].image_prompt + `, cinematic composition, ${asp} frame, no text, no words, no letters`, aspect: asp === '1:1' ? '1:1' : asp });
        fs.writeFileSync(file, img.buf);
        if (i === 0) notes.push('Scenes drawn with ' + img.provider + '.');
      } catch (e) {
        await gradientPng(file, W, H, i);
        if (i === 0) notes.push('Picture routes were down, so the scenes are painted on our own canvas.');
        log('gen', 'scene picture fallback:', e.message);
      }
      imgFiles.push(file);
    }
    // 2) voiceover (one track, whole narration)
    const narration = list.map(s => s.narration).filter(Boolean).join(' ');
    let voiceFile = '', voiceSeconds = 0, voiceProvider = '';
    if (voice && setting('gen_voiceover') !== '0' && narration) {
      const vo = await voiceover(narration, userId, stage);
      if (vo && !vo.local) {
        voiceProvider = vo.provider;
        if (vo.parts) {   // several WAV parts: join with ffmpeg, never byte-concat
          const parts = vo.parts.map((b, i) => { const f = path.join(dir, 'vo' + i + '.wav'); fs.writeFileSync(f, b); return f; });
          voiceFile = path.join(dir, 'voice.wav');
          await run('ffmpeg', ['-y', ...parts.flatMap(f => ['-i', f]), '-filter_complex',
            parts.map((_, i) => `[${i}:a]`).join('') + `concat=n=${parts.length}:v=0:a=1[a]`, '-map', '[a]', voiceFile], 60000);
        } else if (vo.ext === 'pcm') {
          const raw = path.join(dir, 'voice.pcm'); fs.writeFileSync(raw, vo.buf);
          voiceFile = path.join(dir, 'voice.wav');
          await run('ffmpeg', ['-y', '-f', 's16le', '-ar', String(vo.rate || 24000), '-ac', '1', '-i', raw, voiceFile], 60000);
        } else { voiceFile = path.join(dir, 'voice.' + vo.ext); fs.writeFileSync(voiceFile, vo.buf); }
      } else if (await ffmpegHas('flite')) {
        stage('recording voiceover (local)', 'local');
        const txt = path.join(dir, 'vo.txt'); fs.writeFileSync(txt, narration.replace(/[^\x20-\x7e]/g, ' ').slice(0, 4000));
        voiceFile = path.join(dir, 'voice.wav');
        try { await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', `flite=textfile=${txt}:voice=slt`, voiceFile], 120000); voiceProvider = 'local'; }
        catch { voiceFile = ''; }
      }
      if (voiceFile) {
        voiceSeconds = Number((await probe(voiceFile)).format.duration) || 0;
        notes.push('Voiceover: ' + voiceProvider + '.');
      } else notes.push('No voice route answered, so this one has captions and music only.');
    }
    // 3) timing: scenes share the length; a longer voice stretches the video (cap 90s)
    const total = Math.max(totalWanted, Math.min(90, voiceSeconds ? voiceSeconds + 1.5 : 0));
    const xfade = list.length > 1 ? 0.7 : 0;
    const sceneDur = (total + xfade * (list.length - 1)) / list.length;
    const fps = 30, frames = Math.round(sceneDur * fps);
    // 4) music (our own generated track) + ducking under the voice
    const musicOn = music && setting('gen_music') !== '0';
    let musicFile = '';
    if (musicOn) { musicFile = path.join(dir, 'music.wav'); fs.writeFileSync(musicFile, musicWav(total + 1, mood)); notes.push('Background music: our own generated track' + (voiceFile ? ', lowered under the voice.' : '.')); }
    // 5) the canvas graph: Ken Burns per scene, crossfades, captions + title AFTER the fades
    const f = font();
    const per = asp === '9:16' ? 26 : 44;
    const graph = [];
    list.forEach((s, i) => {
      const zoom = i % 3 === 0 ? `z='1+0.0011*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`
        : i % 3 === 1 ? `z='1.16-0.0011*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`
        : `z='1.12':x='(iw-iw/zoom)*on/${Math.max(1, frames - 1)}':y='ih/2-(ih/zoom/2)'`;
      graph.push(`[${i}:v]scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2},` +
        `zoompan=${zoom}:d=${frames}:s=${W}x${H}:fps=${fps},format=yuv420p,setsar=1,settb=AVTB[v${i}]`);
    });
    let cur = 'v0';
    for (let i = 1; i < list.length; i++) {
      const offset = (sceneDur * i - xfade * i).toFixed(3);
      graph.push(`[${cur}][v${i}]xfade=transition=fade:duration=${xfade}:offset=${offset}[x${i}]`);
      cur = 'x' + i;
    }
    const draws = [];
    list.forEach((s, i) => {
      if (!s.caption || !f) return;
      const capFile = path.join(dir, 'cap' + i + '.txt');
      fs.writeFileSync(capFile, wrap(s.caption, per));
      const start = Math.max(0, i * (sceneDur - xfade) + (i ? xfade : 0)).toFixed(2);
      const end = Math.min(total, (i + 1) * (sceneDur - xfade) + (i ? 0 : 0)).toFixed(2);
      draws.push(`drawtext=fontfile=${f}:textfile=${capFile}:expansion=none:fontsize=${asp === '9:16' ? 34 : 40}:fontcolor=white:` +
        `borderw=2:box=1:boxcolor=black@0.45:boxborderw=16:line_spacing=8:x=(w-text_w)/2:y=h-text_h-${asp === '9:16' ? 120 : 64}:enable='between(t,${start},${end})'`);
    });
    if (title && f) {
      const tFile = path.join(dir, 'title.txt');
      fs.writeFileSync(tFile, wrap(title, asp === '9:16' ? 18 : 30));
      draws.push(`drawtext=fontfile=${f}:textfile=${tFile}:expansion=none:fontsize=${asp === '9:16' ? 52 : 64}:fontcolor=white:` +
        `borderw=3:box=1:boxcolor=black@0.35:boxborderw=22:line_spacing=10:x=(w-text_w)/2:y=${asp === '9:16' ? 150 : 90}:` +
        `alpha='if(lt(t,0.9),(t-0.3)/0.6,if(gt(t,2.8),(3.4-t)/0.6,1))':enable='between(t,0.3,3.4)'`);
    }
    graph.push(`[${cur}]${draws.length ? draws.join(',') + ',' : ''}format=yuv420p[vout]`);
    const inputs = [...imgFiles.flatMap(x => ['-i', x])];
    let ai = imgFiles.length;
    const audio = [];
    if (voiceFile) { inputs.push('-i', voiceFile); audio.push(`[${ai}:a]aresample=48000,adelay=400|400,dynaudnorm=f=150:g=15,volume=1.15[voice]`); ai++; }
    if (musicFile) { inputs.push('-i', musicFile); audio.push(`[${ai}:a]aresample=48000,volume=${voiceFile ? 0.5 : 0.8}[mus]`); ai++; }
    if (voiceFile && musicFile) audio.push('[voice]asplit=2[voice1][voice2]',
      '[mus][voice2]sidechaincompress=threshold=0.02:ratio=8:attack=80:release=500[ducked]',
      `[voice1][ducked]amix=inputs=2:normalize=0,alimiter=limit=0.95,atrim=0:${total.toFixed(2)}[aout]`);
    else if (voiceFile) audio.push(`[voice]alimiter=limit=0.95,atrim=0:${total.toFixed(2)}[aout]`);
    else if (musicFile) audio.push(`[mus]alimiter=limit=0.95,atrim=0:${total.toFixed(2)}[aout]`);
    else { inputs.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'); audio.push(`[${ai}:a]atrim=0:${total.toFixed(2)}[aout]`); }
    stage('animating on our canvas (ffmpeg)', 'canvas');
    const outFile = path.join(dir, 'out.mp4');
    await run('ffmpeg', ['-v', 'error', '-y', ...inputs, '-filter_complex', [...graph, ...audio].join(';'),
      '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
      '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
      '-t', total.toFixed(2), '-movflags', '+faststart', outFile], 300000);
    const info = await probe(outFile);
    const buf = fs.readFileSync(outFile);
    audit('gen', 'video.done', `canvas ${asp} ${total.toFixed(1)}s ${buf.length}b voice=${voiceProvider || 'none'} music=${musicOn ? 'on' : 'off'}`);
    return { buf, provider: 'canvas', seconds: Number(info.format.duration) || total, aspect: asp, voice: voiceProvider, music: musicOn, notes };
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}
