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
import { alert } from './alerts.js';
import { AuthError } from './adminauth.js';
import * as terms from './terms.js';   // 1.1.26: agreement status on the account page
import { resolveChatId, listChats } from './chats.js';   // 1.1.27: multiple chats
import * as SITES from './sites.js';   // 1.1.27: My stuff (media + projects)

export const CODE_TTL = 10 * 60000;
export const SESSION_TTL = 30 * 24 * 3600000;
export const LIMITS = { gap: 60000, perPhoneHour: 5, perIpHour: 10, tries: 5, failsWindow: 15 * 60000, failsMax: 5, sendsPerMinute: 12 };
export const SAME = 'If that number uses this assistant, a 6-digit code is on its way.';
export const approvalNeeded = () => setting('new_accounts_approval') !== '0';   // 1.1.24: admin switch

export function enabled() { return setting('portal_enabled') !== '0'; }
// 1.1.25: how people may sign in — the admin's switches (Settings → People & accounts).
// The temporary password always works; the admin's own dashboard sign-in is separate and unchanged.
export const otpAllowed = () => setting('login_otp_enabled') !== '0';
export const passwordAllowed = () => setting('login_password_enabled') !== '0';
// 1.1.26: people only see what the admin allows — create-account and the vault are switches too
export const createAccountAllowed = () => setting('create_account_enabled') !== '0';
export const vaultAllowed = () => setting('vault_enabled') !== '0';
export function loginMethods() {
  return { otp: otpAllowed(), password: passwordAllowed(),
    google: INTEG.googleLoginReady(), google_enabled: INTEG.googleLoginEnabled(), google_key_ready: INTEG.googleSetup().ready,
    create_account: createAccountAllowed(), vault: vaultAllowed(), admin_code: setting('admin_code_enabled') !== '0',
    temp: true };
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

/** Make a fresh 6-digit PIN for this person and send it on the channel (text or WhatsApp). */
function sendPin(u, channel = 'text') {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const salt = token(12);
  run('UPDATE user_codes SET used=1 WHERE user_id=? AND used=0', u.id);
  run('INSERT INTO user_codes(user_id, phone, code_hash, created, expires) VALUES(?,?,?,?,?)', u.id, u.phone, salt + '$' + sha256(salt + code), now(), now() + CODE_TTL);
  enqueueText({ userId: u.id, channel, kind: 'code', text: channel === 'whatsapp'
    ? `Your one-time PIN is ${code}. It works for 10 minutes. If you did not ask for it, ignore this message.`
    : `Your web chat code is ${code}. It works for 10 minutes. If you did not ask for it, ignore this text.` });
}
export function requestCode(rawPhone, ip, via = null) {
  if (!enabled()) throw off();
  if (!otpAllowed()) throw otpOff();
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new AuthError(400, 'Type your phone number with area code, e.g. +1 646 555 0100');
  const t = now();
  if (count('ucode_ip', ip, t - 3600000) >= LIMITS.perIpHour) throw new AuthError(429, 'Too many codes asked from here. Try again in an hour.');
  note('ucode_ip', ip);
  // 1.0.8: the admin signs in here too (his own chats + Manage system), even before he ever texted the assistant
  if (isAdminPhone(phone)) adminUser(phone);
  const u = userByPhone(phone);
  if (!u || u.status !== 'approved') { audit('anonymous', 'portal.code_unknown', `${phone.slice(0, 4)}… from ${ip}`); return { message: SAME }; }
  const last = get('SELECT created FROM user_codes WHERE user_id=? ORDER BY id DESC LIMIT 1', u.id);
  if (last && t - last.created < LIMITS.gap) return { message: SAME };                    // same answer; no second code
  if (count('ucode_phone', phone, t - 3600000) >= LIMITS.perPhoneHour) return { message: SAME };
  // 1.1.24: both text and WhatsApp connected → the person picks where the one-time PIN goes.
  // Only one channel → use it without asking. (The choice itself tells the caller this number
  // is approved with WhatsApp connected; FLS asked for the choice on the login screen.)
  const wa = WA.isConnected(u.id);
  if (wa && via !== 'whatsapp' && via !== 'text')
    return { message: 'Receive one-time PIN on WhatsApp or text?', choose: ['whatsapp', 'text'] };
  const channel = wa && via === 'whatsapp' ? 'whatsapp' : 'text';
  note('ucode_phone', phone);
  sendPin(u, channel);
  audit('system', 'portal.code_sent', `#${u.id} by ${channel}`);
  // text-only: the SAME answer as for an unknown number (nobody learns who uses the assistant);
  // only after the person picked a channel does the answer name it
  return { message: channel === 'whatsapp' ? 'A 6-digit PIN is on its way on WhatsApp.'
    : via === 'text' ? 'A 6-digit PIN is on its way by text.' : SAME, channel };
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
  const row = u && get('SELECT * FROM user_codes WHERE user_id=? AND used=0 ORDER BY id DESC LIMIT 1', u.id);
  const c = String(code || '').replace(/\D/g, '');
  if (!u || (mustBeApproved && u.status !== 'approved') || !row || row.expires < t || row.tries >= LIMITS.tries || c.length !== 6) {
    note('ulogin_ip', ip, 0);
    throw new AuthError(401, row && row.tries >= LIMITS.tries ? 'Too many wrong tries for this code. Ask for a new one.' : "That code isn't right, or it expired — try again.");
  }
  const [salt, h] = row.code_hash.split('$');
  if (!safeEqual(sha256(salt + c), h)) { run('UPDATE user_codes SET tries=tries+1 WHERE id=?', row.id); note('ulogin_ip', ip, 0); throw new AuthError(401, "That code isn't right — try again."); }
  run('UPDATE user_codes SET used=1 WHERE id=?', row.id); note('ulogin_ip', ip, 1);
}
export function verifyCode(rawPhone, code, ip, ua = '') {
  if (!enabled()) throw off();
  if (!otpAllowed()) throw otpOff();
  const phone = normalizePhone(rawPhone);
  const u = phone ? userByPhone(phone) : null;
  checkPin(u, code, ip);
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
  const mine = all("SELECT id, text, ts FROM messages WHERE user_id=? AND chat_id=? AND role IN ('user','user_cmd') AND ts>? AND ts<? ORDER BY id DESC LIMIT ?", u.id, cid, a, b, limit)
    .map(m => ({ id: 'm' + m.id, who: 'me', text: m.text, ts: m.ts }));
  const out = all(`SELECT id, text, media_url, status, created FROM outbox WHERE (user_id=? OR (user_id IS NULL AND to_phone=?)) AND chat_id=? AND kind<>'code' AND status IN ('queued','sending','unconfirmed','sent') AND created>? AND created<? ORDER BY id DESC LIMIT ?`,
    u.id, u.phone, cid, a, b, limit)
    .map(o => { const tk = /\/m\/([A-Za-z0-9_-]{20,40})\//.exec(o.media_url || ''); return { id: 'o' + o.id, who: 'bot', text: o.text || '', img: tk ? `/m/${tk[1]}/picture` : null, ts: o.created, status: o.status === 'sent' ? 'sent' : 'sending' }; })
    .filter(o => o.text || o.img);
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
/** 1.1.27: My stuff — the person's own media (images created/sent, voice notes, files)
 *  and projects (sites they built), newest first. Only their own rows, ever. Media files
 *  expire after 7 days; the record stays and says so plainly instead of a dead link. */
export function myStuff(userId) {
  const u = userById(userId); if (!u) return { media: [], sites: [], sites_allowed: false };
  const media = all('SELECT token, name, kind, mime, direction, created, expires FROM media WHERE user_id=? ORDER BY created DESC LIMIT 200', u.id)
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
    note: 'Pictures and files are kept for 7 days. After that the record stays here, but the file itself is gone — ask the assistant to make or send it again.' };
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
    vault_enabled: vaultAllowed(), create_account: createAccountAllowed(),   // 1.1.26: only allowed options are shown
    terms: terms.status(s.user),   // 1.1.26: popup until agreed
    whatsapp: WA.status(s.user.id),   // 1.1.24: status only, never the token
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
export function requestGoogleLinkCode(rawToken, rawPhone, ip, via = null) {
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
  const wa = WA.isConnected(u.id);
  if (wa && via !== 'whatsapp' && via !== 'text')
    return { message: 'Receive one-time PIN on WhatsApp or text?', choose: ['whatsapp', 'text'] };
  const channel = wa && via === 'whatsapp' ? 'whatsapp' : 'text';
  note('ucode_phone', phone);
  sendPin(u, channel);
  audit('system', 'login.google_link_code', `#${u.id} by ${channel}`);
  return { message: channel === 'whatsapp' ? 'A 6-digit PIN is on its way on WhatsApp.' : 'A 6-digit PIN is on its way by text.', channel };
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
