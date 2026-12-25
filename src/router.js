// Incoming texts → the right place. Duplicate deliveries are dropped (each message id is handled once).
// pending → one "waiting for approval" reply (and an alert to the admin), then silence; blocked → silence;
// approved → commands (HELP, STOP, START, RESET, NOTES, FORGET ALL) or the agent. The admin's own phone is approved
// automatically and can also answer an alert by text: APPROVE 12 / BLOCK 12 / PENDING.
import { run, all, get, setting, seenOnce, audit, log, now } from './db.js';
import { accessEnded } from './users.js';
import { arrive, isAdminPhone, normalizePhone, userById, userByPhone, approve, block, addMessage, addUsage, usageOf, dailyLimit, clearHistory, publicUser } from './users.js';
import { enqueueText } from './outbox.js';
import { enqueueJob } from './agent.js';
import { alert } from './alerts.js';
import { PRODUCT } from './config.js';
import { handleUserText as siteDecision, parseDecision } from './siteflow.js';
import * as terms from './terms.js';        // 1.1.26: must agree before use
import * as orders from './orders.js';      // 1.1.26: order YES/NO gate
import * as INTEG from './integrations.js'; // 1.1.42: Google change YES/NO gate
import { audioToMp3, lastConvertError } from './audioconv.js';
import * as S from './sites.js';
import { defaultChatId, resolveChatId, createChat } from './chats.js';   // 1.1.27: multiple chats; text & WhatsApp use the default
import * as CREDITS from './credits.js';   // 1.1.31: SimpleSender credits
import * as REALVID from './realvideo.js';   // 1.1.46: real-scene video YES-before-spend gate
import { executePendingVideo } from './tools/generate.js';

// 1.1.11: incoming media (a voice note / picture / video / file sent TO the assistant)
const KIND_LABEL = { audio: '[Voice note]', image: '[Photo]', video: '[Video]', pdf: '[PDF file]', file: '[File]' };
const KIND_WORD = { audio: 'voice note', image: 'picture', video: 'video', pdf: 'PDF file', file: 'file' };
const EXT_OF_MIME = { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'application/pdf': 'pdf' };
const couldNotOpen = (kind) => `\n[The person sent a ${KIND_WORD[kind] || 'file'}, but it could not be opened on this side. Tell them plainly that you could not open it, and ask them to type what it says or send it again.]`;

const HELP = (name) => `${name} tips:\n• Ask anything: "what time does Costco close?", "summarize this link …"\n• Tasks on the web: "check the price of … on …"\n• Reminders: "remind me at 6pm to call mom"\n• NOTES = what I remember about you\n• FORGET ALL = delete those notes\n• RESET = clear this chat and start fresh\n• NEW CHAT = start a new chat (the old one is kept in the app)\n• STOP = pause me, START = turn me back on`;
const HELP_SS = (name) => HELP(name) + '\n• BALANCE = your credit balance (free)';
const HELP_SS_PRIVATE = (name) => HELP(name) + '\n• BALANCE = who pays for this private number (free)';

export function expiredText() { return String(setting('expired_text') || 'Your access to {name} has ended. Please contact the admin if you would like to keep using it. Thank you!').replace(/\{name\}/g, setting('assistant_name') || PRODUCT); }
export function welcomeText() { return String(setting('welcome_text') || '').replace(/\{name\}/g, setting('assistant_name') || PRODUCT); }

/** Admin approves in the dashboard (or by text): the person hears it right away. */
export function approveAndWelcome(id, actor = 'admin') {
  const before = userById(id);
  const u = approve(id, actor);
  if (before && before.status !== 'approved') {
    // 1.1.24: someone who only ever connected WhatsApp hears it there; everyone else by text, as before
    const waOnly = u.whatsapp_status === 'connected' && /^user:\d+$/.test(u.whatsapp_recipient || '') && !u.conv_id && setting('whatsapp_connect_enabled') !== '0';
    const ss = u.last_channel === 'simplesender' && setting('simplesender_enabled') === '1';
    const ju = u.last_channel === 'juliet' && u.juliet_status === 'connected' && !u.juliet_disabled && setting('juliet_enabled') !== '0';   // 1.1.48
    enqueueText({ userId: u.id, text: welcomeText(), kind: 'welcome', channel: ss ? 'simplesender' : ju ? 'juliet' : waOnly ? 'whatsapp' : 'text',
      ss: ss && u.last_ss_account_id !== null && u.last_ss_account_id !== undefined
        ? { accountId: Number(u.last_ss_account_id) || 0, toPhone: u.last_ss_to_phone || null, fromNumber: u.last_ss_from_number || null } : null });
  }
  return u;
}

export async function handleIncoming(m) {
  // 1.1.24: channel = where this came from and where the answer goes ('text' | 'whatsapp' | 'web').
  // A WhatsApp message already knows its person (their own agent token), so it carries userId.
  const channel = ['whatsapp', 'web', 'simplesender', 'juliet'].includes(m.channel) ? m.channel : 'text';   // 1.1.26: web = app chat; 1.1.31: simplesender; 1.1.48: juliet (own jul_ key, person known)
  const julietReplyTo = channel === 'juliet' && m.replyTo !== undefined && m.replyTo !== null ? String(m.replyTo) : null;
  let chatId = null;   // 1.1.27: set once the person is known (default chat, or the app chat they picked)
  // 1.1.46: exact SimpleSender route (system general accountId 0 vs private owner id)
  const ssRoute = channel === 'simplesender' && m.ss
    ? { accountId: Number(m.ss.accountId ?? m.ss.ownerId ?? 0) || 0, toPhone: m.ss.toPhone || normalizePhone(m.phone) || null,
        fromNumber: m.ss.fromNumber || null, private: Number(m.ss.accountId ?? m.ss.ownerId ?? 0) > 0, guest: !!m.ss.guest }
    : channel === 'simplesender' ? { accountId: 0, toPhone: normalizePhone(m.phone) || null, fromNumber: null, private: false } : null;
  const reply = (userId, text, kind = 'notice') => enqueueText({ userId, text, kind, channel, chatId, ss: ssRoute, julietReplyTo });
  const text = String(m.text || '').trim();
  // 1.1.11: a message can be ONLY media (a voice note, a picture) — it is not "empty"
  const media = Array.isArray(m.media) ? m.media.filter(x => x && x.data && x.kind) : [];
  if (!text && !media.length && !m.mediaFailed) return { action: 'empty' };
  if (m.extId && !seenOnce('in:' + m.extId)) return { action: 'duplicate' };
  const shownText = text || KIND_LABEL[media[0]?.kind || m.mediaFailed] || '[File]';   // what history / the waiting reply call this message
  const known = m.userId ? userById(m.userId) : null;
  const phone = known ? known.phone : (normalizePhone(m.phone) || normalizePhone(m.name));
  const admin = phone && !ssRoute?.guest && isAdminPhone(phone);
  if (admin && !known) {
    const ex = userByPhone(phone);
    if (!ex) { arrive({ phone, convId: m.convId, name: 'Admin', text: shownText }); }
    const u0 = userByPhone(phone);
    if (u0 && u0.status !== 'approved') approve(u0.id, 'system');
  }
  if (admin && text) {
    // 1.0.2: YES / NO for a site waiting for the admin (or the admin's own publish question)
    const ua = known || userByPhone(phone);
    if (ua && await siteDecision(ua, text, { isAdmin: true, channel, ss: ssRoute })) { if (!known) arrive({ phone, convId: m.convId, name: m.name, text }); return { action: 'site_decision' }; }
    const cmd = adminCommand(text);
    if (cmd) { if (!known) arrive({ phone, convId: m.convId, name: m.name, text }); reply(ua.id, cmd, 'admin'); return { action: 'admin_command' }; }
  }
  let user, action, isNew = false;
  if (known) {
    // 1.1.24: WhatsApp — the person is known by their token; same approval/paused rules as texting
    run('UPDATE users SET last_seen=? WHERE id=?', now(), known.id);
    user = userById(known.id);
    action = user.status === 'approved' ? 'run' : 'quiet';
  } else {
    ({ user, action, isNew } = arrive({ phone, convId: m.convId, name: m.name, text: shownText }));
  }
  if (!user) return { action: 'ignored' };
  if (channel !== 'web') run('UPDATE users SET last_channel=? WHERE id=?', channel, user.id);   // 1.1.31: welcome/reminders follow where they talk
  if (channel === 'simplesender' && ssRoute)
    run('UPDATE users SET last_ss_account_id=?, last_ss_to_phone=?, last_ss_from_number=? WHERE id=?',
      ssRoute.accountId, ssRoute.toPhone || phone || null, ssRoute.fromNumber || null, user.id);   // 1.1.46 route follows the person
  if (action === 'wait') {
    reply(user.id, setting('waiting_text'), 'waiting');
    alert('info', `New person waiting for approval: ${publicUser(user).label} (#${user.id}). First message: "${shownText.slice(0, 120)}". Approve in the dashboard, or reply APPROVE ${user.id} / BLOCK ${user.id}.`, { key: 'new-user-' + user.id });
    return { action, user };
  }
  if (action !== 'run') return { action, user };
  chatId = channel === 'web' && m.chatId ? resolveChatId(user.id, m.chatId) : defaultChatId(user.id);
  // 1.1.31: credits — SimpleSender only. BALANCE is free and always answered.
  // Out of credits: the message is recorded, one free plain notice (rate-
  // limited), no service until topped up. Otherwise the incoming message is
  // charged now (it may cross zero and is still served; the next is blocked).
  let creditCost = null;
  if (channel === 'simplesender' && ssRoute?.private) {
    // 1.1.46 private number: the OWNER's SimpleSender credits are the limit.
    // No system credits are deducted from the texter (guest or account).
    const w0 = text.toUpperCase().replace(/[^A-Z ]/g, '').trim();
    if (w0 === 'BALANCE' || w0 === 'CREDITS') {
      addMessage(user.id, 'user_cmd', text, m.extId || null, chatId);
      const owner = ssRoute.accountId === user.id;
      let balWords = 'This is a private SimpleSender number, paid from the owner\'s own SimpleSender account — you do not use system credits here.';
      if (owner) {
        try {
          const row = get('SELECT credits_json, number FROM ss_private_accounts WHERE user_id=?', user.id);
          const cr = row?.credits_json ? JSON.parse(row.credits_json) : null;
          if (cr && (cr.creditsRemaining !== undefined || cr.balanceRemaining !== undefined))
            balWords = `Your private SimpleSender number${row.number ? ' ' + row.number : ''}: ${cr.creditsRemaining !== undefined && cr.creditsRemaining !== null ? cr.creditsRemaining + ' SimpleSender credits left' : 'balance ' + cr.balanceRemaining}${cr.balanceRemaining !== undefined && cr.balanceRemaining !== null && cr.creditsRemaining !== undefined && cr.creditsRemaining !== null ? ' (balance ' + cr.balanceRemaining + ')' : ''}. Replies here use your SimpleSender account, not system credits.`;
          else balWords = 'Your private SimpleSender account is connected, but no balance has been read yet — open your page → Connected accounts → SimpleSender and press Test connection. Replies here use your SimpleSender account, not system credits.';
        } catch {}
      }
      enqueueText({ userId: user.id, text: balWords, kind: 'notice', channel, chatId, creditFree: true, ss: ssRoute });
      return { action: 'balance_private', user };
    }
    creditCost = 0;
  } else if (channel === 'simplesender') {
    const w0 = text.toUpperCase().replace(/[^A-Z ]/g, '').trim();
    if (w0 === 'BALANCE' || w0 === 'CREDITS') {
      addMessage(user.id, 'user_cmd', text, m.extId || null, chatId);
      enqueueText({ userId: user.id, text: CREDITS.balanceText(user), kind: 'notice', channel, chatId, creditFree: true, ss: ssRoute });
      return { action: 'balance', user };
    }
    if (!CREDITS.canServe(user)) {
      const mid = addMessage(user.id, 'user', shownText, m.extId || null, chatId);
      run('UPDATE messages SET channel=? WHERE id=?', channel, mid);
      if (CREDITS.noticeDue(user.id)) {
        CREDITS.markNotice(user);
        enqueueText({ userId: user.id, text: CREDITS.outOfCreditsText(user), kind: 'notice', channel, chatId, creditFree: true, ss: ssRoute });
      }
      return { action: 'out_of_credits', user };
    }
    creditCost = CREDITS.charge(user, text, { mms: media.length > 0, direction: 'in' }).cost;
  }
  // 1.0.8: access ended (the admin's end date): one polite text, then silence until the admin extends it
  if (accessEnded(user) && !isAdminPhone(user.phone)) {
    if (!user.expired_notice_sent) {
      run('UPDATE users SET expired_notice_sent=1 WHERE id=?', user.id);
      reply(user.id, expiredText());
      audit('system', 'user.access_ended', `#${user.id}: told once`);
    }
    return { action: 'access_ended', user };
  }
  const word = text.toUpperCase().replace(/[^A-Z ]/g, '').trim();
  // 1.0.2: commands are kept for the person's web chat (not shown to the AI)
  if (['STOP', 'PAUSE', 'START', 'UNPAUSE', 'HELP', 'MENU', 'RESET', 'NEW CHAT', 'NOTES', 'MEMORY', 'FORGET ALL'].includes(word) || /^forget\s+#?\d+$/i.test(text)) addMessage(user.id, 'user_cmd', text, m.extId || null, chatId);
  if (word === 'STOP' || word === 'PAUSE') { run('UPDATE users SET paused=1 WHERE id=?', user.id); reply(user.id, 'Paused. I won\'t answer until you text START.'); return { action: 'paused', user }; }
  if (word === 'START' || word === 'UNPAUSE') { run('UPDATE users SET paused=0 WHERE id=?', user.id); reply(user.id, 'I\'m back on. Ask me anything!'); return { action: 'started', user }; }
  if (user.paused) return { action: 'paused_quiet', user };
  // 1.1.26: Terms/Privacy — until agreed, the assistant does not serve them beyond the
  // agreement prompt. Text/WhatsApp users reply AGREE (full text: reply TERMS); app users
  // get the popup, and AGREE works there too. The admin's own number is exempt.
  if (terms.needsAgree(user)) {
    addMessage(user.id, 'user_cmd', text || shownText, m.extId || null, chatId);
    if (/^agree\b/i.test(text)) {
      terms.recordAgree(user.id, channel);
      reply(user.id, 'Thank you — you agreed to the Terms of Use and Privacy Policy. Ask me anything!', 'welcome');
      return { action: 'terms_agreed', user };
    }
    if (/^(terms|privacy)\b/i.test(text)) { reply(user.id, terms.fullText()); return { action: 'terms_text', user }; }
    reply(user.id, terms.promptText(setting('assistant_name') || PRODUCT));
    return { action: 'terms_prompt', user };
  }
  // 1.1.46: a real-scene video waiting for YES VIDEO (approx cost was shown; nothing
  // spent yet). Bare YES is the video's unless a Google/order/site question also waits.
  if (text) {
    const pendingVideo = REALVID.pendingSpendFor(user.id);
    if (pendingVideo) {
      const d = parseDecision(text);
      const explicit = /\bvideo\b/i.test(text) && d;
      const others = INTEG.pendingGoogleFor(user.id) || orders.pendingFor(user.id) || S.waitingForUser(user.id).length;
      if (d && (explicit || !others)) {
        addMessage(user.id, 'user_cmd', text, m.extId || null, chatId);
        const decided = REALVID.decideSpend(user, d.yes);
        if (d.yes) {
          reply(user.id, 'Thank you — filming your real scenes now 🎬 It can take a few minutes; the video file will arrive here.');
          // fire and forget: filming takes minutes and must not block their other messages
          executePendingVideo(user, decided, channel, chatId, ssRoute, julietReplyTo).catch(e => log('gen', 'pending video failed:', e.message));
          return { action: 'video_confirmed', user, videoPending: decided };
        }
        reply(user.id, 'Okay, cancelled — nothing was spent. Say “canvas” if you want the free animated-stills version instead.');
        return { action: 'video_cancelled', user, videoPending: decided };
      }
      if (d && others && !explicit) {
        reply(user.id, 'Two things are waiting: reply YES VIDEO to make the real-scene video (approx cost was in my question), YES GOOGLE for the Google change, or YES ORDER for the order. NO VIDEO cancels the video.');
        return { action: 'video_which', user };
      }
    }
  }
  // 1.1.42: a Google change waiting for YES/NO (calendar/drive/contacts/tasks/
  // youtube/sheets/docs). On YES the server executes it and tells the result.
  // A bare YES is the Google change's unless an order/site question also waits —
  // then YES GOOGLE / YES ORDER says which.
  if (text) {
    const pendingGoogle = INTEG.pendingGoogleFor(user.id);
    if (pendingGoogle) {
      const d = parseDecision(text);
      const explicit = /\bgoogle\b/i.test(text) && d;
      const others = orders.pendingFor(user.id) || S.waitingForUser(user.id).length;
      if (d && (explicit || !others)) {
        addMessage(user.id, 'user_cmd', text, m.extId || null, chatId);
        if (d.yes) reply(user.id, 'Thank you — doing it in your Google account now.');
        const done = await INTEG.decideGoogle(user, d.yes);
        reply(user.id, done.resultText);
        addMessage(user.id, 'assistant', done.resultText, null, chatId);
        return { action: d.yes ? 'google_done' : 'google_cancelled', user, googleAction: done.action };
      }
      if (d && others && !explicit) {
        reply(user.id, `Two things are waiting: reply YES GOOGLE for the Google change (${pendingGoogle.summary}), or YES ORDER for the order. NO GOOGLE cancels the Google change.`);
        return { action: 'google_which', user };
      }
    }
  }
  // 1.1.26: an order waiting for YES/NO. A bare YES is the order's unless a site publish
  // question is also waiting — then YES ORDER / YES S<id> says which.
  if (text) {
    const pendingOrder = orders.pendingFor(user.id);
    if (pendingOrder) {
      const d = parseDecision(text);
      const explicit = /\border\b/i.test(text) && d;
      if (d && (explicit || !S.waitingForUser(user.id).length)) {
        addMessage(user.id, 'user_cmd', text, m.extId || null, chatId);
        const o = orders.decide(user, d.yes);
        if (d.yes) {
          reply(user.id, 'Thank you — placing your order now.');
          enqueueJob(user.id, `[The person replied YES and confirmed order #${o.id}: ${o.summary} — from ${o.store || 'the store'}, total ${o.total_text}. Place/book this now in the browser, exactly as confirmed, using their saved login/payment or the confirmed cash-to-driver/provider option. If the price, item/ride, or total has changed, do NOT order: call order_confirm again with the new details. When checkout/booking is done, call order_placed with order_id ${o.id} and the confirmation details in plain words.]`, null, channel, chatId, ssRoute, julietReplyTo);
          return { action: 'order_confirmed', user, order: o };
        }
        reply(user.id, 'Okay, cancelled — nothing was ordered.');
        return { action: 'order_cancelled', user, order: o };
      }
      if (d && S.waitingForUser(user.id).length && !explicit) {
        reply(user.id, `Two things are waiting: reply YES ORDER to place the order (${pendingOrder.summary}, total ${pendingOrder.total_text}), or YES S${S.waitingForUser(user.id)[0].id} to publish your site. NO ORDER cancels the order.`);
        return { action: 'order_which', user };
      }
    }
  }
  if (text && await siteDecision(user, text, { channel, ss: ssRoute })) return { action: 'site_decision', user };      // 1.0.2: the one YES for a publish
  if (word === 'HELP' || word === 'MENU') { reply(user.id, (channel === 'simplesender' ? (ssRoute?.private ? HELP_SS_PRIVATE : HELP_SS) : HELP)(setting('assistant_name') || PRODUCT)); return { action: 'help', user }; }
  if (word === 'NEW CHAT') {   // 1.1.27: a new chat becomes the default; the old one is kept in the app
    const c = createChat(user.id, '', { makeDefault: true });
    reply(user.id, 'New chat started — your texts and WhatsApp now go here. Your old chat is kept in the app under Chat. Your notes and reminders are kept too.');
    return { action: 'new_chat', user, chat: c };
  }
  if (word === 'RESET') { clearHistory(user.id, chatId); reply(user.id, 'Fresh start. Your notes and reminders are kept (text NOTES to see them).'); return { action: 'reset', user }; }
  if (word === 'NOTES' || word === 'MEMORY') {
    const notes = all('SELECT id, fact FROM memory WHERE user_id=? ORDER BY id LIMIT 30', user.id);
    reply(user.id, notes.length ? 'What I remember about you:\n' + notes.map(n => `${n.id}. ${n.fact}`).join('\n') + '\n\nText "forget 3" (any number) or FORGET ALL.' : 'I have no notes about you yet.');
    return { action: 'notes', user };
  }
  if (word === 'FORGET ALL') { const n = run('DELETE FROM memory WHERE user_id=?', user.id).changes; reply(user.id, `Done, I deleted ${n} note(s) about you.`); return { action: 'forget_all', user }; }
  const f = /^forget\s+#?(\d+)$/i.exec(text);
  if (f) { const n = run('DELETE FROM memory WHERE user_id=? AND id=?', user.id, Number(f[1])).changes; reply(user.id, n ? 'Deleted that note.' : 'I could not find that note (text NOTES to see the numbers).'); return { action: 'forget', user }; }

  addUsage(user.id, 'messages');
  const lim = dailyLimit(user), used = usageOf(user.id).messages;
  if (lim > 0 && used > lim) {
    if (used === lim + 1) reply(user.id, `You've reached today's limit of ${lim} messages. It resets at midnight.`);
    return { action: 'limit', user };
  }
  const inMsgId = addMessage(user.id, 'user', shownText, m.extId || null, chatId);
  if (channel !== 'text') run('UPDATE messages SET channel=?, credit_cost=?, ss_account_id=? WHERE id=?', channel, creditCost, ssRoute ? ssRoute.accountId : null, inMsgId);
  // 1.1.11: keep the media in the media store; the job carries tokens, the agent loads the bytes for the AI
  let jobText = shownText, jobMedia = null;
  if (media.length) {
    jobMedia = [];
    for (const mm of media.slice(0, 4)) {
      try {
        let buf = Buffer.from(mm.data, 'base64');
        if (!buf.length || buf.length > 26 * 1024 * 1024) continue;
        let name = mm.name || '', mime = mm.mime || '';
        // 1.1.20: a voice note is converted to MP3 once, here — the models open mp3 reliably
        // (Gemini refused an m4a as 'corrupted or malformed'); the original is kept when the
        // conversion cannot be done.
        if (mm.kind === 'audio' && mime !== 'audio/mpeg') {
          const mp3 = await audioToMp3(buf).catch(() => null);
          if (mp3 && mp3.length) { buf = mp3; mime = 'audio/mpeg'; name = name ? name.replace(/\.[\p{L}\d]{1,8}$/u, '') + '.mp3' : 'voice-note.mp3'; }
          // 1.1.22: a failed conversion used to be silent here (server logs only) — the note kept a
          // format a model may refuse, and nobody could see why some notes go unread. It is in the
          // dashboard Activity now, with ffmpeg's own reason.
          else audit('system', 'media.audio_unconverted', `${name || 'voice note'} (${mime}) kept in its original format — the MP3 conversion failed: ${lastConvertError || 'unknown reason'}`);
        }
        const ext = (name && /\.([\p{L}\d]{1,8})$/u.exec(name)?.[1]) || EXT_OF_MIME[mime] || 'bin';
        const saved = S.saveMedia(buf, { userId: user.id, ext, name: name || ('attachment.' + ext), kind: mm.kind, mime, direction: 'in', messageId: inMsgId });
        jobMedia.push({ token: saved.token, kind: mm.kind, name: name || 'attachment', mime });
      } catch {}
    }
    if (!jobMedia.length) { jobMedia = null; jobText = shownText + couldNotOpen(media[0].kind); }
  } else if (m.mediaFailed) jobText = shownText + couldNotOpen(m.mediaFailed);
  const jobId = enqueueJob(user.id, jobText, jobMedia, channel, chatId, ssRoute, julietReplyTo);
  return { action: 'run', user, jobId };
}

/** 1.0.2: a text typed in the person's web chat: exactly like a text from their phone (the answer is texted too). */
export function handleWebText(user, text, chatId = null, media = null) {
  // 1.1.41: attachments + recorded voice notes from the /me composer enter the
  // exact same incoming-media pipeline as WhatsApp/text media (saved direction
  // 'in', linked to the message, voice notes converted/transcribed by the brain).
  return handleIncoming({ phone: user.phone.startsWith('conv:') ? '' : user.phone, convId: user.conv_id || '', name: user.name || '', text, channel: 'web', chatId,
    ...(Array.isArray(media) && media.length ? { media } : {}),
    extId: 'web:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10) });
}

function adminCommand(text) {
  const t = text.trim();
  let m;
  if (/^pending$/i.test(t)) {
    const rows = all("SELECT id, phone, name, first_text FROM users WHERE status='pending' ORDER BY id LIMIT 20");
    return rows.length ? 'Waiting for approval:\n' + rows.map(r => `#${r.id} ${r.name && r.name !== r.phone ? r.name + ' ' : ''}${r.phone.startsWith('conv:') ? '' : r.phone} — "${String(r.first_text || '').slice(0, 60)}"`).join('\n') + '\nReply APPROVE <#> or BLOCK <#>.' : 'Nobody is waiting.';
  }
  if ((m = /^(approve|block)\s+#?(\+?[\d\s().-]+)$/i.exec(t))) {
    const raw = m[2].trim();
    const u = /^\d{1,6}$/.test(raw) ? userById(Number(raw)) : userByPhone(raw);
    if (!u) return `I can't find #${raw}. Text PENDING for the list.`;
    if (/^approve/i.test(m[1])) { approveAndWelcome(u.id, 'admin (by text)'); return `Approved ${publicUser(u).label}. They got the welcome text.`; }
    block(u.id, 'admin (by text)'); return `Blocked ${publicUser(u).label}.`;
  }
  return null;
}
