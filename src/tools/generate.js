// 1.1.45: image_generate + video_make tools. The brain plans (expanded prompt / scenes),
// these execute through the regular tokens + our own canvas, and the file itself is attached
// to the reply (ctx.files) and saved in My Stuff as assistant-made. Never a link.
import { setting, audit } from '../db.js';
import { saveMedia } from '../sites.js';
import { userById, addMessage } from '../users.js';
import { enqueueText } from '../outbox.js';
import { sendPicture } from '../siteflow.js';
import { generateImage, imageEnabled, videoEnabled, startJob, jobStage, finishJob } from '../generate.js';
import { yiddishEnabled, speakYiddish } from '../yiddishvoice.js'; // 1.1.53 Avremi Yiddish voice
import { makeVideo } from '../canvas.js';
import { scenesMode, readyProviders, estimatePlan, maxClips, confirmBeforeSpend, money, noKeyWords, freeOnly,
  requestSpendConfirmation, spendQuestion } from '../realvideo.js';   // 1.1.46 real motion scenes

/** Run one planned video end-to-end (real scenes or canvas). Returns {out, media}. */
export async function runVideoPlan(plan, { userId, channel = 'text', chatId = null } = {}) {
  const job = startJob(userId, 'video');
  try {
    const out = await makeVideo({ userId, title: plan.title, prompt: plan.title, scenes: plan.scenes,
      seconds: plan.seconds, aspect: plan.aspect, voice: plan.voice !== false, music: plan.music !== false,
      mood: plan.mood || 'warm', style: plan.style || '', onStage: (st, pr) => jobStage(job, st, pr) });
    const media = saveMedia(out.buf, { userId, ext: 'mp4', name: slug(plan.name || plan.title) + '.mp4', kind: 'video', mime: 'video/mp4', direction: 'out' });
    finishJob(job, true, out.provider + ' ' + Math.round(out.seconds || 0) + 's' + (out.real ? ` ${out.clips} real clip(s) approx ${money(out.approx_cost)}` : ''),
      out.provider, { clips: out.clips || 0, approx_cost: out.approx_cost });
    audit('gen', 'video.delivered', 'user ' + userId + ' ' + out.buf.length + 'b ' + (out.real ? 'real:' + out.provider : 'canvas'));
    return { out, media };
  } catch (e) { finishJob(job, false, e.message); throw e; }
}
/** The person replied YES VIDEO: make the confirmed real-scene video and send the MP4 file itself. */
export async function executePendingVideo(user, pending, channel = 'text', chatId = null, ss = null, julietReplyTo = null) {
  let plan; try { plan = JSON.parse(pending.plan || '{}'); } catch { plan = {}; }
  const ch = ['whatsapp', 'simplesender', 'web', 'juliet'].includes(channel) ? channel : 'text';
  const route = ss || (pending.ss_account_id !== null && pending.ss_account_id !== undefined
    ? { accountId: Number(pending.ss_account_id) || 0, toPhone: pending.ss_to_phone || null, fromNumber: pending.ss_from_number || null } : null);
  try {
    const { out, media } = await runVideoPlan({ ...plan, style: 'real' }, { userId: user.id, channel: ch, chatId });
    const words = `Here it is 🎬 “${plan.title}” — ${Math.round(out.seconds || 0)} seconds, ` +
      (out.real ? `${freeOnly() ? 'free ' : ''}real motion scenes via ${out.provider}` : 'made on our canvas (animated drawn scenes, not real motion)') +
      (out.voice ? ', with voiceover' : '') + (out.music ? ' and music' : '') + '. ' +
      (out.notes || []).join(' ') + ' Saved in your My Stuff. Want any change — shorter, taller for status, different words?';
    sendPicture({ userId: user.id, media, channel: ch, chatId, ss: route, julietReplyTo });
    enqueueText({ userId: user.id, text: words, kind: 'reply', channel: ch, chatId, ss: route, julietReplyTo });
    addMessage(user.id, 'assistant', words, null, chatId);
    return { ok: true, out, media };
  } catch (e) {
    const words = 'Sorry — the real-scene video could not be finished: ' + String(e.stderr || e.message).replace(/\s+/g, ' ').slice(-300) +
      (freeOnly() ? ' Nothing was charged (free-only is on).' : ' Nothing more was spent beyond any clip already made.') + ' Say “canvas” and I will make the animated-stills version now, or ask me to try the real scenes again.';
    enqueueText({ userId: user.id, text: words, kind: 'reply', channel: ch, chatId, ss: route, julietReplyTo });
    addMessage(user.id, 'assistant', words, null, chatId);
    return { ok: false, error: e.message };
  }
}

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const slug = (s) => String(s || 'made').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'made';

export const GEN_TOOLS = [
  { name: 'yiddish_speak', gen: 'yiddish',
    description: 'READ YIDDISH ALOUD as a voice-note recording (free/local Avremi Yiddish voice on this server, no key, $0). Use when they ask for a Yiddish recording / "read this in Yiddish" / a Yiddish voice note, or they write in Yiddish and ask for the answer as a voice note (or their saved preference is voice replies and the answer is Yiddish). CRITICAL pronunciation prep, done by YOU before calling: rewrite the text with full nekudos/vowels on every word and spell loshn-koydesh (Hebrew/Aramaic-origin) words and abbreviations phonetically as they are pronounced, expanding abbreviations — e.g. מעמד -> מאַאַמאַד, תורה ותפילה -> טוירע אוטפֿילע, כ"ק מרן אדמו"ר שליט"א -> קוואָד קדושאַס מאַרן אַדמויר שליטאַ, תפילות השל"ה -> טפֿילויס האַשלאַ, ער"ח סיון -> ערעוו רויש חוידעש סיוון, הרה"ג ר\' -> האַראַוו האַגאָען רעב, ארה"ק -> ערעץ האַקוידעש, פרשת במדבר -> פּאַרשאַס בּעמידבּאַר. Unpointed Hasidic spelling drops vowels and the voice mangles it. Keep the meaning and words EXACTLY — only spelling-for-pronunciation changes. Numbers/dates written as spoken Yiddish words. The recording is sent as the file itself and saved in My Stuff; in your message name the route: Yiddish voice (Avremi, free/local). If the tool says it is downloading for the first time, tell them plainly to ask again in a few minutes and offer the text meanwhile — never fake a recording.',
    params: {
      text: S('The Yiddish text to read, REWRITTEN by you with full nekudos/vowels and phonetic loshn-koydesh/abbreviations (see tool description). Same words/meaning exactly.'),
      speed: { type: 'number', description: 'Speaking speed: 1 normal (default), 0.8 slower, 1.2 faster. Only if they asked.' },
      name: S('Short file name, e.g. "yiddish-recording".'),
    }, required: ['text'],
    run: async (a, ctx) => {
      if (!yiddishEnabled()) return { error: 'The Yiddish voice is turned off by the admin right now. Tell them plainly and offer the text in Yiddish instead.' };
      const job = startJob(ctx.userId, 'voice');
      try {
        const out = await speakYiddish(a.text, { speed: a.speed });
        const media = saveMedia(out.buf, { userId: ctx.userId, ext: out.ext, name: slug(a.name || 'yiddish-recording') + '.' + out.ext, kind: 'audio', mime: out.ext === 'mp3' ? 'audio/mpeg' : 'audio/wav', direction: 'out' });
        ctx.files = [...(ctx.files || []), { media, type: out.ext === 'mp3' ? 'audio/mpeg' : 'audio/wav' }];
        finishJob(job, true, out.provider + ' ' + Math.round(out.seconds) + 's', out.provider);
        return { ok: true, sent_as_file: true, provider: out.provider, seconds: Math.round(out.seconds),
          note: 'The Yiddish recording is attached to your reply as the file itself (about ' + Math.round(out.seconds) + ' seconds) and saved in My Stuff. In the message with it, name the route plainly: Yiddish voice (Avremi, free/local). Offer: if any word sounds off, or they want it slower/faster, say which and you will re-record that word.' };
      } catch (e) {
        finishJob(job, false, e.message);
        return { error: e.message, yiddish_not_ready: !!e.yiddishNotReady };
      }
    } },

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
        return { ok: true, sent_as_file: true, provider: out.provider, note: 'The picture is attached to your reply as the file itself and saved in My Stuff. In the message with it, name the route plainly: made via ' + out.provider + (out.model ? ' (' + out.model + ')' : '') + '. Tell them warmly what you made (one line), never send a link, and offer a change (different style/colors/text) if they want.' };
      } catch (e) {
        finishJob(job, false, e.message);
        return { error: e.message };
      }
    } },
  { name: 'video_make', gen: 'video',
    description: 'MAKE a video for the person ("make/create me a video of/about…", "real scenes"). FREE real motion scenes are the default (free-only mode: Agnes $0 promotion / BigModel CogVideoX-Flash / Hugging Face Wan ZeroGPU / optional free-credit browser sites; paid routes are never offered unless admin turned free-only off): you plan the scenes, each scene is filmed as a real generated motion clip (image-to-video from a drawn scene picture where supported), then stitched with crossfades, captions, a title, voiceover and generated background music, and the MP4 is sent as the file itself (saved in My Stuff). In free-only mode there is NO cost question and NO paid offer — just make it free; if free quota/routes are exhausted the tool says so plainly and offers canvas. Only when free-only is OFF may it send an approx-cost YES VIDEO question. Only use style "canvas" when the person said canvas/animated, or after they accept that offer ("free" means free REAL scenes, not canvas). Never pass canvas off as real scenes. Never say you cannot make videos. THINK first: what is it for, who watches, what feeling, what must be said. Plan 3-4 scenes (real clips are capped). Each scene line: caption | scene prompt | narration sentence. Scene prompts vivid, describing the MOTION and camera (who moves, how), no text in them; narration natural spoken words in the person\'s language. Ask a question first ONLY if truly ambiguous (e.g. no topic at all).',
    params: {
      title: S('Short title shown on the opening card, in the person\'s language.'),
      scenes: S('One scene per line, format: caption | scene prompt (with the motion + camera movement) | narration. 3-4 lines. Example:\nWelcome | golden sunrise over Jerusalem hills, camera slowly pushing in, clouds drifting | Welcome to our story.\nThe market | colorful spice market, people walking past stalls, warm light | Every morning begins here.'),
      seconds: { type: 'number', description: 'Length in seconds (default from settings, about 20; real clips are about 5s a scene).' },
      aspect: S('16:9 wide (default) or 9:16 tall for phone/status, 1:1 square.', { enum: ['16:9', '9:16', '1:1'] }),
      style: S('real = real motion scenes (default when they ask for a video / real scenes). canvas = animated drawn stills, ONLY when the person said canvas/animated or accepted the canvas offer. "free" = real style in free-only mode.', { enum: ['real', 'canvas'] }),
      voiceover: { type: 'boolean', description: 'Spoken narration (default true). false only if they asked for no voice.' },
      music: { type: 'boolean', description: 'Generated background music (default true). false only if they asked for no music.' },
      mood: S('Music mood: warm, bright, or calm.', { enum: ['warm', 'bright', 'calm'] }),
      name: S('Short file name, e.g. "birthday-video".'),
    }, required: ['title', 'scenes'],
    run: async (a, ctx) => {
      if (!videoEnabled()) return { error: 'Video making is turned off by the admin right now. Tell them plainly and offer a picture or a written script instead.' };
      let scenes = String(a.scenes || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
        const [caption = '', image_prompt = '', narration = ''] = l.split('|').map(x => x.trim());
        return { caption, image_prompt: image_prompt || caption, narration };
      }).filter(s => s.image_prompt);
      if (!scenes.length) return { error: 'Plan at least one scene line: caption | scene prompt | narration.' };
      const style = a.style === 'canvas' || scenesMode() === 'canvas_only' ? 'canvas' : 'real';
      const plan = { title: a.title, scenes, seconds: a.seconds, aspect: a.aspect, voice: a.voiceover !== false,
        music: a.music !== false, mood: a.mood || 'warm', name: a.name, style };
      if (style === 'real') {
        scenes = scenes.slice(0, maxClips()); plan.scenes = scenes;   // cost guard: cap real clips per video
        if (!readyProviders(ctx.userId).length)
          return { needs_real_key: true, free_only: freeOnly(), note: 'No ' + (freeOnly() ? 'free real-scene route is connected' : 'real-scene video key is ready') + ', so NOTHING was made and nothing was spent/charged. Tell them plainly, in your own warm words, exactly this: ' + noKeyWords() + ' If they say canvas, call video_make again with style "canvas" and the same scenes.' };
        const totalWanted = Math.max(6, Math.min(90, Number(a.seconds) || Number(setting('gen_video_seconds')) || 20));
        const perClip = Math.max(3, Math.min(15, Math.round(totalWanted / scenes.length) || 5));
        const estimate = estimatePlan(ctx.userId, scenes.length, perClip);
        if (!freeOnly() && confirmBeforeSpend() && !ctx.spendConfirmed) {   // 1.1.47: free = no YES, no $ question
          const user = userById(ctx.userId);
          const pending = requestSpendConfirmation(user, plan, estimate, ctx.channel || 'text', ctx.chatId || null, ctx.ss || null);
          const q = spendQuestion(plan, estimate);
          enqueueText({ userId: ctx.userId, text: q, kind: 'reply', channel: ['whatsapp', 'simplesender', 'juliet'].includes(ctx.channel) ? ctx.channel : 'text', chatId: ctx.chatId || null, ss: ctx.ss || null, julietReplyTo: ctx.julietReplyTo || null });
          addMessage(ctx.userId, 'assistant', q, null, ctx.chatId || null);
          ctx.confirmationSent = true;   // 1.1.47 duplicate fix: agent suppresses its own final line
          return { confirmation_asked: true, pending_id: pending.id, approx_cost: estimate.total, provider: estimate.provider,
            note: 'I already sent them the exact approx-cost question (reply YES VIDEO) as the ONLY message. Say NOTHING more this turn — no short line, no repeat. When they reply YES VIDEO the server makes and sends it by itself.' };
        }
      }
      try {
        const { out, media } = await runVideoPlan(plan, { userId: ctx.userId, channel: ctx.channel, chatId: ctx.chatId });
        ctx.files = [...(ctx.files || []), { media, type: 'video/mp4' }];
        return { ok: true, sent_as_file: true, provider: out.provider, real_scenes: !!out.real, clips: out.clips || 0,
          approx_cost: out.approx_cost, seconds: Math.round(out.seconds || 0), notes: out.notes,
          note: 'The video is attached to your reply as the file itself and saved in My Stuff. Tell them like a person what you made (title, length, ' +
            (out.real ? (freeOnly() || !out.approx_cost ? 'FREE real motion scenes via ' + out.provider + ', $0 charged' : 'REAL motion scenes via ' + out.provider + ', approx cost ' + money(out.approx_cost)) : 'canvas animated drawn scenes — say plainly these are animated stills, not real motion') +
            ', voice/music), pass on any notes plainly, never send a link, and offer a change (shorter, taller for status, different words/music).' };
      } catch (e) {
        if (e.noRealKey || e.freeUnavailable) return { needs_real_key: !!e.noRealKey, free_unavailable: !!e.freeUnavailable, free_only: freeOnly(),
          note: 'Tell them plainly, exactly this, and do NOT offer any paid option' + (freeOnly() ? ' (free-only is on)' : '') + ': ' + e.message + ' If they say canvas, call video_make again with style "canvas" and the same scenes.' };
        return { error: 'The video could not be finished (' + String(e.stderr || e.message).replace(/\s+/g, ' ').slice(-300) + '). Tell them plainly, and offer the canvas version (style "canvas"), a shorter video, or a picture instead — do not just refuse, and never call canvas real scenes.' };
      }
    } },
];
