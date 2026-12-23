// 1.1.45: image_generate + video_make tools. The brain plans (expanded prompt / scenes),
// these execute through the regular tokens + our own canvas, and the file itself is attached
// to the reply (ctx.files) and saved in My Stuff as assistant-made. Never a link.
import { setting, audit } from '../db.js';
import { saveMedia } from '../sites.js';
import { generateImage, imageEnabled, videoEnabled, startJob, jobStage, finishJob } from '../generate.js';
import { makeVideo } from '../canvas.js';

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const slug = (s) => String(s || 'made').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'made';

export const GEN_TOOLS = [
  { name: 'image_generate', gen: 'image',
    description: 'MAKE a picture for the person ("make/draw/generate a picture of…", a poster, logo, illustration, or edit/variation of a picture they sent). First THINK like a person: what do they really want, what style fits, what must be in it. Then write the full expanded prompt yourself (subject, style, composition, lighting, mood; exact words in quotes if they asked for text). The picture is sent as the file itself and saved in My Stuff. Never say you cannot make pictures — call this. If it fails, the error says why plainly; tell them that and offer another try/style.',
    params: {
      prompt: S('The full expanded picture prompt you planned (not just their words). Include style/composition; put any exact text in "quotes" and say render it exactly.'),
      aspect: S('Frame shape: 1:1 (default), 16:9 wide, 9:16 tall/phone, 4:3, 3:4. Pick what fits the request.', { enum: ['1:1', '16:9', '9:16', '4:3', '3:4'] }),
      edit_sent_picture: { type: 'boolean', description: 'true when they sent a picture and want it edited/changed/variation — the sent picture is used as the base.' },
      name: S('Short file name, e.g. "sunset-poster".'),
    }, required: ['prompt'],
    run: async (a, ctx) => {
      if (!imageEnabled()) return { error: 'Picture making is turned off by the admin right now. Tell them plainly and offer to describe/design it in words instead.' };
      const job = startJob(ctx.userId, 'image');
      try {
        const sent = (ctx.jobMedia || []).find(m => m.kind === 'image');
        const out = await generateImage({ userId: ctx.userId, prompt: a.prompt, aspect: a.aspect || '1:1',
          editImage: a.edit_sent_picture && sent ? { data: sent.data, mime: sent.mime } : null,
          onStage: (s, p) => jobStage(job, s, p) });
        const ext = out.mime.includes('jpeg') ? 'jpg' : out.mime.includes('webp') ? 'webp' : 'png';
        const media = saveMedia(out.buf, { userId: ctx.userId, ext, name: slug(a.name || a.prompt) + '.' + ext, kind: 'image', mime: out.mime, direction: 'out' });
        ctx.files = [...(ctx.files || []), { media, type: out.mime }];
        finishJob(job, true, out.provider + ' ' + (out.model || ''), out.provider);
        return { ok: true, sent_as_file: true, provider: out.provider, note: 'The picture is attached to your reply as the file itself and saved in My Stuff. Tell them warmly what you made (one line), never send a link, and offer a change (different style/colors/text) if they want.' };
      } catch (e) {
        finishJob(job, false, e.message);
        return { error: e.message };
      }
    } },
  { name: 'video_make', gen: 'video',
    description: 'MAKE a video for the person ("make/create me a video of/about…"). We have our own canvas video system, so this ALWAYS works end-to-end: you plan the scenes, the system draws them, animates them (pan/zoom, crossfades, captions, title), records a voiceover and mixes generated background music under it, and sends the MP4 as the file itself (saved in My Stuff). Never say you cannot make videos. THINK first: what is it for, who watches, what feeling, what must be said. Plan 3-6 scenes. Each scene line: caption | picture prompt | narration sentence. Captions short; picture prompts vivid with no text in them; narration natural spoken words in the person\'s language. Ask a question first ONLY if truly ambiguous (e.g. no topic at all).',
    params: {
      title: S('Short title shown on the opening card, in the person\'s language.'),
      scenes: S('One scene per line, format: caption | picture prompt | narration. 3-6 lines. Example:\nWelcome | golden sunrise over Jerusalem hills, cinematic | Welcome to our story.\nThe market | colorful spice market, warm light | Every morning begins here.'),
      seconds: { type: 'number', description: 'Length in seconds (default from settings, about 20; 10-60 sensible).' },
      aspect: S('16:9 wide (default) or 9:16 tall for phone/status, 1:1 square.', { enum: ['16:9', '9:16', '1:1'] }),
      voiceover: { type: 'boolean', description: 'Spoken narration (default true). false only if they asked for no voice.' },
      music: { type: 'boolean', description: 'Generated background music (default true). false only if they asked for no music.' },
      mood: S('Music mood: warm, bright, or calm.', { enum: ['warm', 'bright', 'calm'] }),
      name: S('Short file name, e.g. "birthday-video".'),
    }, required: ['title', 'scenes'],
    run: async (a, ctx) => {
      if (!videoEnabled()) return { error: 'Video making is turned off by the admin right now. Tell them plainly and offer a picture or a written script instead.' };
      const scenes = String(a.scenes || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
        const [caption = '', image_prompt = '', narration = ''] = l.split('|').map(x => x.trim());
        return { caption, image_prompt: image_prompt || caption, narration };
      }).filter(s => s.image_prompt);
      if (!scenes.length) return { error: 'Plan at least one scene line: caption | picture prompt | narration.' };
      const job = startJob(ctx.userId, 'video');
      try {
        const out = await makeVideo({ userId: ctx.userId, title: a.title, prompt: a.title, scenes,
          seconds: a.seconds, aspect: a.aspect, voice: a.voiceover !== false, music: a.music !== false,
          mood: a.mood || 'warm', onStage: (s, p) => jobStage(job, s, p) });
        const media = saveMedia(out.buf, { userId: ctx.userId, ext: 'mp4', name: slug(a.name || a.title) + '.mp4', kind: 'video', mime: 'video/mp4', direction: 'out' });
        ctx.files = [...(ctx.files || []), { media, type: 'video/mp4' }];
        finishJob(job, true, out.provider + ' ' + Math.round(out.seconds || 0) + 's', out.provider);
        audit('gen', 'video.delivered', 'user ' + ctx.userId + ' ' + out.buf.length + 'b');
        return { ok: true, sent_as_file: true, provider: out.provider, seconds: Math.round(out.seconds || 0), notes: out.notes,
          note: 'The video is attached to your reply as the file itself and saved in My Stuff. Tell them like a person what you made (title, length, voice/music), pass on any notes plainly, never send a link, and offer a change (shorter, taller for status, different words/music).' };
      } catch (e) {
        finishJob(job, false, e.message);
        return { error: 'The video could not be finished (' + String(e.stderr || e.message).replace(/\s+/g, ' ').slice(-240) + '). Tell them plainly, and offer a shorter video or a picture instead — do not just refuse.' };
      }
    } },
];
