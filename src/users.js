// People who text the assistant. Everyone starts "pending"; only the admin approves, blocks or removes.
// A pending person gets ONE polite "waiting for approval" reply, then nothing until approved.
// Every per-user table (messages, memory, reminders, usage, jobs, outbox) is keyed by user_id; the helpers here
// and in tools/ always take the user id from the conversation, never from the model, so one user can never see
// another user's data.
import { all, get, run, now, setting, audit, tx } from './db.js';
import { cfg } from './config.js';
import { defaultChatId, resolveChatId, touchChat } from './chats.js';

export const STATUSES = ['pending', 'approved', 'blocked'];

/** "+1 (646) 626-4996", "646-626-4996", "16466264996" → "+16466264996". Not a phone number → ''. */
export function normalizePhone(raw, cc = cfg.countryCode) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/[a-z]/i.test(s.replace(/\b(ext|x)\b.*$/i, ''))) return '';      // a name, not a number
  const plus = s.startsWith('+') || s.startsWith('00');
  let d = s.replace(/\D/g, '');
  if (s.startsWith('00')) d = d.slice(2);
  if (d.length < 7 || d.length > 15) return '';
  if (plus) return d.length >= 8 ? '+' + d : '';
  if (cc === '1') return d.length === 10 ? '+1' + d : d.length === 11 && d.startsWith('1') ? '+' + d : d.length > 11 ? '+' + d : '';
  if (d.length > 11) return '+' + d;
  return d.length >= 8 ? '+' + cc + d.replace(/^0+/, '') : '';
}
export function isAdminPhone(phone) {
  const p = normalizePhone(phone); if (!p) return false;
  return adminPhones().includes(p);
}
export function adminPhones() { return String(setting('admin_phones') || '').split(/[,;]+/).map(x => normalizePhone(x)).filter(Boolean); }

export function userById(id) { return get('SELECT * FROM users WHERE id=?', Number(id)) || null; }
export function userByPhone(phone) { const p = normalizePhone(phone); return p ? get('SELECT * FROM users WHERE phone=?', p) || null : null; }
export function userByConv(convId) { return convId ? get('SELECT * FROM users WHERE conv_id=?', String(convId)) || null : null; }

/**
 * Someone texted. Returns { user, isNew, action } where action is what the router should do:
 *   'run'   approved → think and answer
 *   'wait'  pending, first time → send the one waiting reply
 *   'quiet' pending again, blocked, or not a phone number → nothing
 * The waiting reply is marked sent in the same transaction, so it can never go out twice (two quick texts).
 */
export function arrive({ phone, convId = '', name = '', text = '' }) {
  const p = normalizePhone(phone);
  // A sender we can't read as a number (e.g. a contact name on the host phone) is keyed by its conversation.
  const key = p || (convId ? 'conv:' + convId : '');
  if (!key) return { user: null, isNew: false, action: 'quiet' };
  return tx(() => {
    let u = get('SELECT * FROM users WHERE phone=?', key) || (convId ? get('SELECT * FROM users WHERE conv_id=?', String(convId)) : null);
    let isNew = false;
    if (!u) {
      // 1.1.24: the admin decides whether new people need approval (Settings). Default ON = invite-only,
      // exactly as before. OFF = a new account / first text is in right away. Existing people never change.
      const auto = setting('new_accounts_approval') === '0';
      const r = run('INSERT INTO users(phone, conv_id, name, status, created, last_seen, first_text, approved_at) VALUES(?,?,?,?,?,?,?,?)',
        key, convId ? String(convId) : null, String(name || '').slice(0, 80), auto ? 'approved' : 'pending', now(), now(), String(text || '').slice(0, 300), auto ? now() : null);
      u = userById(Number(r.lastInsertRowid)); isNew = true;
      audit('system', 'user.new', auto ? `${key} joined (approval off)` : `${key} is waiting for approval`);
    } else {
      run('UPDATE users SET last_seen=?, conv_id=COALESCE(?, conv_id), name=CASE WHEN COALESCE(name,\'\')=\'\' THEN ? ELSE name END WHERE id=?',
        now(), convId ? String(convId) : null, String(name || '').slice(0, 80), u.id);
      u = userById(u.id);
    }
    if (u.status === 'approved') return { user: u, isNew, action: 'run' };
    if (u.status === 'blocked') return { user: u, isNew, action: 'quiet' };
    if (!u.waiting_reply_sent) {
      run('UPDATE users SET waiting_reply_sent=1 WHERE id=?', u.id);
      return { user: userById(u.id), isNew, action: 'wait' };
    }
    return { user: u, isNew, action: 'quiet' };
  });
}

export function listUsers(status = null) {
  const rows = status ? all('SELECT * FROM users WHERE status=? ORDER BY last_seen DESC', status) : all('SELECT * FROM users ORDER BY CASE status WHEN \'pending\' THEN 0 WHEN \'approved\' THEN 1 ELSE 2 END, last_seen DESC');
  const day = today();
  return rows.map(u => ({ ...publicUser(u), today: usageOf(u.id, day) }));
}
export function publicUser(u) {
  if (!u) return null;
  let settings = {}; try { settings = JSON.parse(u.settings || '{}'); } catch {}
  return { id: u.id, phone: (u.phone.startsWith('conv:') || u.phone.startsWith('ssguest:')) ? '' : u.phone, label: u.name || (u.phone.startsWith('ssguest:') ? 'Private guest' : u.phone), name: u.name || '', status: u.status,
    created: u.created, approved_at: u.approved_at, last_seen: u.last_seen, paused: !!u.paused, daily_limit: u.daily_limit, settings,
    first_text: u.first_text || '', access_until: u.access_until || null, access_ended: accessEnded(u),
    account: !!u.account,   // 1.1.24: status only — the token/recipient id are never shown; 1.1.33: token without a learned recipient is 'waiting'
    whatsapp: u.whatsapp_status === 'connected' && !/^user:\d+$/.test(u.whatsapp_recipient || '') ? 'waiting' : (u.whatsapp_status || null),
    whatsapp_detail: u.whatsapp_status && u.whatsapp_status !== 'disconnected' ? {   // 1.1.35: complete status under People, not Settings
      state: u.whatsapp_status === 'connected' && !/^user:\d+$/.test(u.whatsapp_recipient || '') ? 'waiting' : u.whatsapp_status,
      error: u.whatsapp_error || '', last_message_at: u.whatsapp_last_message_at || null,
      last_poll_at: u.whatsapp_last_poll_at || null, last_sent_at: u.whatsapp_last_sent_at || null,
      agent_label: u.whatsapp_agent_id ? 'agent …' + String(u.whatsapp_agent_id).slice(-4) : null } : null,
    email: u.email || '', email_verified: !!u.email_verified_at, credits: (u.credits === null || u.credits === undefined) ? null : u.credits, last_channel: u.last_channel || null,   // 1.1.31
    key_policy: ['system', 'own', 'both'].includes(u.key_policy) ? u.key_policy : 'default',   // 1.1.25: Brain override
    guest_browser: (u.guest_browser_allowed === null || u.guest_browser_allowed === undefined) ? 'default' : (u.guest_browser_allowed ? 'on' : 'off'),   // 1.1.50 per-person override
    google_linked: !!u.google_sub,   // 1.1.25: status only — never the Google id itself
    terms: { agreed_version: Number(u.terms_version_agreed) || 0, agreed_at: u.terms_agreed_at || null } };   // 1.1.26: agreement status for People
}

export function approve(id, actor = 'admin') {
  const u = userById(id); if (!u) throw notFound();
  run('UPDATE users SET status=?, approved_at=?, paused=0 WHERE id=?', 'approved', now(), u.id);
  audit(actor, 'user.approved', u.phone);
  return userById(u.id);
}
export function block(id, actor = 'admin') {
  const u = userById(id); if (!u) throw notFound();
  run('UPDATE users SET status=? WHERE id=?', 'blocked', u.id);
  run("UPDATE jobs SET status='cancelled', updated=? WHERE user_id=? AND status IN ('queued','waiting')", now(), u.id);
  run("UPDATE outbox SET status='cancelled' WHERE user_id=? AND status='queued'", u.id);
  audit(actor, 'user.blocked', u.phone);
  return userById(u.id);
}
/** Remove: the person and ALL their data (history, notes, reminders, usage). If they text again they start as pending. */
export function remove(id, actor = 'admin') {
  const u = userById(id); if (!u) throw notFound();
  for (const fn of onRemoving) { try { fn(u); } catch {} }   // 1.1.46: e.g. private SimpleSender guests/secrets
  tx(() => {
    for (const t of ['messages', 'memory', 'reminders', 'usage', 'jobs', 'outbox', 'chats', 'credit_ledger', 'user_temp_pins']) run(`DELETE FROM ${t} WHERE user_id=?`, u.id);
    try { run('DELETE FROM ss_private_allowlist WHERE owner_id=?', u.id); run('DELETE FROM ss_private_accounts WHERE user_id=?', u.id); run('DELETE FROM ss_unknown_notices WHERE owner_id=?', u.id); run('UPDATE ss_private_allowlist SET guest_user_id=NULL WHERE guest_user_id=?', u.id); } catch {}
    run('DELETE FROM users WHERE id=?', u.id);
  });
  audit(actor, 'user.removed', u.phone);
  for (const fn of onRemove) { try { fn(u.id); } catch {} }
  return { ok: true };
}
const onRemove = [], onRemoving = [];
export function whenRemoved(fn) { onRemove.push(fn); }     // 1.0.2: sites.js removes their files and sites
export function whenRemoving(fn) { onRemoving.push(fn); }  // before the row goes (collect linked rows first)
/** 1.0.8: past the end date the admin set (none = no end). */
export function accessEnded(u, t = now()) { return !!(u && u.access_until && t >= u.access_until); }
/** 1.0.8: the admin sets the end of someone's access: { months: 1 } | { until: ms or 'YYYY-MM-DD' } | { until: null } (no end). */
export function setAccessUntil(id, { months = null, days = null, until } = {}, actor = 'admin') {
  const u = userById(id); if (!u) throw notFound();
  let at = null;
  if (months || days) {
    const base = u.access_until && u.access_until > now() ? new Date(u.access_until) : new Date();      // "1 month" on an active end date extends it
    if (months) base.setMonth(base.getMonth() + Number(months)); if (days) base.setDate(base.getDate() + Number(days));
    at = base.getTime();
  } else if (until !== null && until !== undefined && until !== '') {
    if (typeof until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(until)) {
      const [y, mo, d] = until.split('-').map(Number); at = new Date(y, mo - 1, d, 23, 59, 59).getTime();      // the end of that day
    } else at = Number(until);
    if (!Number.isFinite(at) || at <= 0) throw Object.assign(new Error('Pick a date'), { status: 400 });
  }
  run('UPDATE users SET access_until=?, expired_notice_sent=0 WHERE id=?', at, u.id);
  audit(actor, 'user.access_until', `${u.phone}: ${at ? new Date(at).toISOString().slice(0, 10) : 'no end'}`);
  return userById(u.id);
}
export function updateUser(id, b = {}) {
  const u = userById(id); if (!u) throw notFound();
  if (b.name !== undefined) run('UPDATE users SET name=? WHERE id=?', String(b.name).slice(0, 80), u.id);
  if (b.daily_limit !== undefined) run('UPDATE users SET daily_limit=? WHERE id=?', b.daily_limit === null || b.daily_limit === '' ? null : Math.max(0, parseInt(b.daily_limit, 10) || 0), u.id);
  if (b.paused !== undefined) run('UPDATE users SET paused=? WHERE id=?', b.paused ? 1 : 0, u.id);
  if (b.key_policy !== undefined) {   // 1.1.25: per-person Brain override (People → person → Settings)
    const v = String(b.key_policy);
    if (!['default', 'system', 'own', 'both'].includes(v)) throw Object.assign(new Error('Unknown choice for whose AI keys answer'), { status: 400 });
    run('UPDATE users SET key_policy=? WHERE id=?', v === 'default' ? null : v, u.id);
    audit('admin', 'user.key_policy', `${u.phone}: ${v === 'default' ? 'follow the admin default' : v}`);
  }
  if (b.guest_browser !== undefined) {   // 1.1.50: per-person guest browser override
    const v = String(b.guest_browser);
    if (!['default', 'on', 'off'].includes(v)) throw Object.assign(new Error('Unknown choice for guest browser'), { status: 400 });
    run('UPDATE users SET guest_browser_allowed=? WHERE id=?', v === 'default' ? null : v === 'on' ? 1 : 0, u.id);
    audit('admin', 'user.guest_browser', `${u.phone}: ${v}`);
  }
  if (b.settings && typeof b.settings === 'object') setUserSettings(u.id, b.settings);
  return userById(u.id);
}
export function userSettings(id) { try { return JSON.parse(userById(id)?.settings || '{}'); } catch { return {}; } }
const SETTING_KEYS = { name: 80, timezone: 60, language: 40, style: 200 };
export function setUserSettings(id, patch) {
  const cur = userSettings(id);
  for (const [k, max] of Object.entries(SETTING_KEYS)) if (patch[k] !== undefined) { const v = String(patch[k] ?? '').trim().slice(0, max); if (v) cur[k] = v; else delete cur[k]; }
  run('UPDATE users SET settings=? WHERE id=?', JSON.stringify(cur), Number(id));
  return cur;
}

// ---- usage (per user, per day in the admin's timezone) ----
export function today(t = now()) {
  try { return new Date(t).toLocaleDateString('en-CA', { timeZone: setting('timezone') || 'America/New_York' }); } catch { return new Date(t).toISOString().slice(0, 10); }
}
export function addUsage(userId, field, n = 1) {
  if (!['messages', 'replies', 'model_calls', 'tokens', 'tokens_in', 'tokens_out', 'browser_ms', 'searches'].includes(field)) return;
  const day = today();
  run('INSERT INTO usage(user_id, day) VALUES(?,?) ON CONFLICT(user_id, day) DO NOTHING', Number(userId), day);
  run(`UPDATE usage SET ${field}=${field}+? WHERE user_id=? AND day=?`, Math.round(n), Number(userId), day);
}
export function usageOf(userId, day = today()) {
  return get('SELECT messages, replies, model_calls, tokens, tokens_in, tokens_out, browser_ms, searches FROM usage WHERE user_id=? AND day=?', Number(userId), day)
    || { messages: 0, replies: 0, model_calls: 0, tokens: 0, tokens_in: 0, tokens_out: 0, browser_ms: 0, searches: 0 };
}
export function usageTotals(userId) {
  return get('SELECT COALESCE(SUM(messages),0) AS messages, COALESCE(SUM(replies),0) AS replies, COALESCE(SUM(model_calls),0) AS model_calls, COALESCE(SUM(tokens),0) AS tokens, COALESCE(SUM(browser_ms),0) AS browser_ms, COALESCE(SUM(searches),0) AS searches FROM usage WHERE user_id=?', Number(userId));
}
export function dailyLimit(u) {
  if (u.daily_limit !== null && u.daily_limit !== undefined) return u.daily_limit;
  return Math.max(0, parseInt(setting('daily_limit'), 10) || 0);
}
export function overLimit(u) { const lim = dailyLimit(u); return lim > 0 && usageOf(u.id).messages > lim; }

// ---- history (one user's only; 1.1.27: per chat — no chat given = the default
// chat, the one text & WhatsApp use) ----
export function addMessage(userId, role, text, extId = null, chatId = null) {
  const cid = resolveChatId(userId, chatId);
  const id = Number(run('INSERT INTO messages(user_id, role, text, ts, ext_id, chat_id) VALUES(?,?,?,?,?,?)', Number(userId), role, String(text ?? '').slice(0, 20000), now(), extId, cid).lastInsertRowid);
  touchChat(cid);
  return id;
}
export function history(userId, limit = 14, beforeId = null, chatId = null) {
  const cid = resolveChatId(userId, chatId);
  const rows = beforeId
    ? all('SELECT id, role, text, ts FROM messages WHERE user_id=? AND chat_id=? AND id<? ORDER BY id DESC LIMIT ?', Number(userId), cid, Number(beforeId), limit)
    : all('SELECT id, role, text, ts FROM messages WHERE user_id=? AND chat_id=? ORDER BY id DESC LIMIT ?', Number(userId), cid, limit);
  return rows.reverse();
}
export function clearHistory(userId, chatId = null) {
  run('DELETE FROM messages WHERE user_id=? AND chat_id=?', Number(userId), resolveChatId(userId, chatId));
}
export { defaultChatId };

function notFound() { const e = new Error('That person is not on the list any more'); e.status = 404; return e; }
