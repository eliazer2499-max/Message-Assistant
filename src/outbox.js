// Everything the assistant texts goes through here: replies, the waiting-for-approval line, welcome, reminders,
// admin codes and alerts. One sender at a time (the Messages page is one page); admin codes go first.
// If Messages is not connected, texts wait (they are not lost and no tries are used up).
import { all, get, run, now, log, audit } from './db.js';
import { userById, userByPhone } from './users.js';
import { resolveChatId } from './chats.js';
import { splitText } from './channels/gmweb.js';
import { cfg } from './config.js';
const splitPartsCount = (t) => Math.max(1, splitText(t || '').length);

let channel = null, timer = null, busy = false, onFail = null;
// stability: a text that failed to send waits a little before the next try (10 s, 30 s, 2, 5, 10 min) instead of burning all its
// tries in a few seconds; ordinary texts get 6 tries, sign-in codes and admin texts 3.
const RETRY_WAIT_MS = [10000, 30000, 120000, 300000, 600000];
const holdUntil = new Map();
const maxTries = (kind) => (kind === 'admin' || kind === 'code' ? 3 : 6);
const retryWait = (tries) => (cfg.testMode ? 20 : RETRY_WAIT_MS[Math.min(tries, RETRY_WAIT_MS.length) - 1]);
export const PRIORITY = { code: 0, admin: 1, reply: 5, busy: 4, waiting: 6, welcome: 5, reminder: 5, notice: 6, bulk: 8 };   // 1.1.26: bulk last — never starves live replies
export function attachChannel(ch, { onFailed } = {}) { channel = ch; onFail = onFailed || null; }
// 1.0.2: media = a picture/file on this server to attach (mediaUrl = its private link; 1.1.5: kept for the
// record only — the Messages driver NEVER texts it instead of the file any more)
// 1.1.24: channel 'whatsapp' rows go out through the person's WhatsApp agent (whatsapp.js registers
// its drain here — importing it would be a circle). Everything else is the Google Messages path, as before.
let whatsappDrain = null;
export function setWhatsappDrain(fn) { whatsappDrain = fn; }
// 1.1.31: channel 'simplesender' rows go out through simplesender.js (registered the same way).
let simplesenderDrain = null;
export function setSimplesenderDrain(fn) { simplesenderDrain = fn; }
// 1.1.48: channel 'juliet' rows go out through the person's Juliet agent (juliet.js registers its drain).
let julietDrain = null;
export function setJulietDrain(fn) { julietDrain = fn; }
export const CHANNELS = ['text', 'whatsapp', 'simplesender', 'juliet'];
export function enqueueText({ userId = null, toPhone = null, convId = null, text, kind = 'reply', priority = null, media = null, mediaUrl = null, channel = 'text', chatId = null, creditFree = false, ss = null, julietReplyTo = null }) {
  if ((!text || !String(text).trim()) && !media) return null;
  const u = userId ? userById(userId) : null;
  // 1.1.46: SimpleSender route — explicit {accountId,toPhone,fromNumber} wins.
  // With no explicit route, a SimpleSender reply follows the route that person
  // last texted on (system general vs a private owner's number), so reminders /
  // welcomes / tool questions stay on the right number. accountId 0 = system.
  let ssAccountId = null, ssToPhone = null, ssFromNumber = null;
  if (channel === 'simplesender') {
    if (ss && (ss.accountId !== undefined || ss.ownerId !== undefined)) {
      ssAccountId = Number(ss.accountId ?? ss.ownerId ?? 0) || 0;
      ssToPhone = ss.toPhone || toPhone || null;
      ssFromNumber = ss.fromNumber || null;
    } else if (u && u.last_ss_account_id !== null && u.last_ss_account_id !== undefined) {
      ssAccountId = Number(u.last_ss_account_id) || 0;
      ssToPhone = u.last_ss_to_phone || null;
      ssFromNumber = u.last_ss_from_number || null;
    } else ssAccountId = 0;
    if (!toPhone && ssToPhone) toPhone = ssToPhone;
  }
  // 1.1.27: every outgoing row belongs to a chat (the default — text & WhatsApp — unless
  // the job that produced it was in another chat), so the app shows it in the right place
  const cid = u ? resolveChatId(u.id, chatId) : null;
  const ch = CHANNELS.includes(channel) ? channel : 'text';
  const r = run('INSERT INTO outbox(user_id, to_phone, conv_id, text, kind, priority, status, created, media, media_url, channel, chat_id, credit_free, ss_account_id, ss_to_phone, ss_from_number, juliet_reply_to) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    userId, toPhone || (u && !u.phone.startsWith('conv:') && !u.phone.startsWith('ssguest:') ? u.phone : null), convId || (u ? u.conv_id : null), String(text || '').trim(), kind, priority ?? PRIORITY[kind] ?? 5, 'queued', now(), media, mediaUrl, ch, cid, creditFree ? 1 : 0, ssAccountId, ssToPhone, ssFromNumber,
    ch === 'juliet' && julietReplyTo !== null && julietReplyTo !== undefined ? String(julietReplyTo) : null);
  if (ch === 'whatsapp') { if (whatsappDrain) setImmediate(() => whatsappDrain().catch(() => {})); }
  else if (ch === 'simplesender') { if (simplesenderDrain) setImmediate(() => simplesenderDrain().catch(() => {})); }
  else if (ch === 'juliet') { if (julietDrain) setImmediate(() => julietDrain().catch(() => {})); }
  else setImmediate(drain);
  return Number(r.lastInsertRowid);
}
export function startOutbox(ms = 3000) { if (!timer) { timer = setInterval(drain, ms); timer.unref?.(); } }
export function stopOutbox() { if (timer) clearInterval(timer); timer = null; }
// 1.1.4: reactions are not texts — a small in-memory queue, worked off first in drain() (they should land while
// the person is still looking at their message). Best effort: two tries, then dropped; a restart forgets them.
const reactionQueue = [];
// 1.1.15: reactions were rationed to ONE per person per 10 minutes ("it reacts and reacts and
// reacts"). 1.1.22: FLS asked for the opposite — react MORE often, and a reaction that can't land
// must never become a text (below), so a missed one is silent instead of a flood. The rationing is
// gone; what stays is the queue rule that only a person's NEWEST pending reaction is kept (a newer
// message's reaction replaces one that hasn't gone out yet). A reaction that already landed can
// still be CHANGED: reacting again on the same message with a different emoji replaces it.
export function enqueueReaction({ userId, emoji }) {
  if (!userId || !emoji) return;
  const old = reactionQueue.findIndex(r => r.userId === userId);
  if (old >= 0) reactionQueue.splice(old, 1);            // only their newest message needs the reaction
  reactionQueue.push({ userId, emoji, tries: 0 });
  if (reactionQueue.length > 50) reactionQueue.splice(0, reactionQueue.length - 50);
  setImmediate(drain);
}
export const _reactions = () => reactionQueue.length;
async function drainReactions() {
  if (!channel || typeof channel.react !== 'function') { reactionQueue.length = 0; return; }
  while (reactionQueue.length) {
    const r = reactionQueue[0];
    const u = userById(r.userId);
    if (!u) { reactionQueue.shift(); continue; }
    try {
      const res = await channel.react({ convId: u.conv_id || null, phone: u.phone && !u.phone.startsWith('conv:') ? u.phone : null, emoji: r.emoji });
      // 1.1.14–1.1.21: no real reaction on that chat (SMS, or it didn't land) → the emoji went as a
      // tiny text, and 1.1.21 put the reason in the dashboard Activity log. 1.1.22: FLS reversed the
      // text fallback — "react to messages, not send a reaction". A reaction that can't land is now
      // dropped quietly; the ONLY trace is the Activity line (renamed, since no text is sent any
      // more), which names the step that failed so the landing itself can be fixed from evidence.
      if (res && res.ok === false) { log('outbox', `reaction ${r.emoji} for user ${r.userId} did not land (${res.reason || 'no reaction support'}) — no text sent`); audit('assistant', 'reaction.not_landed', `${r.emoji} for ${u.name || u.phone || ('user ' + r.userId)}: ${res.reason || 'no reaction support'}`); }
      reactionQueue.shift();
    } catch (e) {
      if (e.notConnected) return;                          // Messages is down: try again on the next drain
      r.tries++;
      if (r.tries >= 2) { reactionQueue.shift(); log('outbox', `reaction ${r.emoji} for user ${r.userId} dropped:`, String(e.message).slice(0, 120)); }
      else return;
    }
  }
}
export function pending() { return get("SELECT COUNT(*) AS n FROM outbox WHERE status IN ('queued','unconfirmed')").n; }
// 1.0.7: when to look again at a text Google Messages had not shown as sent (15 s, 30 s, 1, 2, 4, 8, 16 min, then given up)
export const CHECK_AFTER_MS = [15000, 30000, 60000, 120000, 240000, 480000, 960000];
let checkScale = 1; export function _setCheckScale(x) { checkScale = x; }
export async function drain() {
  if (busy || !channel) return; busy = true;
  try {
    for (;;) {
      if (channel.status().state !== 'connected') return;
      await drainReactions();                              // 1.1.4: reactions first — they are quick and time-sensitive
      if (await checkUnconfirmed()) continue;
      const tnow = Date.now();
      const m = all("SELECT * FROM outbox WHERE status='queued' AND COALESCE(channel,'text')='text' ORDER BY priority, id LIMIT 50").find(r => (holdUntil.get(r.id) || 0) <= tnow);
      if (!m) return;
      run("UPDATE outbox SET status='sending', tries=tries+1 WHERE id=?", m.id);
      const t0 = Date.now();
      try {
        const u = m.user_id ? userById(m.user_id) : null;
        if (m.user_id && !u) { run("UPDATE outbox SET status='cancelled' WHERE id=?", m.id); continue; }
        const known = !u && m.to_phone ? userByPhone(m.to_phone) : null;      // e.g. the admin, who also texts the assistant
        const convId = (u && u.conv_id) || m.conv_id || (known && known.conv_id) || null;
        const phone = m.to_phone || (u && !u.phone.startsWith('conv:') ? u.phone : null);
        const r = await channel.send({ convId, phone, text: m.text, skipParts: m.parts_done || 0, ...(m.media ? { media: m.media, mediaUrl: m.media_url } : {}) });
        run("UPDATE outbox SET status='sent', sent_at=?, conv_id=?, error=NULL WHERE id=?", now(), r.convId || convId, m.id);
        log('outbox', `#${m.id} (${m.kind}) sent in ${Date.now() - t0} ms, ${Math.round((Date.now() - m.created) / 100) / 10} s after it was queued`);
        if (u && r.convId && !u.conv_id) run('UPDATE users SET conv_id=? WHERE id=?', String(r.convId), u.id);
      } catch (e) {
        if (e.notConnected) { run("UPDATE outbox SET status='queued', tries=tries-1 WHERE id=?", m.id); return; }
        const done = e.partsDone ?? (m.parts_done || 0);     // parts already shown as sent (absolute)
        if (e.convId) run('UPDATE outbox SET conv_id=? WHERE id=?', String(e.convId), m.id);
        if (e.unconfirmed) {
          // it left the typing box but Google does not show it as sent: keep it, look at the chat again later, never type it twice
          run("UPDATE outbox SET status='unconfirmed', parts_done=?, check_text=?, checks=0, check_at=?, error=? WHERE id=?",
            done, String(e.partText || m.text), now() + CHECK_AFTER_MS[0] * checkScale, String(e.message).slice(0, 300), m.id);
          log('outbox', `#${m.id} not confirmed as sent yet (${e.message}); checking the chat again in ${CHECK_AFTER_MS[0] * checkScale / 1000} s`);
          return;
        }
        run('UPDATE outbox SET parts_done=? WHERE id=?', done, m.id);
        fail(m, e);
        return;     // try again on the next round (a short pause between tries)
      }
    }
  } finally { busy = false; }
}
// 1.1.7: when a picture / voice note finally cannot be sent, the person is told in plain words — never met
// with silence (they have no internet; a missing file with no word reads as "the assistant is ignoring me").
// At most one such note per person per 10 minutes, however many files failed.
const lastMediaNote = new Map();
function fail(m, e) {
  const tries = get('SELECT tries FROM outbox WHERE id=?', m.id).tries;
  log('outbox', `send #${m.id} failed (${tries}):`, e.message);
  // 1.1.15: a reaction text is fire-and-forget. A lone emoji often can't be found again in the chat
  // (Google shows it without a text bubble), so the confirm path judged it "missing" and re-sent it —
  // one reaction arrived as 👍 👍 👍 (up to 6 tries). Never resend a reaction; drop it quietly.
  if (m.kind === 'reaction') {
    holdUntil.delete(m.id);
    run("UPDATE outbox SET status='failed', error=? WHERE id=?", String(e.message).slice(0, 300), m.id);
    return;
  }
  const limit = m.media ? 3 : maxTries(m.kind);      // 1.1.7: files get 3 tries, not 6 — fail faster, tell the person sooner
  if (tries >= limit) {
    holdUntil.delete(m.id);
    run("UPDATE outbox SET status='failed', error=? WHERE id=?", String(e.message).slice(0, 300), m.id);
    audit('system', 'outbox.failed', `#${m.id} (${m.kind}): ${e.message}`);
    if (m.kind !== 'admin' && m.kind !== 'code') onFail?.(m, e);
    if (m.media && m.user_id) {
      const last = lastMediaNote.get(m.user_id) || 0;
      if (Date.now() - last > 600000) {
        lastMediaNote.set(m.user_id, Date.now());
        enqueueText({ userId: m.user_id, text: 'I tried to send you that picture / voice note, but it would not go through on text. Sorry about that — ask me again and I will try once more, or ask me anything else and I will answer in words.', kind: 'notice' });
      }
    }
  } else { holdUntil.set(m.id, Date.now() + retryWait(tries)); run("UPDATE outbox SET status='queued', error=? WHERE id=?", String(e.message).slice(0, 300), m.id); }
}
/** One due 'unconfirmed' text: look at its chat. Returns true when it handled one. */
async function checkUnconfirmed() {
  const m = get("SELECT * FROM outbox WHERE status='unconfirmed' AND COALESCE(channel,'text')='text' AND check_at<=? ORDER BY check_at LIMIT 1", now());
  if (!m || !channel.confirmSent) return false;
  let r;
  try { r = await channel.confirmSent({ convId: m.conv_id, text: m.check_text || m.text }); }
  catch (e) {
    if (e.notConnected) return false;
    r = 'pending'; log('outbox', `#${m.id} check failed:`, e.message);
  }
  const checks = (m.checks || 0) + 1;
  if (r === 'sent') {
    const total = splitPartsCount(m.text);
    const done = (m.parts_done || 0) + 1;
    if (done >= total) { run("UPDATE outbox SET status='sent', sent_at=?, parts_done=?, error=NULL WHERE id=?", now(), done, m.id); log('outbox', `#${m.id} confirmed as sent on check ${checks}`); }
    else { run("UPDATE outbox SET status='queued', parts_done=?, error=NULL WHERE id=?", done, m.id); log('outbox', `#${m.id} part ${done} confirmed; sending the rest`); }
  } else if (r === 'failed' || r === 'missing') {
    log('outbox', `#${m.id} ${r === 'failed' ? 'shows "not sent" in Google Messages' : 'is not in the chat'}; sending it again`);
    fail(m, new Error(r === 'failed' ? 'Google Messages shows the message as not sent' : 'the message never appeared in the chat'));
  } else if (checks >= CHECK_AFTER_MS.length) {
    run("UPDATE outbox SET status='failed', checks=?, error=? WHERE id=?", checks, 'still "sending" in Google Messages after about 30 minutes', m.id);
    audit('system', 'outbox.failed', `#${m.id} (${m.kind}): still sending in Google Messages after about 30 minutes`);
    if (m.kind !== 'admin' && m.kind !== 'code' && m.kind !== 'reaction') onFail?.(m, new Error('still sending in Google Messages'));
  } else {
    run('UPDATE outbox SET checks=?, check_at=? WHERE id=?', checks, now() + CHECK_AFTER_MS[checks] * checkScale, m.id);
    log('outbox', `#${m.id} still not shown as sent (check ${checks}); next look in ${CHECK_AFTER_MS[checks] * checkScale / 1000} s`);
  }
  return true;
}
export function recoverOutbox() { run("UPDATE outbox SET status='queued' WHERE status='sending'"); }
export function recent(limit = 50) { return all('SELECT id, user_id, kind, status, tries, created, sent_at, error, CASE WHEN media IS NOT NULL THEN \'[picture] \' ELSE \'\' END || substr(text,1,120) AS text FROM outbox ORDER BY id DESC LIMIT ?', limit); }
