// 1.0.2: the person's own web chat (Abish, Nov 8 2026: "when a user logs in with his phone number allow him to see
// his chat and as well chat from there").
//   - Sign-in: his phone number → a 6-digit code texted to him (10 min, one a minute, 5 an hour, newest only). The
//     answer is the same for every number, so nobody can find out who uses the assistant. Only APPROVED people.
//   - Its own cookie (msa_uid) and CSRF token, 30 days; it never opens the admin dashboard (that is msa_sid).
//   - What he sees is his own chat only: his texts and everything the assistant texted him (pictures too). A text
//     typed on the web goes through the same router as an RCS text: same commands, same one YES, same answers,
//     and the answer is texted to his phone too, so both stay the same.
import crypto from 'node:crypto';
import { all, get, run, now, setting, setSetting, audit, secret, setSecret, hasSecret, rememberSecret } from './db.js';
import { token, sha256, safeEqual, hashPassword, verifyPassword } from './crypto.js';
import { normalizePhone, userByPhone, userById, whenRemoved, publicUser, isAdminPhone, arrive, approve, accessEnded } from './users.js';
import * as INTEG from './integrations.js';
import { enqueueText } from './outbox.js';
import * as WA from './whatsapp.js';
import * as JULIET from './juliet.js';   // 1.1.48
import { alert } from './alerts.js';
import { AuthError } from './adminauth.js';
import * as terms from './terms.js';   // 1.1.26: agreement status on the account page
import { resolveChatId, listChats } from './chats.js';   // 1.1.27: multiple chats
import * as SITES from './sites.js';   // 1.1.27: My stuff (media + projects)
import * as SS from './simplesender.js';   // 1.1.31: OTP source + SimpleSender status
import * as MAIL from './mail.js';         // 1.1.31: outgoing email
import * as CREDITS from './credits.js';   // 1.1.31: balance on the account page
import * as GB from './guestbrowser.js';   // 1.1.50: user's own guest browser tab
import { yiddishEnabled } from './yiddishvoice.js';   // 1.1.53
import { localEnabled, localRouting } from './localbrain.js';   // 1.1.54

export const CODE_TTL = 10 * 60000;
export const SESSION_TTL = 30 * 24 * 3600000;
export const LIMITS = { gap: 60000, perPhoneHour: 5, perIpHour: 10, tries: 5, failsWindow: 15 * 60000, failsMax: 5, sendsPerMinute: 12 };
export const SAME = 'If that number uses this assistant, a 6-digit code is on its way.';
export const approvalNeeded = () => setting('new_accounts_approval') !== '0';   // 1.1.24: admin switch

export function enabled() { return setting('portal_enabled') !== '0'; }
// 1.1.25: how people may sign in — the admin's switches (Settings → People & accounts).
// The temporary password always works; the admin's own dashboard sign-in is separate and unchanged.
export const otpAllowed = () => setting('login_otp_enabled') !== '0';
export const julietOtpAllowed = () => setting('juliet_otp_enabled') !== '0';   // 1.1.49 admin switch, default on
export const passwordAllowed = () => setting('login_password_enabled') !== '0';
// 1.1.26: people only see what the admin allows — create-account and the vault are switches too
export const createAccountAllowed = () => setting('create_account_enabled') !== '0';
export const vaultAllowed = () => setting('vault_enabled') !== '0';
// 1.1.31: email sign-in exists only when the admin turned it on AND outgoing
// mail is set up — otherwise no email fields anywhere. Sign in with Google is
// offered when email is on + mail set up + the one-time Google key is saved.
export const emailAllowed = () => setting('email_login_enabled') === '1' && MAIL.configured();
export const emailPhoneVerifyRequired = () => setting('email_phone_verify_required') !== '0';
export function loginMethods() {
  const email = emailAllowed();
  return { otp: otpAllowed(), password: passwordAllowed(),
    email, email_password: email && passwordAllowed(), email_code: email && otpAllowed(),
    email_phone_verify_required: emailPhoneVerifyRequired(),
    google: email && INTEG.googleLoginReady(), google_enabled: INTEG.googleLoginEnabled(), google_key_ready: INTEG.googleSetup().ready,
    create_account: createAccountAllowed(), vault: vaultAllowed(), admin_code: setting('admin_code_enabled') !== '0',
    simplesender: SS.enabled() && SS.modeAllowsSystem(), juliet_otp: julietOtpAllowed(), temp: true };   // 1.1.46: PINs only ever use the system/general number
}
const otpOff = () => new AuthError(403, 'PIN sign-in is turned off by the admin. Use another way to sign in below.');
export function setEnabled(on, actor = 'admin') {
  setSetting('portal_enabled', on ? '1' : '0');
  if (!on) run('DELETE FROM user_sessions');
  audit(actor, 'portal.' + (on ? 'on' : 'off'), on ? 'people can sign in to their web chat' : 'web chat off; everyone signed out');
}
const count = (kind, k, since, ok = null) => get(`SELECT COUNT(*) AS n FROM attempts WHERE kind=? AND k=? AND ts>?${ok === null ? '' : ' AND ok=' + (ok ? 1 : 0)}`, kind, k, since).n;
const note = (kind, k, ok = 0) => run('INSERT INTO attempts(kind, k, ts, ok) VALUES(?,?,?,?)', kind, k, now(), ok ? 1 : 0);
const off = () => new AuthError(403, 'The web chat is turned off by the admin.');

/** A fresh 6-digit code for one purpose (login PIN, phone verify, email…). */
function makeCode(u, purpose = 'login', email = null) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const salt = token(12);
  run('UPDATE user_codes SET used=1 WHERE user_id=? AND used=0 AND COALESCE(purpose,\'login\')=?', u.id, purpose);
  run('INSERT INTO user_codes(user_id, phone, code_hash, created, expires, purpose, email) VALUES(?,?,?,?,?,?,?)',
    u.id, u.phone, salt + '$' + sha256(salt + code), now(), now() + CODE_TTL, purpose, email);
  return code;
}
/** 1.1.49: which OTP channels are REALLY connected for this account right now.
 *  Text only when a text route is connected (Google Messages state passed in by
 *  the server, or the SimpleSender system/general account ready when it is the
 *  PIN source); WhatsApp/Juliet only when that person connected them; email
 *  only when linked+verified and mail sign-in is set up. Nothing else is shown. */
export function otpChannels(u, gmState = null) {
  if (!u) return [];
  const out = [];
  const textReady = !!(u.phone && !String(u.phone).startsWith('conv:') && !String(u.phone).startsWith('ssguest:')
    && (SS.otpSource() === 'simplesender' ? SS.systemReady() : gmState === 'connected'));
  if (textReady) out.push('text');
  if (WA.isConnected(u.id)) out.push('whatsapp');
  if (julietOtpAllowed() && JULIET.isConnected(u.id)) out.push('juliet');
  if (emailAllowed() && emailUsable(u)) out.push('email');
  return out;
}
export const OTP_LABELS = { text: 'Text', whatsapp: 'WhatsApp', juliet: 'Juliet', email: 'Email' };
/** Make a fresh 6-digit PIN and send it on a CONNECTED channel only. */
async function sendPin(u, channel = 'text', purpose = 'login') {
  if (channel === 'email') {
    await sendEmailCode(u, u.email, purpose === 'login' ? 'email_login' : purpose,
      'Your sign-in code — Message Assistant', 'Here is your one-time sign-in code.');
    return { channel };
  }
  const code = makeCode(u, purpose);
  const text = channel === 'whatsapp' || channel === 'juliet'
    ? `Your one-time PIN is ${code}. It works for 10 minutes. If you did not ask for it, ignore this message.`
    : `Your web chat code is ${code}. It works for 10 minutes. If you did not ask for it, ignore this text.`;
  if (channel === 'whatsapp' || channel === 'juliet') {
    enqueueText({ userId: u.id, channel, kind: 'code', text }); return { channel };
  }
  return SS.sendOtpText({ userId: u.id, phone: u.phone, text });
}
/** Shared picker logic (sign-in + Google link): only connected channels are
 *  offered; one connected channel is used without asking; a spoofed/unconnected
 *  choice is never honored — the picker is shown again instead. */
async function pickAndSendPin(u, via, gmState, purpose = 'login') {
  const channels = otpChannels(u, gmState);
  if (!channels.length)
    return { none: true, channels, message: 'No connected way to send you a PIN right now. Use your password, or ask the admin to check the connections.' };
  if (channels.length > 1 && !channels.includes(via))
    return { choose: channels, message: 'Receive one-time PIN on ' + channels.map(c => OTP_LABELS[c]).join(' or ') + '?' };
  const channel = channels.includes(via) ? via : channels[0];
  const sent = await sendPin(u, channel, purpose);
  const label = OTP_LABELS[sent.channel] || sent.channel;
  return { channel: sent.channel, channels,
    message: sent.channel === 'text' ? 'A 6-digit PIN is on its way by text.'
      : sent.channel === 'email' ? 'A 6-digit code is on its way to your email.'
      : `A 6-digit PIN is on its way on ${label}.` };
}
export async function requestCode(rawPhone, ip, via = null, gmState = null) {
  if (!enabled()) throw off();
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError(400, 'Type your phone number with area code, e.g. +1 646 555 0100');
  const t = now();
  // 1.1.52: does this account have an admin-set temporary PIN? Checked when the
  // person types their number, so the "I have a temporary PIN" option can show
  // WITHOUT sending any OTP. Sends nothing; unknown numbers answer tmp_pin:false.
  if (via === 'tmp-check') {
    if (count('utmpcheck_ip', ip, t - 3600000) >= 30) throw new AuthError(429, 'Too many tries from here. Try again in an hour.');
    note('utmpcheck_ip', ip);
    const u0 = userByPhone(phone);
    return { tmp_pin: !!(u0 && u0.status === 'approved' && hasActiveUserTempPin(u0.id)), message: '' };
  }
  if (count('ucode_ip', ip, t - 3600000) >= LIMITS.perIpHour) throw new AuthError(429, 'Too many codes asked from here. Try again in an hour.');
  note('ucode_ip', ip);
  // 1.0.8: the admin signs in here too (his own chats + Manage system), even before he ever texted the assistant
  if (isAdminPhone(phone)) adminUser(phone);
  const u = userByPhone(phone);
  if (!u || u.status !== 'approved') {
    if (!otpAllowed()) throw otpOff();
    audit('anonymous', 'portal.code_unknown', `${phone.slice(0, 4)}… from ${ip}`); return { message: SAME };
  }
  // 1.1.52: an active per-person temporary PIN is offered alongside the OTP
  // channels (and instead of them when PIN sign-in is off) — regular sign-in,
  // no OTP sent. Only ever shown for an account that really has one active.
  const tmpPin = hasActiveUserTempPin(u.id);
  if (!otpAllowed()) {
    if (tmpPin) return { tmp_pin: true, no_channel: true,
      message: 'PIN sign-in is turned off, but the admin set a temporary PIN for your account — use "I have a temporary PIN" below.' };
    throw otpOff();
  }
  const last = get('SELECT created FROM user_codes WHERE user_id=? ORDER BY id DESC LIMIT 1', u.id);
  if (last && t - last.created < LIMITS.gap) return { message: SAME, tmp_pin: tmpPin };                    // same answer; no second code
  if (count('ucode_phone', phone, t - 3600000) >= LIMITS.perPhoneHour) return { message: SAME, tmp_pin: tmpPin };
  // 1.1.49 (FLS): picker shows ONLY connected channels — text only if a text
  // route is connected, WhatsApp/Juliet only if connected, email only if
  // linked. One connected channel = no picker. (As before, the choice itself
  // tells the caller this number is approved; FLS asked for the choice.)
  const channels = otpChannels(u, gmState);
  if (channels.length > 1 && !channels.includes(via))
    return { message: 'Receive one-time PIN on ' + channels.map(c => OTP_LABELS[c]).join(' or ') + '?', choose: channels, tmp_pin: tmpPin };
  if (!channels.length) {
    audit('system', 'portal.code_no_channel', `#${u.id}: no connected OTP channel (text route down, no WhatsApp/Juliet/email)`);
    return { message: tmpPin
        ? 'No connected way to send you a PIN right now — but the admin set a temporary PIN for your account. Use "I have a temporary PIN" below.'
        : 'No connected way to send you a PIN right now. Use your password below, or ask the admin to check the connections.',
      no_channel: true, tmp_pin: tmpPin };
  }
  note('ucode_phone', phone);
  const sent = await pickAndSendPin(u, via, gmState);
  audit('system', 'portal.code_sent', `#${u.id} by ${sent.channel}`);
  // single text channel, no pick made: SAME answer as for an unknown number
  return { message: sent.channel === 'text' && !via ? SAME : sent.message, channel: sent.channel, tmp_pin: tmpPin };
}
/** 1.0.8: the admin's own person row (approved), made the same way as when he first texts the assistant. */
export function adminUser(phone) {
  let u = userByPhone(phone);
  if (!u) { arrive({ phone, name: 'Admin', text: '' }); u = userByPhone(phone); }
  if (u && u.status !== 'approved') u = approve(u.id, 'system');
  return u;
}
/** Check a PIN for this person (marks it used). Throws with a plain message when it is wrong. */
function checkPin(u, code, ip, { mustBeApproved = true } = {}) {
  const t = now();
  if (count('ulogin_ip', ip, t - LIMITS.failsWindow, false) >= LIMITS.failsMax) throw new AuthError(429, 'Too many wrong tries. Wait 15 minutes.');
  const row = u && get("SELECT * FROM user_codes WHERE user_id=? AND used=0 AND COALESCE(purpose,'login')='login' ORDER BY id DESC LIMIT 1", u.id);
  const c = String(code || '').replace(/\D/g, '');
  if (!u || (mustBeApproved && u.status !== 'approved') || !row || row.expires < t || row.tries >= LIMITS.tries || c.length !== 6) {
    note('ulogin_ip', ip, 0);
    throw new AuthError(401, row && row.tries >= LIMITS.tries ? 'Too many wrong tries for this code. Ask for a new one.' : "That code isn't right, or it expired — try again.");
  }
  const [salt, h] = row.code_hash.split('$');
  if (!safeEqual(sha256(salt + c), h)) { run('UPDATE user_codes SET tries=tries+1 WHERE id=?', row.id); note('ulogin_ip', ip, 0); throw new AuthError(401, "That code isn't right — try again."); }
  run('UPDATE user_codes SET used=1 WHERE id=?', row.id); note('ulogin_ip', ip, 1);
  if (u) run('UPDATE users SET phone_verified_at=? WHERE id=?', now(), u.id);   // 1.1.31: the number was proven
}
export function verifyCode(rawPhone, code, ip, ua = '') {
  if (!enabled()) throw off();
  if (!otpAllowed()) throw otpOff();
  const phone = normalizePhone(rawPhone);
  const u = phone ? userByPhone(phone) : null;
  try { checkPin(u, code, ip); }
  catch (e) {
    // 1.1.49: the PIN may have been emailed (connected-channel picker) — that
    // code is purpose 'email_login'; accept it here too, same person only.
    if (!u || u.status !== 'approved' || !emailUsable(u)) throw e;
    checkEmailCode(u, code, ip, 'email_login');
  }
  return { ...makeSession(u, ip, ua, 'PIN'), user: u };
}
/** 1.0.8: a web-chat session for someone already proven (the admin from his dashboard). */
export function openSession(u, ip, ua = '') { return makeSession(u, ip, ua, 'from the admin dashboard'); }
function makeSession(u, ip, ua, via) {
  const id = token(32), csrf = token(18), t = now();
  run('INSERT INTO user_sessions(id, user_id, csrf, created, expires, ip, ua) VALUES(?,?,?,?,?,?,?)', sha256(id), u.id, csrf, t, t + SESSION_TTL, ip, String(ua).slice(0, 200));
  audit('user#' + u.id, 'portal.login', `${via} from ${ip}`);
  return { id, csrf };
}
/** The signed-in person, or null (expired, blocked, removed, or the web chat turned off). */
export function sessionFrom(id) {
  if (!id || !enabled()) return null;
  const s = get('SELECT * FROM user_sessions WHERE id=?', sha256(id));
  if (!s || s.expires < now()) return null;
  const u = userById(s.user_id);
  if (!u || u.status !== 'approved') return null;
  return { ...s, user: u };
}
export function endSession(id) { if (id) run('DELETE FROM user_sessions WHERE id=?', sha256(id)); }
export function endUserSessions(userId) { run('DELETE FROM user_sessions WHERE user_id=?', Number(userId)); }
whenRemoved(endUserSessions);
export function canSend(userId) {
  const k = String(userId);
  if (count('usend', k, now() - 60000) >= LIMITS.sendsPerMinute) return false;
  note('usend', k, 1); return true;
}

/** His own chat: his texts + what the assistant texted him (sent or waiting), oldest first.
 *  after = newer than this time (live updates); before = older than this time (1.0.8: "Show earlier", the whole history). */
export function chat(userId, after = 0, limit = 200, before = 0, chatId = null) {
  const u = userById(userId); if (!u) return [];
  const cid = resolveChatId(u.id, chatId);   // 1.1.27: one conversation at a time
  const b = Number(before) || 9e15, a = Number(after) || 0;
  // 1.1.41: media plays/views IN the chat — incoming voice notes/pictures on the
  // person's own bubbles, assistant-made audio/pictures/files on its bubbles.
  const mediaOf = (rows) => rows.map(m => {
    const ext = String(m.name || '').split('.').pop().toLowerCase();
    const kind = m.kind || (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) ? 'image'
      : ['mp3', 'm4a', 'ogg', 'wav', 'opus'].includes(ext) ? 'audio'
      : ['mp4', 'webm', 'mov'].includes(ext) ? 'video' : ext === 'pdf' ? 'pdf' : 'file');
    return { kind, name: m.name || 'file', url: m.expires > now() ? `/m/${m.token}/${encodeURIComponent(m.name || 'file')}` : null, expired: !(m.expires > now()) };
  });
  const mineRows = all("SELECT id, text, ts FROM messages WHERE user_id=? AND chat_id=? AND role IN ('user','user_cmd') AND ts>? AND ts<? ORDER BY id DESC LIMIT ?", u.id, cid, a, b, limit);
  const inMedia = all("SELECT token, name, kind, mime, created, expires, message_id FROM media WHERE user_id=? AND direction='in' AND created>? AND created<? ORDER BY created DESC LIMIT 400",
    u.id, a - 300000, Math.min(b, now() + 300000));
  const mine = mineRows.map(m => {
    let rows = inMedia.filter(x => x.message_id === m.id);
    if (!rows.length) {   // legacy rows saved before message_id: nearest unlinked, within 2 minutes
      const near = inMedia.filter(x => !x.message_id && Math.abs(x.created - m.ts) < 120000)
        .sort((x, y) => Math.abs(x.created - m.ts) - Math.abs(y.created - m.ts))[0];
      if (near) { rows = [near]; near.message_id = m.id; }
    }
    return { id: 'm' + m.id, who: 'me', text: m.text, ts: m.ts, media: mediaOf(rows) };
  });
  const out = all(`SELECT id, text, media_url, status, created FROM outbox WHERE (user_id=? OR (user_id IS NULL AND to_phone=?)) AND chat_id=? AND kind<>'code' AND status IN ('queued','sending','unconfirmed','sent') AND created>? AND created<? ORDER BY id DESC LIMIT ?`,
    u.id, u.phone, cid, a, b, limit)
    .map(o => {
      const tk = /\/m\/([A-Za-z0-9_-]{20,40})\//.exec(o.media_url || '');
      let media = [];
      if (tk) {
        const row = get('SELECT token, name, kind, mime, created, expires FROM media WHERE token=?', tk[1]);
        media = row ? mediaOf([row]) : [{ kind: 'image', name: 'picture', url: `/m/${tk[1]}/picture`, expired: false }];
      }
      const img = media.find(m => m.kind === 'image' && m.url)?.url || null;
      return { id: 'o' + o.id, who: 'bot', text: o.text || '', img, media, ts: o.created, status: o.status === 'sent' ? 'sent' : 'sending' };
    })
    .filter(o => o.text || o.img || (o.media && o.media.length));
  // his texts are kept in "messages"; older answers may only be there too (the outbox keeps 30 days)
  const oldBot = all("SELECT id, text, ts FROM messages WHERE user_id=? AND chat_id=? AND role='assistant' AND ts>? AND ts<? ORDER BY id DESC LIMIT ?", u.id, cid, a, b, limit)
    .filter(m => !out.some(o => o.text === m.text && Math.abs(o.ts - m.ts) < 600000)).map(m => ({ id: 'a' + m.id, who: 'bot', text: m.text, ts: m.ts, status: 'sent' }));
  return [...mine, ...out, ...oldBot].sort((x, y) => x.ts - y.ts || (x.who === 'me' ? -1 : 1)).slice(-limit);
}
/** 1.0.8: how much history there is (for "Show earlier"). 1.1.27: per chat. */
export function oldestTs(userId, chatId = null) {
  const u = userById(userId); if (!u) return 0;
  const cid = resolveChatId(u.id, chatId);
  const a = get("SELECT MIN(ts) AS t FROM messages WHERE user_id=? AND chat_id=?", u.id, cid)?.t || 0;
  const b = get("SELECT MIN(created) AS t FROM outbox WHERE user_id=? AND chat_id=? AND kind<>'code'", u.id, cid)?.t || 0;
  const both = [a, b].filter(Boolean);
  return both.length ? Math.min(...both) : 0;
}
/** 1.1.27: My stuff — ONLY what the assistant made for the person (pictures, audio,
 *  files it created/sent, sites/projects), newest first. 1.1.41 (FLS): incoming
 *  voice notes/media the person sent are NOT My stuff — they live in the chat.
 *  Only their own rows, ever. Media files expire after 7 days; the record stays
 *  and says so plainly instead of a dead link. */
export function myStuff(userId) {
  const u = userById(userId); if (!u) return { media: [], sites: [], sites_allowed: false };
  const media = all("SELECT token, name, kind, mime, direction, created, expires FROM media WHERE user_id=? AND (direction IS NULL OR direction<>'in') ORDER BY created DESC LIMIT 200", u.id)
    .map(m => {
      const ext = String(m.name || '').split('.').pop().toLowerCase();
      const kind = m.kind || (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) ? 'image'
        : ['mp3', 'm4a', 'ogg', 'wav', 'opus'].includes(ext) ? 'audio'
        : ['mp4', 'webm', 'mov'].includes(ext) ? 'video' : ext === 'pdf' ? 'pdf' : 'file');
      const alive = m.expires > now();
      return { name: m.name || 'file', kind, direction: m.direction || 'out', created: m.created,
        url: alive ? `/m/${m.token}/${encodeURIComponent(m.name || 'file')}` : null, expired: !alive };
    });
  const sitesAllowed = SITES.allowed(u);
  const sites = sitesAllowed ? SITES.listSites(u.id).map(x => ({ name: x.name, url: x.url, size: x.size, created: x.created, updated: x.updated })) : [];
  // projects that exist but are not published yet (their folders), when sites are allowed
  let projects = [];
  if (sitesAllowed) { try { projects = SITES.listProjects(u.id); } catch { projects = []; } }
  return { media, sites, projects, sites_allowed: sitesAllowed,
    note: 'Only files the assistant made for you are kept here. Pictures and files are kept for 7 days. After that the record stays here, but the file itself is gone — ask the assistant to make or send it again.' };
}
export { listChats };
export function me(s) {
  const p = publicUser(s.user);
  const g = INTEG.googleSetup();   // Google connect: the admin's client; ready only when it is also turned on
  const genabled = INTEG.googleEnabled();
  return { signed_in: true, csrf: s.csrf, name: (p.settings && p.settings.name) || p.name || '', phone: p.phone,
    is_admin: isAdminPhone(s.user.phone),                                   // 1.0.8: shows "Manage system"
    access_until: s.user.access_until || null, access_ended: accessEnded(s.user),
    connections: INTEG.list(s.user.id), google_ready: genabled && g.ready, google_enabled: genabled, oldest: oldestTs(s.user.id), chats: listChats(s.user.id),   // 1.1.27
    vault_enabled: vaultAllowed(), vault_card_enabled: vaultAllowed() && setting('vault_card_enabled') !== '0', create_account: createAccountAllowed(),   // 1.1.26: only allowed options are shown
    guest_browser_enabled: GB.allowedFor(s.user.id), guest_browser_assistant_help: GB.assistantHelp(),   // 1.1.50 Browser tab only when allowed
    yiddish_voice_enabled: yiddishEnabled(),   // 1.1.53 Yiddish voice card only when allowed
    local_brain_enabled: localEnabled() && localRouting() !== 'off',   // 1.1.54 local brain note only when allowed
    terms: terms.status(s.user),   // 1.1.26: popup until agreed
    whatsapp: WA.status(s.user.id),   // 1.1.24: status only, never the token
    juliet: JULIET.status(s.user.id),   // 1.1.48: status only, never the key/secret
    // 1.1.31: credits + email on the account page — only when the admin allows them
    credits: SS.enabled() && SS.modeAllowsSystem() ? CREDITS.statusFor(s.user) : null,
    simplesender: SS.userStatus(s.user.id),   // 1.1.46: only the allowed option(s): general and/or private
    email: emailAllowed() ? { address: s.user.email || '', verified: !!s.user.email_verified_at,
      phone_verified: !!s.user.phone_verified_at, phone_verify_required: emailPhoneVerifyRequired() } : null,
    login: { ...loginMethods(), password_set: hasUserPassword(s.user.id),
      google_linked: !!s.user.google_sub, google_email: s.user.google_email || '' } };   // 1.1.25
}

// ---------- 1.1.24: user accounts ----------
// An account IS the person's existing row (keyed by phone number): history, notes, reminders,
// vault, own AI keys and sites all keep working unchanged — creating an account links to that
// row, it never wipes or duplicates it. Creating an account does not by itself prove the number:
// signing in still needs the PIN sent to that number (or the admin's temporary password).
export function createAccount(rawPhone, rawName, ip) {
  if (!enabled()) throw off();
  if (!createAccountAllowed()) throw new AuthError(403, 'New accounts are turned off by the admin.');
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError(400, 'Type your phone number with area code, e.g. +1 646 555 0100');
  const name = String(rawName || '').trim().slice(0, 80);
  if (!name) throw new AuthError(400, 'Type your name.');
  const t = now();
  if (count('ucreate_ip', ip, t - 3600000) >= 10) throw new AuthError(429, 'Too many accounts asked from here. Try again in an hour.');
  note('ucreate_ip', ip);
  if (isAdminPhone(phone)) adminUser(phone);
  let u = userByPhone(phone);
  if (u) {
    if (u.status === 'blocked') throw new AuthError(403, 'This number is blocked. Please contact the admin.');
    run("UPDATE users SET account=1, name=CASE WHEN COALESCE(name,'')='' THEN ? ELSE name END WHERE id=?", name, u.id);
    u = userById(u.id);
    if (u.status === 'pending' && !approvalNeeded()) { u = approve(u.id, 'system'); audit('system', 'account.created', `#${u.id} ${phone} (approval off)`); }
    else audit('anonymous', 'account.exists', `#${u.id} ${phone} (${u.status})`);
  } else {
    const status = approvalNeeded() ? 'pending' : 'approved';
    const r = run('INSERT INTO users(phone, name, status, created, last_seen, account, approved_at) VALUES(?,?,?,?,?,1,?)',
      phone, name, status, t, t, status === 'approved' ? t : null);
    u = userById(Number(r.lastInsertRowid));
    audit('anonymous', 'account.created', `#${u.id} ${phone} (${status})`);
    if (status === 'pending')
      alert('info', `New account waiting for approval: ${name} (#${u.id}, ${phone}). Approve in the dashboard, or reply APPROVE ${u.id} / BLOCK ${u.id}.`, { key: 'new-account-' + u.id });
  }
  // 1.1.28: no agreement at creation — the terms popup shows on their first login.
  return { status: u.status, message: u.status === 'approved'
    ? 'Your account is ready. Sign in with your phone number — we send you a one-time PIN.'
    : 'Your account is created and waiting for the admin to approve it. You will get a text as soon as you are approved.' };
}

// ---------- 1.1.24: the admin's temporary login password ----------
// Set in admin for a few minutes; while it lives, ANY number can sign in with phone + this
// password instead of a PIN — so login works even when Google Messages is down and no PIN can
// be texted. Only a scrypt hash is stored (sealed), it expires by itself, tries are rate-limited,
// and setting it / every use is in Activity — the password itself never is.
const TEMP_SEC = 'temp_login_password_hash';
export function setTempPassword(pw, minutes = 10, actor = 'admin') {
  pw = String(pw || '');
  if (pw.length < 6) throw new AuthError(400, 'The temporary password needs at least 6 characters.');
  if (pw.length > 100) throw new AuthError(400, 'That temporary password is too long.');
  const mins = [5, 10, 15].includes(Number(minutes)) ? Number(minutes) : Math.max(1, Math.min(60, parseInt(minutes, 10) || 10));
  setSecret(TEMP_SEC, hashPassword(pw)); rememberSecret(pw);
  setSetting('temp_login_expires', String(now() + mins * 60000));
  audit(actor, 'login.temp_set', `temporary login password set for ${mins} minutes (any number)`);
  return tempStatus();
}
export function cancelTempPassword(actor = 'admin') {
  setSecret(TEMP_SEC, ''); setSetting('temp_login_expires', '0');
  audit(actor, 'login.temp_cancelled', 'temporary login password cancelled');
  return tempStatus();
}
export function tempStatus() {
  const expires = Number(setting('temp_login_expires')) || 0;
  const active = expires > now() && !!secret(TEMP_SEC);
  return { active, expires: active ? expires : null, minutes_left: active ? Math.max(1, Math.ceil((expires - now()) / 60000)) : 0 };
}
export function loginWithTemp(rawPhone, pw, ip, ua = '') {
  if (!enabled()) throw off();
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError(400, 'Type your phone number with area code, e.g. +1 646 555 0100');
  if (count('temp_ip', ip, now() - LIMITS.failsWindow, false) >= LIMITS.failsMax ||
      count('temp_phone', phone, now() - LIMITS.failsWindow, false) >= LIMITS.failsMax)
    throw new AuthError(429, 'Too many wrong tries. Wait 15 minutes.');
  const st = tempStatus();
  const ok = st.active && verifyPassword(String(pw || ''), secret(TEMP_SEC));
  if (!ok) {
    note('temp_ip', ip, 0); note('temp_phone', phone, 0);
    audit('anonymous', 'login.temp_failed', `${phone} from ${ip}${st.active ? '' : ' (no temporary password is set, or it expired)'}`);
    throw new AuthError(401, 'Incorrect temporary PIN — try again. It may have expired.');
  }
  if (isAdminPhone(phone)) adminUser(phone);
  let u = userByPhone(phone);
  if (!u) {
    // a brand-new number with the admin's temporary password: make the account, under the same
    // approval rule as Create new account
    const status = approvalNeeded() ? 'pending' : 'approved';
    const r = run('INSERT INTO users(phone, name, status, created, last_seen, account, approved_at) VALUES(?,?,?,?,?,1,?)',
      phone, '', status, now(), now(), status === 'approved' ? now() : null);
    u = userById(Number(r.lastInsertRowid));
    audit('system', 'account.created', `#${u.id} ${phone} (${status}, by temporary password)`);
  }
  if (u.status === 'blocked') { audit('anonymous', 'login.temp_blocked', `${phone} from ${ip}`); throw new AuthError(403, 'This number is blocked. Please contact the admin.'); }
  if (u.status !== 'approved') {
    audit('anonymous', 'login.temp_pending', `${phone} from ${ip} (waiting for approval)`);
    throw new AuthError(403, 'Your account is waiting for the admin to approve it. You will get a text as soon as you are approved.');
  }
  note('temp_ip', ip, 1);
  audit('user#' + u.id, 'login.temp_used', `${phone} from ${ip}`);
  return { ...makeSession(u, ip, ua, 'temporary password'), user: u };
}

// ---------- 1.1.52: admin-set temporary PIN for ONE person (FLS) ----------
// "Allow admin to set a tmp pin for a user where he can login regular without
// the real sent otp." Distinct from the global temporary PIN above (any number,
// a few minutes, at /admin Sign in as user — unchanged). This one is per
// person: admin sets it in People → person, the person signs in on the REGULAR
// sign-in page with phone + this PIN, no OTP is sent, and it opens only their
// own page — never admin, even for the admin's own number. Only a scrypt hash
// is stored (constant-time verify, like passwords); the PIN itself is never
// shown again, logged, or audited. Expiry: 1 hour / 24 hours (default) /
// 7 days / until removed. Optional one-time use. Wrong tries count toward the
// IP block in server.js (this path is NOT exempt like the global temp PIN)
// and 10 wrong tries lock this PIN until the admin sets a new one.
export const USER_TEMP_PIN_EXPIRIES = { '1h': 3600000, '24h': 24 * 3600000, '7d': 7 * 24 * 3600000, never: null };
export const USER_TEMP_PIN_MAX_TRIES = 10;
const userTempPinRow = (userId) => get('SELECT * FROM user_temp_pins WHERE user_id=?', Number(userId)) || null;
const userTempPinActive = (row) => !!(row && !row.locked && (!row.expires || row.expires > now()));
export function hasActiveUserTempPin(userId) { return userTempPinActive(userTempPinRow(userId)); }
/** Admin-facing status: active/expired/locked, expiry, last used — never the PIN. */
export function userTempPinStatus(userId) {
  const row = userTempPinRow(userId);
  if (!row) return { set: false, active: false, expires: null, one_time: false, last_used_at: null, locked: false, failed_tries: 0 };
  const expired = !!(row.expires && row.expires <= now());
  return { set: true, active: userTempPinActive(row), expired, locked: !!row.locked,
    expires: row.expires || null, one_time: !!row.one_time,
    created: row.created || null, last_used_at: row.last_used_at || null,
    failed_tries: row.failed_tries || 0 };
}
function validateUserTempPin(pin) {
  const p = String(pin ?? '').trim();
  if (!/^\d{4,8}$/.test(p)) throw new AuthError(400, 'The temporary PIN must be 4 to 8 digits.');
  if (/^(\d)\1+$/.test(p)) throw new AuthError(400, 'That PIN is too easy to guess (all the same digit). Pick a different one.');
  if ('0123456789'.includes(p) || '9876543210'.includes(p))
    throw new AuthError(400, 'That PIN is too easy to guess (digits in a row). Pick a different one.');
  return p;
}
/** Admin sets/changes one person's temporary PIN. generate=true makes a random
 *  6-digit PIN and returns it ONCE (to give to the person); a typed PIN is
 *  never returned or shown again. Setting a new PIN clears any lockout. */
export function setUserTempPin(userId, { pin = '', generate = false, expiry = '24h', one_time = false } = {}, actor = 'admin') {
  const u = userById(Number(userId));
  if (!u) throw new AuthError(404, 'That person was not found.');
  if (!(expiry in USER_TEMP_PIN_EXPIRIES))
    throw new AuthError(400, 'Pick how long the temporary PIN works: 1 hour, 24 hours, 7 days, or until removed.');
  let generated = null;
  let p;
  if (generate) {
    do { p = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }
    while (/^(\d)\1+$/.test(p) || '0123456789'.includes(p) || '9876543210'.includes(p));
    generated = p;
  } else p = validateUserTempPin(pin);
  const t = now();
  const expires = USER_TEMP_PIN_EXPIRIES[expiry] ? t + USER_TEMP_PIN_EXPIRIES[expiry] : null;
  const had = !!userTempPinRow(u.id);
  run(`INSERT INTO user_temp_pins(user_id, pin_hash, expires, one_time, created, updated, last_used_at, failed_tries, locked)
       VALUES(?,?,?,?,?,?,NULL,0,0)
       ON CONFLICT(user_id) DO UPDATE SET pin_hash=excluded.pin_hash, expires=excluded.expires,
         one_time=excluded.one_time, updated=excluded.updated, last_used_at=NULL, failed_tries=0, locked=0`,
    u.id, hashPassword(p), expires, one_time ? 1 : 0, t, t);
  rememberSecret(p);
  audit(actor, 'login.user_temp_pin_set',
    `#${u.id} temporary sign-in PIN ${had ? 'changed' : 'set'} (${expiry === 'never' ? 'until removed' : 'expires in ' + expiry}${one_time ? ', one-time use' : ''})`);
  return { temp_pin: userTempPinStatus(u.id), ...(generated ? { generated_pin: generated } : {}) };
}
export function removeUserTempPin(userId, actor = 'admin') {
  const u = userById(Number(userId));
  if (!u) throw new AuthError(404, 'That person was not found.');
  const r = run('DELETE FROM user_temp_pins WHERE user_id=?', u.id);
  if (Number(r.changes || 0)) audit(actor, 'login.user_temp_pin_removed', `#${u.id} temporary sign-in PIN removed`);
  return { temp_pin: userTempPinStatus(u.id) };
}
whenRemoved((uid) => { try { run('DELETE FROM user_temp_pins WHERE user_id=?', Number(uid)); } catch {} });
/** Regular sign-in with phone + the admin-set temporary PIN. No OTP sent.
 *  Normal user session only — never admin, even for the admin's own number. */
export function loginWithUserTempPin(rawPhone, pin, ip, ua = '') {
  if (!enabled()) throw off();
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError(400, 'Type your phone number with area code, e.g. +1 646 555 0100');
  if (count('utemppin_ip', ip, now() - LIMITS.failsWindow, false) >= LIMITS.failsMax ||
      count('utemppin_phone', phone, now() - LIMITS.failsWindow, false) >= LIMITS.failsMax)
    throw new AuthError(429, 'Too many wrong tries. Wait 15 minutes.');
  const u = userByPhone(phone);
  const row = u ? userTempPinRow(u.id) : null;
  const fail = (why, message) => {
    note('utemppin_ip', ip, 0); note('utemppin_phone', phone, 0);
    audit('anonymous', 'login.user_temp_pin_failed', `${phone} from ${ip} (${why})`);
    throw new AuthError(401, message);
  };
  if (!u || u.status !== 'approved' || !row)
    fail('no temporary PIN for this account', 'That temporary PIN is not right, or it expired — try again, or sign in with a one-time PIN.');
  if (row.locked)
    fail('locked after too many wrong tries', 'This temporary PIN is locked after too many wrong tries. Ask the admin to set a new one, or sign in with a one-time PIN.');
  if (row.expires && row.expires <= now())
    fail('expired', 'That temporary PIN expired. Ask the admin to set a new one, or sign in with a one-time PIN.');
  const p = String(pin ?? '').trim();
  if (!/^\d{4,8}$/.test(p) || !verifyPassword(p, row.pin_hash)) {
    const tries = (row.failed_tries || 0) + 1;
    const lock = tries >= USER_TEMP_PIN_MAX_TRIES;
    run('UPDATE user_temp_pins SET failed_tries=?, locked=? WHERE user_id=?', tries, lock ? 1 : 0, u.id);
    if (lock) audit('system', 'login.user_temp_pin_locked', `#${u.id} temporary sign-in PIN locked after ${tries} wrong tries`);
    fail(lock ? 'wrong PIN, now locked' : 'wrong PIN',
      lock ? 'That temporary PIN is not right, and it is now locked after too many wrong tries. Ask the admin to set a new one.'
           : 'That temporary PIN is not right — try again.');
  }
  note('utemppin_ip', ip, 1);
  if (row.one_time) {
    run('DELETE FROM user_temp_pins WHERE user_id=?', u.id);
    audit('user#' + u.id, 'login.user_temp_pin_used', `${phone} from ${ip} (one-time PIN, now removed)`);
  } else {
    run('UPDATE user_temp_pins SET last_used_at=?, failed_tries=0 WHERE user_id=?', now(), u.id);
    audit('user#' + u.id, 'login.user_temp_pin_used', `${phone} from ${ip}`);
  }
  return { ...makeSession(u, ip, ua, 'temporary PIN (admin-set)'), user: u };
}

// ---------- 1.1.25: the person's own login password ----------
// Set in their Login section when the admin allows password sign-in. Only a scrypt hash is
// stored (sealed, like the temporary password); tries are rate-limited; set/change/use and
// failures are in Activity — the password itself never is. Turning password sign-in off in
// admin stops existing passwords from working but does not delete them.
const PW_SEC = (id) => 'user_password_hash_' + Number(id);
export const hasUserPassword = (userId) => hasSecret(PW_SEC(userId));
whenRemoved((uid) => setSecret(PW_SEC(uid), ''));
export function setUserPassword(userId, pw, current = '') {
  if (!passwordAllowed()) throw new AuthError(403, 'Password sign-in is turned off by the admin.');
  pw = String(pw || '');
  if (pw.length < 8) throw new AuthError(400, 'Your password needs at least 8 characters.');
  if (pw.length > 100) throw new AuthError(400, 'That password is too long.');
  const had = hasUserPassword(userId);
  if (had && !verifyPassword(String(current || ''), secret(PW_SEC(userId))))
    throw new AuthError(401, 'Type your current password to change it.');
  setSecret(PW_SEC(userId), hashPassword(pw)); rememberSecret(pw);
  audit('user#' + userId, had ? 'login.password_changed' : 'login.password_set', 'own login password ' + (had ? 'changed' : 'set'));
  return { password_set: true };
}
export function clearUserPassword(userId, current = '') {
  if (!hasUserPassword(userId)) return { password_set: false };
  if (!verifyPassword(String(current || ''), secret(PW_SEC(userId))))
    throw new AuthError(401, 'Type your current password to remove it.');
  setSecret(PW_SEC(userId), '');
  audit('user#' + userId, 'login.password_removed', 'own login password removed');
  return { password_set: false };
}
export function loginWithPassword(rawPhone, pw, ip, ua = '') {
  if (!enabled()) throw off();
  if (!passwordAllowed()) throw new AuthError(403, 'Password sign-in is turned off by the admin. Use another way to sign in below.');
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError(400, 'Type your phone number with area code, e.g. +1 646 555 0100');
  if (count('upass_ip', ip, now() - LIMITS.failsWindow, false) >= LIMITS.failsMax ||
      count('upass_phone', phone, now() - LIMITS.failsWindow, false) >= LIMITS.failsMax)
    throw new AuthError(429, 'Too many wrong tries. Wait 15 minutes.');
  const u = userByPhone(phone);
  const ok = !!(u && u.status === 'approved' && hasUserPassword(u.id) && verifyPassword(String(pw || ''), secret(PW_SEC(u.id))));
  if (!ok) {
    note('upass_ip', ip, 0); note('upass_phone', phone, 0);
    audit('anonymous', 'login.password_failed', `${phone} from ${ip}`);
    throw new AuthError(401, 'Incorrect phone number or password — try again. If you never set a password, sign in with a one-time PIN first, then set one under Login.');
  }
  note('upass_ip', ip, 1);
  return { ...makeSession(u, ip, ua, 'password'), user: u };
}

// ---------- 1.1.25: Sign in with Google, linked to a phone-number account ----------
// Google proves who the person is; the account is still their phone number (no phone-less
// accounts, ever). First time: they type their number and prove it with the normal one-time
// PIN (or the admin's temporary password), then the Google identity is linked to that number.
// After that, Google sign-in goes straight to the account. Approval rules apply as always.
const GOOGLE_LINK_TTL = 15 * 60000;
const userByGoogleSub = (sub) => get('SELECT * FROM users WHERE google_sub=?', String(sub)) || null;
export function googleLogin(identity, ip, ua = '') {
  if (!enabled()) throw off();
  if (!INTEG.googleLoginEnabled()) throw new AuthError(403, 'Google sign-in is turned off by the admin.');
  if (!emailAllowed()) throw new AuthError(403, 'Google sign-in needs email sign-in turned on and outgoing email set up (Settings → Email).');
  const u = userByGoogleSub(identity.sub);
  if (u) {
    if (u.status === 'blocked') throw new AuthError(403, 'This number is blocked. Please contact the admin.');
    if (u.status !== 'approved') throw new AuthError(403, 'Your account is waiting for the admin to approve it. You will get a text as soon as you are approved.');
    return { ...makeSession(u, ip, ua, 'Google'), user: u };
  }
  run('DELETE FROM google_pending_links WHERE expires<?', now());
  const raw = token(24);
  run('INSERT INTO google_pending_links(id, sub, email, name, created, expires) VALUES(?,?,?,?,?,?)',
    sha256(raw), String(identity.sub), String(identity.email || '').slice(0, 200), String(identity.name || '').slice(0, 80), now(), now() + GOOGLE_LINK_TTL);
  audit('anonymous', 'login.google_new', `Google sign-in not linked to a number yet, from ${ip}`);
  return { needs_phone: true, link_token: raw, email: identity.email || '' };
}
function pendingLink(raw) {
  const row = raw ? get('SELECT * FROM google_pending_links WHERE id=?', sha256(String(raw))) : null;
  if (!row || row.expires < now()) throw new AuthError(400, 'This Google sign-in is old. Tap Sign in with Google again.');
  return row;
}
/** The account row for this number, made if needed under the same approval rule as Create account. */
function accountForPhone(phone, name = '') {
  if (isAdminPhone(phone)) adminUser(phone);
  let u = userByPhone(phone);
  if (!u) {
    const status = approvalNeeded() ? 'pending' : 'approved';
    const r = run('INSERT INTO users(phone, name, status, created, last_seen, account, approved_at) VALUES(?,?,?,?,?,1,?)',
      phone, String(name || '').slice(0, 80), status, now(), now(), status === 'approved' ? now() : null);
    u = userById(Number(r.lastInsertRowid));
    audit('system', 'account.created', `#${u.id} ${phone} (${status}, by Google sign-in)`);
    if (status === 'pending')
      alert('info', `New account waiting for approval: ${name || phone} (#${u.id}, ${phone}). Approve in the dashboard, or reply APPROVE ${u.id} / BLOCK ${u.id}.`, { key: 'new-account-' + u.id });
  }
  return u;
}
/** Send the proof PIN for linking Google to this number (text, or WhatsApp if connected). */
export async function requestGoogleLinkCode(rawToken, rawPhone, ip, via = null, gmState = null) {
  if (!enabled()) throw off();
  if (!otpAllowed()) throw new AuthError(403, 'PIN sign-in is turned off by the admin. Prove your number with the temporary PIN at /admin (Sign in as user) instead.');
  pendingLink(rawToken);
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError(400, 'Type your phone number with area code, e.g. +1 646 555 0100');
  if (count('ucode_ip', ip, now() - 3600000) >= LIMITS.perIpHour) throw new AuthError(429, 'Too many codes asked from here. Try again in an hour.');
  note('ucode_ip', ip);
  const link = pendingLink(rawToken);
  const u = accountForPhone(phone, link.name);
  if (u.status === 'blocked') throw new AuthError(403, 'This number is blocked. Please contact the admin.');
  const last = get('SELECT created FROM user_codes WHERE user_id=? ORDER BY id DESC LIMIT 1', u.id);
  if (last && now() - last.created < LIMITS.gap) return { message: SAME };
  if (count('ucode_phone', phone, now() - 3600000) >= LIMITS.perPhoneHour) return { message: SAME };
  const sent = await pickAndSendPin(u, via, gmState);
  if (sent.choose || sent.none) return sent;
  note('ucode_phone', phone);
  audit('system', 'login.google_link_code', `#${u.id} by ${sent.channel}`);
  return { message: sent.message, channel: sent.channel };
}
/** Prove the number (PIN or temporary password) and link this Google identity to it. */
export function linkGoogle(rawToken, { phone: rawPhone, code = '', temp_password = '' } = {}, ip, ua = '') {
  if (!enabled()) throw off();
  const link = pendingLink(rawToken);
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError(400, 'Type your phone number with area code, e.g. +1 646 555 0100');
  const u = accountForPhone(phone, link.name);
  if (u.status === 'blocked') throw new AuthError(403, 'This number is blocked. Please contact the admin.');
  if (temp_password) {
    const st = tempStatus();
    if (!(st.active && verifyPassword(String(temp_password), secret(TEMP_SEC)))) {
      note('temp_ip', ip, 0); note('temp_phone', phone, 0);
      audit('anonymous', 'login.temp_failed', `${phone} from ${ip} (Google link)`);
      throw new AuthError(401, 'Incorrect temporary PIN — try again. It may have expired.');
    }
    audit('user#' + u.id, 'login.temp_used', `${phone} from ${ip} (Google link)`);
  } else {
    if (!otpAllowed()) throw new AuthError(403, 'PIN sign-in is turned off by the admin. Prove your number with the temporary PIN at /admin (Sign in as user) instead.');
    checkPin(u, code, ip, { mustBeApproved: false });   // a pending account may link; it just can't sign in yet
  }
  const other = userByGoogleSub(link.sub);
  if (other && other.id !== u.id) throw new AuthError(409, 'That Google account is already linked to another phone number.');
  if (u.google_sub && u.google_sub !== link.sub) throw new AuthError(409, 'This phone number is already linked to a different Google account.');
  run('UPDATE users SET google_sub=?, google_email=?, account=1 WHERE id=?', link.sub, link.email || '', u.id);
  run('DELETE FROM google_pending_links WHERE id=?', link.id);
  audit('user#' + u.id, 'login.google_linked', `${phone} linked to Google`);
  const fresh = userById(u.id);
  if (fresh.status !== 'approved')
    return { pending: true, message: 'Google is linked to your number. Your account is waiting for the admin to approve it — you will get a text as soon as you are approved.' };
  return { ...makeSession(fresh, ip, ua, 'Google (first link)'), user: fresh };
}

// ---------- 1.1.31: email sign-in + create account with email ----------
// Email is LINKED to the phone-number account — there are never phone-less
// accounts. Email sign-in (password or emailed code) needs: email verified by
// an emailed code, and — when the admin requires it — the phone proven by a
// PIN (phone_verified_at). That stops someone who only knows a phone number
// from attaching their email + password to it. Duplicate email = plain error.
export const normalizeEmail = (raw) => {
  const e = String(raw || '').trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length <= 200 ? e : '';
};
export const userByEmail = (email) => {
  const e = normalizeEmail(email);
  return e ? get('SELECT * FROM users WHERE email=?', e) || null : null;
};
function assertEmailAllowed() {
  if (!enabled()) throw off();
  if (!emailAllowed()) throw new AuthError(403, 'Email sign-in is turned off by the admin.');
}
const EMAIL_HEADINGS = { email_verify: 'Verify your email', email_login: 'Your sign-in code',
  password_reset: 'Reset your password' };
async function sendEmailCode(u, email, purpose, subject, line) {
  const code = makeCode(u, purpose, email);
  // 1.1.32: designed HTML + plain-text fallback are built in mail.js.
  await MAIL.sendMail({ to: email, subject, heading: EMAIL_HEADINGS[purpose] || '', intro: line, code }, purpose);
  return code;
}
function checkEmailCode(u, code, ip, purpose) {
  const t = now();
  if (count('ulogin_ip', ip, t - LIMITS.failsWindow, false) >= LIMITS.failsMax)
    throw new AuthError(429, 'Too many wrong tries. Wait 15 minutes.');
  const row = u && get('SELECT * FROM user_codes WHERE user_id=? AND used=0 AND purpose=? ORDER BY id DESC LIMIT 1', u.id, purpose);
  const c = String(code || '').replace(/\D/g, '');
  if (!u || !row || row.expires < t || row.tries >= LIMITS.tries || c.length !== 6) {
    note('ulogin_ip', ip, 0);
    throw new AuthError(401, "That code isn't right, or it expired — try again.");
  }
  const [salt, h] = row.code_hash.split('$');
  if (!safeEqual(sha256(salt + c), h)) {
    run('UPDATE user_codes SET tries=tries+1 WHERE id=?', row.id); note('ulogin_ip', ip, 0);
    throw new AuthError(401, "That code isn't right — try again.");
  }
  run('UPDATE user_codes SET used=1 WHERE id=?', row.id); note('ulogin_ip', ip, 1);
  return row;
}
const emailUsable = (u) => !!(u && u.email && u.email_verified_at
  && (!emailPhoneVerifyRequired() || u.phone_verified_at));
function assertEmailUsable(u) {
  if (!u || u.status !== 'approved') throw new AuthError(401, 'Incorrect email or password — try again.');
  if (!u.email_verified_at) throw new AuthError(403, 'That email is not verified yet. Use the code we emailed you, or ask for a new one.');
  if (emailPhoneVerifyRequired() && !u.phone_verified_at)
    throw new AuthError(403, 'Your phone number still needs to be verified before email sign-in works. Sign in with a one-time PIN once, or finish creating your account.');
}

/**
 * Create account, optionally with email (+ password). The phone part is the
 * 1.1.24 flow unchanged; email is linked unverified and a code is emailed;
 * when the admin requires phone verification a PIN is texted too. Finish with
 * verifyCreateAccount(). Returns what still needs proving.
 */
export async function createAccountWithEmail(rawPhone, rawName, ip, { email: rawEmail = '', password = '' } = {}) {
  const email = rawEmail ? normalizeEmail(rawEmail) : '';
  if (rawEmail && !email) throw new AuthError(400, 'That email address does not look right — check it and try again.');
  if (email) {
    assertEmailAllowed();
    const other = userByEmail(email);
    const phone = normalizePhone(rawPhone);
    if (other && other.phone !== phone)
      throw new AuthError(409, 'That email is already used by another account. Sign in with it, or use a different email.');
  }
  if (password && !passwordAllowed())
    throw new AuthError(403, 'Password sign-in is turned off by the admin.');
  if (password && String(password).length < 8)
    throw new AuthError(400, 'Your password needs at least 8 characters.');
  const r = createAccount(rawPhone, rawName, ip);
  if (!email) return r;
  const u = userByPhone(rawPhone);
  if (u.email && u.email !== email)
    throw new AuthError(409, 'This phone number already has a different email linked. Sign in and change it under Login.');
  if (u.email !== email)
    run('UPDATE users SET email=?, email_verified_at=NULL WHERE id=?', email, u.id);
  const fresh = userById(u.id);
  if (password && !hasUserPassword(u.id)) {
    setSecret(PW_SEC(u.id), hashPassword(String(password))); rememberSecret(String(password));
    audit('system', 'login.password_set', `#${u.id} set a password while creating the account`);
  }
  let needsEmail = !fresh.email_verified_at;
  if (needsEmail)
    await sendEmailCode(fresh, email, 'email_verify', 'Verify your email — Message Assistant',
      'Welcome! Please verify this email for your Message Assistant account.');
  let needsPhone = emailPhoneVerifyRequired() && !fresh.phone_verified_at;
  if (needsPhone) await sendPin(fresh, 'text', 'phone_verify');
  audit('anonymous', 'account.email_linked', `#${u.id} linked an email (verification ${needsEmail ? 'sent' : 'already done'}${needsPhone ? ', phone PIN sent' : ''})`);
  return { ...r, email, needs_email_code: needsEmail, needs_phone_code: needsPhone,
    message: needsEmail || needsPhone
      ? `Almost done. ${needsEmail ? 'We emailed you a 6-digit code. ' : ''}${needsPhone ? 'We also texted a PIN to your phone. ' : ''}Type ${needsEmail && needsPhone ? 'both codes' : 'the code'} to finish.`
      : r.message };
}
/** Finish create-account verification (email code and/or phone PIN). Signs in when ready + approved. */
export function verifyCreateAccount({ phone: rawPhone, email_code = '', phone_code = '' } = {}, ip, ua = '') {
  assertEmailAllowed();
  const phone = normalizePhone(rawPhone);
  const u = phone ? userByPhone(phone) : null;
  if (!u) throw new AuthError(400, 'Create the account first, then type the code.');
  if (email_code) {
    checkEmailCode(u, email_code, ip, 'email_verify');
    run('UPDATE users SET email_verified_at=? WHERE id=?', now(), u.id);
    audit('user#' + u.id, 'account.email_verified', 'email verified at account creation');
  }
  if (phone_code) {
    checkEmailCode(u, phone_code, ip, 'phone_verify');
    run('UPDATE users SET phone_verified_at=? WHERE id=?', now(), u.id);
    audit('user#' + u.id, 'account.phone_verified', 'phone verified at account creation');
  }
  const fresh = userById(u.id);
  const needsEmail = !fresh.email_verified_at;
  const needsPhone = emailPhoneVerifyRequired() && !fresh.phone_verified_at;
  if (needsEmail || needsPhone)
    return { ok: true, needs_email_code: needsEmail, needs_phone_code: needsPhone,
      message: `Still needed: ${[needsEmail && 'the emailed code', needsPhone && 'the texted PIN'].filter(Boolean).join(' and ')}.` };
  if (fresh.status !== 'approved')
    return { ok: true, pending: true, message: 'Verified ✓ Your account is waiting for the admin to approve it. You will get a text as soon as you are approved.' };
  return { ok: true, ...makeSession(fresh, ip, ua, 'email account creation'), user: fresh,
    message: 'Verified ✓ You are signed in.' };
}
/** Signed-in: link/change email (verification code emailed), verify, remove. */
export async function linkEmail(userId, rawEmail) {
  assertEmailAllowed();
  const email = normalizeEmail(rawEmail);
  if (!email) throw new AuthError(400, 'That email address does not look right — check it and try again.');
  const other = userByEmail(email);
  if (other && other.id !== Number(userId))
    throw new AuthError(409, 'That email is already used by another account. Use a different email.');
  const u = userById(userId);
  run('UPDATE users SET email=?, email_verified_at=NULL WHERE id=?', email, u.id);
  await sendEmailCode(userById(u.id), email, 'email_verify', 'Verify your email — Message Assistant',
    'Please verify this email for your Message Assistant account.');
  audit('user#' + u.id, 'account.email_linked', 'linked an email from the account page; verification sent');
  return { email, verified: false, message: 'We emailed you a 6-digit code. Type it here to verify this email.' };
}
export function verifyEmail(userId, code, ip) {
  assertEmailAllowed();
  const u = userById(userId);
  checkEmailCode(u, code, ip, 'email_verify');
  run('UPDATE users SET email_verified_at=? WHERE id=?', now(), u.id);
  audit('user#' + u.id, 'account.email_verified', 'email verified from the account page');
  return { email: u.email, verified: true, message: 'Email verified ✓ You can now sign in with it.' };
}
export function removeEmail(userId) {
  const u = userById(userId);
  run('UPDATE users SET email=NULL, email_verified_at=NULL WHERE id=?', u.id);
  audit('user#' + u.id, 'account.email_removed', 'email unlinked');
  return { email: '', verified: false };
}
/** Sign in with email + password (the password is the person's own, 1.1.25). */
export function loginWithEmailPassword(rawEmail, pw, ip, ua = '') {
  assertEmailAllowed();
  if (!passwordAllowed()) throw new AuthError(403, 'Password sign-in is turned off by the admin. Use another way to sign in below.');
  const email = normalizeEmail(rawEmail);
  if (!email) throw new AuthError(400, 'Type your email address.');
  if (count('upass_ip', ip, now() - LIMITS.failsWindow, false) >= LIMITS.failsMax)
    throw new AuthError(429, 'Too many wrong tries. Wait 15 minutes.');
  const u = userByEmail(email);
  const ok = !!(u && emailUsable(u) && u.status === 'approved'
    && hasUserPassword(u.id) && verifyPassword(String(pw || ''), secret(PW_SEC(u.id))));
  if (!ok) {
    note('upass_ip', ip, 0);
    audit('anonymous', 'login.email_password_failed', `${MAIL.maskEmail(email)} from ${ip}`);
    if (u && u.status === 'approved' && !emailUsable(u)) assertEmailUsable(u);   // plain reason (unverified)
    throw new AuthError(401, 'Incorrect email or password — try again. If you never set a password, sign in with an emailed code or a one-time PIN first.');
  }
  note('upass_ip', ip, 1);
  return { ...makeSession(u, ip, ua, 'email + password'), user: u };
}
export const SAME_EMAIL = 'If that email uses this assistant, a 6-digit code is on its way to it.';
/** Ask for an emailed sign-in code (same answer for unknown emails). */
export async function requestEmailCode(rawEmail, ip) {
  assertEmailAllowed();
  if (!otpAllowed()) throw otpOff();
  const email = normalizeEmail(rawEmail);
  if (!email) throw new AuthError(400, 'Type your email address.');
  if (count('ucode_ip', ip, now() - 3600000) >= LIMITS.perIpHour)
    throw new AuthError(429, 'Too many codes asked from here. Try again in an hour.');
  note('ucode_ip', ip);
  const u = userByEmail(email);
  if (!u || u.status !== 'approved' || !emailUsable(u)) {
    audit('anonymous', 'portal.email_code_unknown', `${MAIL.maskEmail(email)} from ${ip}`);
    return { message: SAME_EMAIL };
  }
  const last = get("SELECT created FROM user_codes WHERE user_id=? AND purpose='email_login' ORDER BY id DESC LIMIT 1", u.id);
  if (last && now() - last.created < LIMITS.gap) return { message: SAME_EMAIL };
  await sendEmailCode(u, email, 'email_login', 'Your sign-in code — Message Assistant',
    'Here is your one-time sign-in code.');
  audit('system', 'portal.email_code_sent', `#${u.id} by email`);
  return { message: SAME_EMAIL };
}
export function verifyEmailCode(rawEmail, code, ip, ua = '') {
  assertEmailAllowed();
  if (!otpAllowed()) throw otpOff();
  const u = userByEmail(rawEmail);
  if (!u || u.status !== 'approved' || !emailUsable(u)) {
    note('ulogin_ip', ip, 0);
    throw new AuthError(401, "That code isn't right, or it expired — try again.");
  }
  checkEmailCode(u, code, ip, 'email_login');
  return { ...makeSession(u, ip, ua, 'email code'), user: u };
}
/** Password reset by email (only when email + password sign-in are on). */
export async function requestPasswordReset(rawEmail, ip) {
  assertEmailAllowed();
  if (!passwordAllowed()) throw new AuthError(403, 'Password sign-in is turned off by the admin.');
  const email = normalizeEmail(rawEmail);
  if (!email) throw new AuthError(400, 'Type your email address.');
  if (count('ucode_ip', ip, now() - 3600000) >= LIMITS.perIpHour)
    throw new AuthError(429, 'Too many codes asked from here. Try again in an hour.');
  note('ucode_ip', ip);
  const u = userByEmail(email);
  if (u && u.status === 'approved' && emailUsable(u)) {
    await sendEmailCode(u, email, 'password_reset', 'Reset your password — Message Assistant',
      'You asked to reset your Message Assistant password.');
    audit('system', 'login.password_reset_sent', `#${u.id} by email`);
  } else audit('anonymous', 'login.password_reset_unknown', `${MAIL.maskEmail(email)} from ${ip}`);
  return { message: SAME_EMAIL };
}
export function confirmPasswordReset(rawEmail, code, newPassword, ip) {
  assertEmailAllowed();
  if (!passwordAllowed()) throw new AuthError(403, 'Password sign-in is turned off by the admin.');
  const pw = String(newPassword || '');
  if (pw.length < 8) throw new AuthError(400, 'Your password needs at least 8 characters.');
  const u = userByEmail(rawEmail);
  if (!u || !emailUsable(u)) { note('ulogin_ip', ip, 0); throw new AuthError(401, "That code isn't right, or it expired — try again."); }
  checkEmailCode(u, code, ip, 'password_reset');
  setSecret(PW_SEC(u.id), hashPassword(pw)); rememberSecret(pw);
  endUserSessions(u.id);
  audit('user#' + u.id, 'login.password_reset', 'password reset by emailed code; other sessions signed out');
  return { ok: true, message: 'Password changed ✓ Sign in with your email (or phone number) and the new password.' };
}
