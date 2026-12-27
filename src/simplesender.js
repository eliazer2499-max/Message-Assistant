// SimpleSender texting. Provider shape (FLS's saved developer page):
// base https://simplesenderapi.com, Authorization: Bearer <key>.
//   POST /v1/messages/send {to, message, imageUrl?, dedicatedNumber?}
//   POST /v1/messages/upload-image (multipart "file") -> {url}
//   GET  /v1/messages/credits, GET /v1/messages/dedicated-numbers,
//   GET  /v1/messages?page&pageSize (list)
//
// 1.1.31: SYSTEM/general account — the admin's key + dedicated number. People
// text that number; their phone is linked to their account; replies use the
// person's system credits (credits.js).
// 1.1.46: PRIVATE per-user accounts too. Admin mode (Settings → SimpleSender):
//   system  = only the general/default account+number (as before)
//   private = only each user's own SimpleSender account+number
//   both    = users see both options; admin controls which are shown
// A private owner pastes their own API key on their own page (sealed, tested
// on entry, never echoed/logged/given to the model), sees their SimpleSender
// balance + dedicated numbers, picks their number, and keeps an allowlist of
// phone numbers that may text it. Incoming routes by dedicatedNumber/to (and
// by the owner's private webhook URL/secret, and by polling each key). Replies
// go from the owner's number on the owner's key; the owner's SimpleSender
// credits are the limit — NO system credits are deducted on a private number.
// An allowlisted texter with an existing account keeps that account/history;
// otherwise they are a scoped guest under the owner (separate history per
// phone, never the owner's history, never a general account). Unknown numbers
// get one plain not-allowed reply (default) or silence — admin default, or
// owner choice when the admin allows that. Low-credit notices: owner (private)
// and admin (system) set a threshold; crossing it notifies once (in-app +
// WhatsApp/web/text as available) and re-arms when topped back up; checked on
// test, poll and send.
//
// INCOMING webhook payload format is still UNKNOWN live, so parsing is
// defensive across plausible field spellings, deduped, with a loud Activity
// line for every arrival. System webhook secret: verified when present,
// flagged when absent (so a dashboard that cannot send one does not break
// texting). PRIVATE webhooks are stricter: the owner's private webhook URL
// carries an unguessable token, or the shared secret must match — an
// unauthenticated message to a private number is refused and polling (per
// key) still delivers the real one. Polling is the fallback for every account.
// LIVE-UNTESTED against real SimpleSender until FLS pastes a real key.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, get, run, now, setting, setSetting, secret, setSecret, hasSecret, rememberSecret, audit, log, redact, isSeen, seenOnce, mask } from './db.js';
import { cfg } from './config.js';
import { userById, userByPhone, normalizePhone, addMessage, adminPhones, whenRemoving, remove as removeUser } from './users.js';
import { enqueueText, setSimplesenderDrain } from './outbox.js';
import { handleIncoming } from './router.js';
import * as CREDITS from './credits.js';
import { safeEqual } from './crypto.js';
import { alert } from './alerts.js';

const SEC_KEY = 'simplesender_api_key';
const SEC_HOOK = 'simplesender_webhook_secret';
const privateKeyName = (ownerId) => 'simplesender_private_key_' + Number(ownerId);
const privateHookName = (ownerId) => 'simplesender_private_webhook_secret_' + Number(ownerId);
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

export const enabled = () => setting('simplesender_enabled') === '1';
export const mode = () => ['system', 'private', 'both'].includes(setting('simplesender_mode')) ? setting('simplesender_mode') : 'system';
export const modeAllowsSystem = () => mode() === 'system' || mode() === 'both';
export const modeAllowsPrivate = () => mode() === 'private' || mode() === 'both';
export const systemAllowed = () => enabled() && modeAllowsSystem();
export const privateAllowed = () => enabled() && modeAllowsPrivate();
export const hasKey = () => hasSecret(SEC_KEY);
export const otpSource = () => (setting('otp_source') === 'simplesender' ? 'simplesender' : 'google');
export const showMainNumber = () => setting('simplesender_show_main_number') !== '0';   // 1.1.49 admin toggle, default show
export const unknownDefault = () => ['reply_once', 'silence', 'owner_choice'].includes(setting('simplesender_unknown_default'))
  ? setting('simplesender_unknown_default') : 'reply_once';

function jsonSetting(k, d) { try { return JSON.parse(setting(k) || ''); } catch { return d; } }
const parseJson = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const numOrNull = (v) => { const n = Number(v); return v !== null && v !== undefined && v !== '' && Number.isFinite(n) ? n : null; };
/** Provider balance as one comparable number: credits first, else balance. */
export function balanceValue(credits) {
  if (!credits || typeof credits !== 'object') return null;
  const c = numOrNull(credits.creditsRemaining);
  if (c !== null) return { value: c, unit: 'credits' };
  const b = numOrNull(credits.balanceRemaining);
  if (b !== null) return { value: b, unit: 'balance' };
  return null;
}
const balanceWords = (credits) => {
  const bv = balanceValue(credits);
  if (!bv) return 'balance not read yet';
  let w = bv.unit === 'credits' ? `${bv.value} SimpleSender credits left` : `SimpleSender balance ${bv.value}`;
  if (bv.unit === 'credits' && numOrNull(credits.balanceRemaining) !== null) w += ` (balance ${credits.balanceRemaining})`;
  return w;
};

// ---------- accounts (system general + private per owner) ----------
function systemAccount() {
  return { kind: 'system', id: 0, ownerId: null, private: false,
    key: secret(SEC_KEY), number: setting('simplesender_number') || '',
    numbers: jsonSetting('simplesender_numbers', []), credits: jsonSetting('simplesender_credits', null),
    ownerEnabled: true, adminDisabled: false, row: null, owner: null };
}
export function privateRow(ownerId) {
  return get('SELECT * FROM ss_private_accounts WHERE user_id=?', Number(ownerId)) || null;
}
function ensurePrivateRow(ownerId) {
  let row = privateRow(ownerId);
  if (!row) {
    const t = now();
    run(`INSERT INTO ss_private_accounts(user_id, enabled, admin_disabled, numbers_json, status, low_threshold, low_armed, unknown_mode, created, updated)
      VALUES(?,1,0,'[]','not_connected',?,1,?,?,?)`,
      Number(ownerId), Math.max(0, Number(setting('simplesender_private_default_low_threshold')) || 0), unknownDefault() === 'silence' ? 'silence' : 'reply_once', t, t);
    row = privateRow(ownerId);
  }
  return row;
}
function privateAccount(ownerId) {
  const row = privateRow(ownerId);
  if (!row) return null;
  return { kind: 'private', id: Number(ownerId), ownerId: Number(ownerId), private: true,
    key: secret(privateKeyName(ownerId)), number: row.number || '',
    numbers: parseJson(row.numbers_json, []), credits: parseJson(row.credits_json, null),
    ownerEnabled: row.enabled !== 0, adminDisabled: !!row.admin_disabled,
    row, owner: userById(ownerId) };
}
function accountById(accountId) {
  const id = Number(accountId) || 0;
  return id > 0 ? privateAccount(id) : systemAccount();
}
export function accountReady(account) {
  if (!account || !enabled() || !account.key) return false;
  if (!account.private) return modeAllowsSystem();
  return modeAllowsPrivate() && account.ownerEnabled && !account.adminDisabled
    && !!account.number && !!account.owner && account.owner.status === 'approved';
}
export const systemReady = () => accountReady(systemAccount());
export const privateReady = (ownerId) => accountReady(privateAccount(ownerId));
export const ready = () => systemReady()
  || all('SELECT user_id FROM ss_private_accounts').some(r => privateReady(r.user_id));
const routeOf = (account, toPhone) => ({ accountId: account.id, ownerId: account.ownerId, toPhone: toPhone || null, fromNumber: account.number || null, private: !!account.private });

function updateAccountCache(account, { credits, numbers, number, status, lastError, lastTest, lastIn, lastOut, lastPoll, lastCreditCheck } = {}) {
  if (!account.private) {
    if (credits !== undefined) setSetting('simplesender_credits', credits ? JSON.stringify(credits) : '');
    if (numbers !== undefined) setSetting('simplesender_numbers', JSON.stringify(numbers || []));
    if (number !== undefined) setSetting('simplesender_number', number || '');
    if (lastError !== undefined) setSetting('simplesender_last_error', lastError || '');
    if (lastTest !== undefined) setSetting('simplesender_last_test', String(lastTest || 0));
    if (lastIn !== undefined) setSetting('simplesender_last_in', String(lastIn || 0));
    if (lastOut !== undefined) setSetting('simplesender_last_out', String(lastOut || 0));
    return;
  }
  const sets = [], vals = [];
  const put = (col, v) => { if (v !== undefined) { sets.push(col + '=?'); vals.push(v); } };
  put('credits_json', credits === undefined ? undefined : (credits ? JSON.stringify(credits) : null));
  put('numbers_json', numbers === undefined ? undefined : JSON.stringify(numbers || []));
  put('number', number); put('status', status); put('last_error', lastError);
  put('last_test', lastTest); put('last_in', lastIn); put('last_out', lastOut);
  put('last_poll', lastPoll); put('last_credit_check', lastCreditCheck);
  if (!sets.length) return;
  sets.push('updated=?'); vals.push(now(), account.ownerId);
  run(`UPDATE ss_private_accounts SET ${sets.join(', ')} WHERE user_id=?`, ...vals);
}
function numberClaimedByOther(number, exceptOwnerId = null) {
  const n = normalizePhone(number);
  if (!n) return null;
  if (exceptOwnerId !== 0 && normalizePhone(setting('simplesender_number')) === n) return 'the system/general number';
  const row = all('SELECT user_id, number FROM ss_private_accounts WHERE number IS NOT NULL AND number<>\'\'')
    .find(r => Number(r.user_id) !== Number(exceptOwnerId) && normalizePhone(r.number) === n);
  return row ? 'another private account' : null;
}

// ---------- status shapes (never a key; private webhook secret only to its owner) ----------
function allowlistPublic(ownerId) {
  return all('SELECT * FROM ss_private_allowlist WHERE owner_id=? ORDER BY id', Number(ownerId)).map(r => {
    const existing = userByPhone(r.phone);
    const guest = !existing && r.guest_user_id ? userById(r.guest_user_id) : null;
    return { id: r.id, phone: r.phone, label: r.label || '',
      kind: existing ? 'account' : guest ? 'guest' : 'not_yet',
      user_status: existing ? existing.status : guest ? guest.status : null,
      words: existing ? 'has their own account — their own history'
        : guest ? 'guest under you — separate history for this number'
        : 'will be a guest under you on first text — separate history for this number' };
  });
}
function privatePublic(ownerId, { forAdmin = false } = {}) {
  const account = privateAccount(ownerId);
  const owner = userById(ownerId);
  const row = account?.row || null;
  const credits = account?.credits || null;
  const bv = balanceValue(credits);
  const hookSecret = forAdmin ? '' : (secret(privateHookName(ownerId)) || '');
  return {
    allowed: modeAllowsPrivate(), owner_id: Number(ownerId),
    label: owner ? (owner.name || owner.phone) : '#' + ownerId,
    phone: owner && !owner.phone.startsWith('ssguest:') && !owner.phone.startsWith('conv:') ? owner.phone : '',
    user_status: owner?.status || null,
    has_key: !!account?.key, masked_key: account?.key ? mask(account.key) : '',
    enabled: row ? row.enabled !== 0 : true, admin_disabled: !!row?.admin_disabled,
    ready: accountReady(account),
    status: !account?.key ? 'not_connected' : row?.admin_disabled ? 'disabled_by_admin'
      : row && row.enabled === 0 ? 'off' : accountReady(account) ? 'connected' : (row?.status || 'connected'),
    number: account?.number || '', numbers: account?.numbers || [],
    credits, balance_value: bv ? bv.value : null, balance_unit: bv ? bv.unit : null,
    balance_words: balanceWords(credits),
    last_error: row?.last_error || '', last_test: row?.last_test || 0,
    last_in: row?.last_in || 0, last_out: row?.last_out || 0,
    low_threshold: row ? Number(row.low_threshold) || 0 : Math.max(0, Number(setting('simplesender_private_default_low_threshold')) || 0),
    low_notice: row && row.low_notice_text && row.low_armed === 0
      ? { active: true, text: row.low_notice_text, at: row.low_notice_at || 0 } : { active: false, text: '', at: row?.low_notice_at || 0 },
    who_can_text: row?.who_can_text === 'anyone' ? 'anyone' : 'list',   // 1.1.49 owner: anyone | specific list only
    credits_checked_at: row?.last_credit_check || 0,
    unknown_mode: row?.unknown_mode || 'reply_once',
    effective_unknown_mode: row?.unknown_mode || 'reply_once',   // 1.1.49: the owner's own choice decides (admin default is only the starting value)
    unknown_default: unknownDefault(),
    webhook_url: hookSecret ? cfg.publicUrl + '/webhooks/simplesender/private/' + hookSecret : '',
    webhook_secret: hookSecret,
    allowlist: forAdmin ? undefined : allowlistPublic(ownerId),
    allowlist_count: get('SELECT COUNT(*) AS n FROM ss_private_allowlist WHERE owner_id=?', Number(ownerId)).n,
  };
}
/** What the admin page may see — never any API key (masked last-4 only). */
export function status() {
  const sys = systemAccount();
  const credits = sys.credits;
  const privateUsers = modeAllowsPrivate()
    ? all('SELECT user_id FROM ss_private_accounts ORDER BY updated DESC, user_id').map(r => privatePublic(r.user_id, { forAdmin: true }))
    : [];
  return { enabled: enabled(), mode: mode(),
    system_allowed: modeAllowsSystem(), private_allowed: modeAllowsPrivate(),
    has_key: hasKey(), masked_key: sys.key ? mask(sys.key) : '',
    ready: ready(), system_ready: systemReady(),
    number: sys.number, numbers: sys.numbers, credits,
    balance_value: balanceValue(credits)?.value ?? null, balance_words: balanceWords(credits),
    webhook_url: cfg.publicUrl + '/webhooks/simplesender',
    webhook_secret: secret(SEC_HOOK) || '',
    last_in: Number(setting('simplesender_last_in')) || 0,
    last_out: Number(setting('simplesender_last_out')) || 0,
    last_error: setting('simplesender_last_error') || '',
    last_test: Number(setting('simplesender_last_test')) || 0,
    otp_source: otpSource(),
    unknown_default: unknownDefault(), show_main_number: showMainNumber(),
    low_threshold: Math.max(0, Number(setting('simplesender_low_threshold')) || 0),
    low_notice: setting('simplesender_low_notice_text') && setting('simplesender_low_armed') === '0'
      ? { active: true, text: setting('simplesender_low_notice_text'), at: Number(setting('simplesender_low_notice_at')) || 0 }
      : { active: false, text: '', at: Number(setting('simplesender_low_notice_at')) || 0 },
    private_default_low_threshold: Math.max(0, Number(setting('simplesender_private_default_low_threshold')) || 0),
    private_users: privateUsers, private_count: privateUsers.length,
    credits_settings: { default_start: CREDITS.defaultStart(), per_segment: CREDITS.perSegment(), mms_cost: CREDITS.mmsCost() } };
}
/** What one person's own page may see — only the options the admin allows. */
export function userStatus(userId) {
  if (!enabled()) return null;
  const showNum = showMainNumber();
  const sys = modeAllowsSystem() ? {
    allowed: true, number: showNum ? (setting('simplesender_number') || '') : '', number_hidden: !showNum, ready: systemReady(),
    words: showNum
      ? 'General number: text it from your own phone — your number is linked to your account, and replies use your system credits.'
      : 'General number: text it from your own phone (the admin keeps the number itself private here) — your phone is linked to your account, and replies use your system credits.',
  } : null;
  const priv = modeAllowsPrivate() ? privatePublic(userId) : null;
  return { mode: mode(), number: (sys && sys.number) || (priv && priv.number) || '', system: sys, private: priv };
}

// ---------- low-credit notices (once per crossing, re-arm on top-up) ----------
function notifyPrivateLow(account, text) {
  const owner = account.owner || userById(account.ownerId);
  if (!owner) return;
  try { addMessage(owner.id, 'assistant', text); } catch {}
  const wa = owner.whatsapp_status === 'connected' && /^user:\d+$/.test(owner.whatsapp_recipient || '');
  if (wa) enqueueText({ userId: owner.id, text, kind: 'notice', channel: 'whatsapp', creditFree: true });
  else if (accountReady(account) && owner.phone && !owner.phone.startsWith('ssguest:')) {
    const bv = balanceValue(account.credits);
    if (!bv || bv.value > 0)
      enqueueText({ userId: owner.id, toPhone: owner.phone, text, kind: 'notice', channel: 'simplesender', creditFree: true, ss: routeOf(account, owner.phone) });
  }
}
function notifySystemLow(text) {
  alert('warn', text, { key: 'simplesender-low-' + (setting('simplesender_low_notice_at') || now()) });
  for (const p of adminPhones()) {
    const u = userByPhone(p);
    if (u && u.whatsapp_status === 'connected' && /^user:\d+$/.test(u.whatsapp_recipient || ''))
      enqueueText({ userId: u.id, text: 'Message Assistant: ' + text, kind: 'admin', channel: 'whatsapp', creditFree: true });
  }
}
/** Check one account's provider balance against its threshold. Returns state. */
export function checkLowCredit(account, credits = account?.credits, source = 'check') {
  if (!account) return null;
  const bv = balanceValue(credits);
  if (!bv) return null;
  if (!account.private) {
    const threshold = Math.max(0, Number(setting('simplesender_low_threshold')) || 0);
    if (!threshold || bv.value > threshold) {
      if (setting('simplesender_low_armed') !== '1') {
        setSetting('simplesender_low_armed', '1'); setSetting('simplesender_low_notice_text', '');
        audit('system', 'simplesender.low_credit_recovered', `system SimpleSender ${balanceWords(credits)} — above the warning level ${threshold} again (${source})`);
      }
      return { low: false, value: bv.value, threshold };
    }
    const text = `Low SimpleSender credits on the SYSTEM/general account: ${balanceWords(credits)} (warning level ${threshold}). Top up SimpleSender soon or texting on the general number will stop.`;
    setSetting('simplesender_low_notice_text', text);
    if (setting('simplesender_low_armed') !== '0') {
      setSetting('simplesender_low_armed', '0'); setSetting('simplesender_low_notice_at', String(now()));
      audit('system', 'simplesender.low_credit', text + ` (${source})`);
      notifySystemLow(text);
      return { low: true, notified: true, value: bv.value, threshold };
    }
    return { low: true, notified: false, value: bv.value, threshold };
  }
  const row = privateRow(account.ownerId);
  if (!row) return null;
  const threshold = Math.max(0, Number(row.low_threshold) || 0);
  if (!threshold || bv.value > threshold) {
    if (row.low_armed === 0) {
      run("UPDATE ss_private_accounts SET low_armed=1, low_notice_text='', updated=? WHERE user_id=?", now(), account.ownerId);
      audit('system', 'simplesender.private_low_credit_recovered',
        `private SimpleSender for user ${account.ownerId}: ${balanceWords(credits)} — above the warning level ${threshold} again (${source})`);
    }
    return { low: false, value: bv.value, threshold };
  }
  const text = `Low SimpleSender credits on your private number${account.number ? ' ' + account.number : ''}: ${balanceWords(credits)} (your warning level is ${threshold}). Top up your SimpleSender account soon or replies on that number will stop. This warning is sent once until you top back up.`;
  run('UPDATE ss_private_accounts SET low_notice_text=?, updated=? WHERE user_id=?', text, now(), account.ownerId);
  if (row.low_armed !== 0) {
    run('UPDATE ss_private_accounts SET low_armed=0, low_notice_at=?, updated=? WHERE user_id=?', now(), now(), account.ownerId);
    audit('system', 'simplesender.private_low_credit', `user ${account.ownerId}: ${balanceWords(credits)} at/below warning level ${threshold} (${source}) — owner notified once`);
    notifyPrivateLow({ ...account, credits }, text);
    return { low: true, notified: true, value: bv.value, threshold };
  }
  return { low: true, notified: false, value: bv.value, threshold };
}

// ---------- the SimpleSender API (per account key) ----------
async function apiWithKey(key, method, p, body = null, timeoutMs = 30000) {
  if (!key) { const e = new Error('SimpleSender is not set up yet — paste the API key first.'); e.noKey = true; throw e; }
  rememberSecret(key);
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let r;
  try {
    r = await fetch(cfg.simplesenderBase + p, { method,
      headers: { Authorization: 'Bearer ' + key, ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) { throw new Error('SimpleSender could not be reached: ' + redact(e.message).slice(0, 160)); }
  const t = await r.text().catch(() => '');
  let j = null; try { j = JSON.parse(t); } catch {}
  if (!r.ok) {
    const detail = j && (j.message || j.error?.message || j.error);
    const e = new Error(`SimpleSender said ${r.status}${detail ? ': ' + String(detail).slice(0, 200) : ''}`);
    e.status = r.status;
    throw e;
  }
  return j || {};
}
const api = (account, method, p, body = null, timeoutMs) => apiWithKey(account?.key, method, p, body, timeoutMs);
function parseNumbers(nums) {
  return (Array.isArray(nums?.numbers) ? nums.numbers : Array.isArray(nums) ? nums : [])
    .map(n => ({ phoneNumber: String(n.phoneNumber || n.phone_number || n.number || ''),
      name: String(n.name || ''), isDefault: !!n.isDefault, id: n.tollFreeNumberId ?? n.id ?? null }))
    .filter(n => n.phoneNumber);
}
async function fetchAccountInfo(key) {
  const credits = await apiWithKey(key, 'GET', '/v1/messages/credits');
  const numbers = parseNumbers(await apiWithKey(key, 'GET', '/v1/messages/dedicated-numbers'));
  return { credits, numbers };
}
const testErrorWords = (e) => e.status === 401 || e.status === 403
  ? `SimpleSender refused the key (${e.status}). Create a new API key in SimpleSender and paste it here again.`
  : redact(e.message).slice(0, 220);
/** Prove an account's key NOW: credits + dedicated numbers, cached. No spend. */
export async function testAccount(account, actor = 'admin') {
  const label = account.private ? `private SimpleSender (user ${account.ownerId})` : 'system SimpleSender';
  if (!account.key) return { ok: false, error: 'No API key saved yet — paste it and press Save; it is tested right away.' };
  try {
    const { credits, numbers } = await fetchAccountInfo(account.key);
    let number = account.number || '';
    if (!number && numbers.length) {
      const pick = numbers.find(n => n.isDefault) || numbers[0];
      const candidate = normalizePhone(pick.phoneNumber) || pick.phoneNumber;
      if (!numberClaimedByOther(candidate, account.private ? account.ownerId : 0)) number = candidate;
    }
    updateAccountCache(account, { credits, numbers, number, status: 'connected',
      lastError: '', lastTest: now(), lastCreditCheck: now() });
    const fresh = accountById(account.id);
    checkLowCredit(fresh, credits, 'test');
    audit('system', account.private ? 'simplesender.private_test_ok' : 'simplesender.test_ok',
      `${label} key works: ${balanceWords(credits)}, ${numbers.length} dedicated number(s)${number ? ', using ' + number : ''}`);
    return { ok: true, credits, numbers, number,
      message: `Connected ✓ SimpleSender accepted the key. ${balanceWords(credits)}. Dedicated number(s): ${numbers.map(n => n.phoneNumber).join(', ') || 'none listed'}${number ? '. Using ' + number + '.' : '. Pick your number below.'}` };
  } catch (e) {
    const reason = testErrorWords(e);
    updateAccountCache(account, { status: 'error', lastError: reason, lastTest: now() });
    audit('system', account.private ? 'simplesender.private_test_failed' : 'simplesender.test_failed',
      `${label}: ${redact(e.message).slice(0, 220)}`);
    return { ok: false, error: reason };
  }
}
export async function testConnection(actor = 'admin') { return testAccount(systemAccount(), actor); }
export async function testPrivate(userId, actor = 'user') {
  if (!privateAllowed()) throw bad('Private SimpleSender is turned off by the admin.', 403);
  ensurePrivateRow(userId);
  const test = await testAccount(privateAccount(userId), actor);
  return { ...userStatus(userId), test };
}
/** 1.1.49: owner pressed "Refresh credits" — live balance from SimpleSender. */
export async function refreshPrivateCredits(userId, actor = 'user') {
  if (!privateAllowed()) throw bad('Private SimpleSender is turned off by the admin.', 403);
  ensurePrivateRow(userId);
  const account = privateAccount(userId);
  if (!account.key) return { ...userStatus(userId), test: { ok: false, error: 'No private SimpleSender key saved yet — paste your key and Test + save first.' } };
  try {
    const credits = await refreshCredits(account, 'owner refresh');
    audit(actor, 'simplesender.private_credits_refreshed', `user ${userId}: ${balanceWords(credits)}`);
    return { ...userStatus(userId), test: { ok: true, credits, message: `Credits left ✓ ${balanceWords(credits)} (checked just now).` } };
  } catch (e) {
    return { ...userStatus(userId), test: { ok: false, error: testErrorWords(e) } };
  }
}
async function refreshCredits(account, source = 'check') {
  if (!account?.key) return null;
  const credits = await api(account, 'GET', '/v1/messages/credits');
  updateAccountCache(account, { credits, lastCreditCheck: now(), lastError: '' });
  const fresh = accountById(account.id);
  checkLowCredit(fresh, credits, source);
  return credits;
}
async function maybeCheckCreditsAfterSend(account, sendResponse) {
  try {
    if (sendResponse && balanceValue(sendResponse)) {
      const credits = { ...(account.credits || {}), ...sendResponse };
      updateAccountCache(account, { credits, lastCreditCheck: now() });
      checkLowCredit(accountById(account.id), credits, 'send');
      return;
    }
    const last = account.private ? (account.row?.last_credit_check || 0) : 0;
    if (cfg.testMode || now() - last > 60000) await refreshCredits(account, 'send');
  } catch (e) { log('simplesender', 'credit check after send failed:', redact(e.message).slice(0, 160)); }
}

// ---------- admin setup (system/general + mode) ----------
export async function saveConfig(b = {}, actor = 'admin') {
  if (b.mode !== undefined) {
    if (!['system', 'private', 'both'].includes(String(b.mode)))
      throw bad('Pick who may use SimpleSender: system/general only, private per user only, or both.');
    if (String(b.mode) !== mode()) {
      setSetting('simplesender_mode', String(b.mode));
      audit(actor, 'simplesender.mode', 'SimpleSender mode: ' + ({ system: 'system/general account only', private: 'private per-user accounts only', both: 'both system/general and private per-user' })[String(b.mode)]);
    }
  }
  if (b.show_main_number !== undefined) {
    setSetting('simplesender_show_main_number', b.show_main_number ? '1' : '0');
    audit(actor, 'simplesender.show_main_number', b.show_main_number
      ? 'users can see the SimpleSender main/general number' : 'SimpleSender main/general number hidden from users (admin still sees it; texting still works)');
  }
  if (b.unknown_default !== undefined) {
    if (!['reply_once', 'silence', 'owner_choice'].includes(String(b.unknown_default)))
      throw bad('Pick what happens when an unknown number texts a private number.');
    setSetting('simplesender_unknown_default', String(b.unknown_default));
    audit(actor, 'simplesender.unknown_default', 'unknown number to a private number: ' + String(b.unknown_default));
  }
  for (const [k, label] of [['simplesender_low_threshold', 'system low-credit warning level'],
      ['simplesender_private_default_low_threshold', 'private starting low-credit warning level']]) {
    if (b[k] !== undefined) {
      const v = Number(b[k]);
      if (!Number.isFinite(v) || v < 0 || v > 1000000000) throw bad(`Type the ${label} (0 = off).`);
      setSetting(k, String(v));
      audit(actor, 'simplesender.low_threshold', `${label} = ${v}${v ? '' : ' (off)'}`);
    }
  }
  if (b.enabled !== undefined) {
    setSetting('simplesender_enabled', b.enabled ? '1' : '0');
    audit(actor, 'simplesender.' + (b.enabled ? 'on' : 'off'), b.enabled ? 'SimpleSender texting on (' + mode() + ')' : 'SimpleSender texting off (queued rows wait)');
  }
  if (b.number !== undefined) {
    const n = String(b.number || '').trim();
    if (n && !normalizePhone(n)) throw bad('That dedicated number does not look like a phone number.');
    if (n && numberClaimedByOther(n, 0)) throw bad('That number is already linked as a private SimpleSender number. Pick a different system/general number.');
    setSetting('simplesender_number', n ? (normalizePhone(n) || n) : '');
    audit(actor, 'simplesender.number', n ? 'system/general dedicated number set to ' + normalizePhone(n) : 'system/general dedicated number cleared (SimpleSender default)');
  }
  if (b.otp_source !== undefined) {
    if (!['google', 'simplesender'].includes(String(b.otp_source))) throw bad('Pick where login PINs are sent: Google Messages or SimpleSender.');
    setSetting('otp_source', String(b.otp_source));
    audit(actor, 'otp.source', 'login PINs by ' + (b.otp_source === 'simplesender' ? 'SimpleSender (system/general number)' : 'Google Messages'));
  }
  for (const [k, label] of [['credits_default_start', 'starting credits'], ['credits_per_segment', 'credits per segment'], ['credits_mms_cost', 'MMS cost']]) {
    if (b[k] !== undefined) {
      const v = Number(b[k]);
      if (!Number.isFinite(v) || v < 0 || v > 100000) throw bad(`Type the ${label} (0 or more).`);
      setSetting(k, String(v));
      audit(actor, 'credits.settings', `${label} = ${v} (system/general number only)`);
    }
  }
  let test = null;
  if (b.api_key) {
    const key = String(b.api_key).replace(/\s+/g, '');
    if (key.length < 8) throw bad('That does not look like a SimpleSender API key — paste the whole key.');
    setSecret(SEC_KEY, key); rememberSecret(key);
    audit(actor, 'simplesender.key_saved', 'system/general SimpleSender API key saved (sealed) — testing it now');
    test = await testConnection(actor);
  } else if (b.simplesender_low_threshold !== undefined) {
    checkLowCredit(systemAccount(), systemAccount().credits, 'threshold set');
  }
  if (enabled()) startSimplesender();
  drainSimplesender().catch(() => {});
  return { ...status(), ...(test ? { test } : {}) };
}
export function generateWebhookSecret(actor = 'admin') {
  const s = crypto.randomBytes(18).toString('base64url');
  setSecret(SEC_HOOK, s); rememberSecret(s);
  audit(actor, 'simplesender.webhook_secret', 'a new system webhook shared secret was generated (shown in admin only)');
  return status();
}
export function adminSetPrivateDisabled(userId, disabled, actor = 'admin') {
  ensurePrivateRow(userId);
  run('UPDATE ss_private_accounts SET admin_disabled=?, updated=? WHERE user_id=?', disabled ? 1 : 0, now(), Number(userId));
  audit(actor, disabled ? 'simplesender.private_admin_disabled' : 'simplesender.private_admin_enabled',
    `private SimpleSender for user ${userId} ${disabled ? 'disabled by admin (key kept sealed, nothing sends/polls)' : 'enabled again by admin'}`);
  if (!disabled) { startSimplesender(); drainSimplesender().catch(() => {}); }
  return status();
}
export async function adminTestPrivate(userId, actor = 'admin') {
  ensurePrivateRow(userId);
  const test = await testAccount(privateAccount(userId), actor);
  return { ...status(), test };
}

// ---------- private owner setup ----------
function assertPrivateOwner(userId) {
  if (!privateAllowed()) throw bad('Private SimpleSender is turned off by the admin.', 403);
  const u = userById(userId);
  if (!u || u.status !== 'approved') throw bad('Your account must be approved before you can connect a private SimpleSender number.', 403);
  return u;
}
function ensurePrivateWebhookSecret(ownerId) {
  let s = secret(privateHookName(ownerId));
  if (!s) {
    s = crypto.randomBytes(24).toString('base64url');
    setSecret(privateHookName(ownerId), s); rememberSecret(s);
  }
  const hash = crypto.createHash('sha256').update(s).digest('hex');
  ensurePrivateRow(ownerId);
  run('UPDATE ss_private_accounts SET webhook_token_hash=?, updated=? WHERE user_id=?', hash, now(), Number(ownerId));
  return s;
}
export function generatePrivateWebhookSecret(userId, actor = 'user') {
  assertPrivateOwner(userId);
  ensurePrivateRow(userId);
  const s = crypto.randomBytes(24).toString('base64url');
  setSecret(privateHookName(userId), s); rememberSecret(s);
  run('UPDATE ss_private_accounts SET webhook_token_hash=?, updated=? WHERE user_id=?',
    crypto.createHash('sha256').update(s).digest('hex'), now(), Number(userId));
  audit(actor, 'simplesender.private_webhook_secret', `user ${userId} generated a new private webhook secret/URL (shown only on their page)`);
  return userStatus(userId);
}
/** Save the owner's private setup. A pasted key is tested BEFORE it replaces
 *  the old one — a dead key is refused plainly and never saved. */
export async function savePrivate(userId, b = {}, actor = 'user') {
  const owner = assertPrivateOwner(userId);
  const row = ensurePrivateRow(userId);
  if (row.admin_disabled && b.enabled) throw bad('Private SimpleSender is disabled for you by the admin. Ask the admin to enable it.', 403);
  const wantedNumber = b.number !== undefined ? String(b.number || '').trim() : null;
  if (wantedNumber && !normalizePhone(wantedNumber)) throw bad('That dedicated number does not look like a phone number.');
  if (wantedNumber && numberClaimedByOther(wantedNumber, userId))
    throw bad('That number is already linked to the system/general account or another private account. Pick one of your other dedicated numbers.');
  let test = null;
  if (b.api_key) {
    const key = String(b.api_key).replace(/\s+/g, '');
    if (key.length < 8) throw bad('That does not look like a SimpleSender API key — paste the whole key.');
    let info;
    try { info = await fetchAccountInfo(key); }
    catch (e) {
      audit('system', 'simplesender.private_key_refused', `user ${userId}: pasted private key refused on test (${redact(e.message).slice(0, 180)}) — not saved`);
      return { ...userStatus(userId), test: { ok: false, error: testErrorWords(e) + ' The key was not saved.' } };
    }
    let number = wantedNumber ? (normalizePhone(wantedNumber) || wantedNumber) : (row.number || '');
    if (number && info.numbers.length && !info.numbers.some(n => normalizePhone(n.phoneNumber) === normalizePhone(number)))
      return { ...userStatus(userId), test: { ok: false, error: `That number (${number}) is not one of the dedicated numbers on this SimpleSender account (${info.numbers.map(n => n.phoneNumber).join(', ') || 'none listed'}). Pick one of those. The key was not saved.` } };
    if (!number && info.numbers.length) {
      const pick = info.numbers.find(n => n.isDefault) || info.numbers[0];
      const candidate = normalizePhone(pick.phoneNumber) || pick.phoneNumber;
      if (numberClaimedByOther(candidate, userId))
        return { ...userStatus(userId), test: { ok: false, error: `Your default dedicated number ${candidate} is already linked elsewhere here. Pick a different dedicated number on your page, then save again. The key was not saved.` } };
      number = candidate;
    }
    setSecret(privateKeyName(userId), key); rememberSecret(key);
    ensurePrivateWebhookSecret(userId);
    run(`UPDATE ss_private_accounts SET number=?, numbers_json=?, credits_json=?, status='connected',
      last_error='', last_test=?, last_credit_check=?, updated=? WHERE user_id=?`,
      number || null, JSON.stringify(info.numbers), JSON.stringify(info.credits), now(), now(), now(), Number(userId));
    audit(actor, 'simplesender.private_key_saved',
      `user ${userId} connected private SimpleSender (key sealed, tested ✓): ${balanceWords(info.credits)}${number ? ', number ' + number : ''}`);
    test = { ok: true, credits: info.credits, numbers: info.numbers, number,
      message: `Connected ✓ SimpleSender accepted your key. ${balanceWords(info.credits)}. Dedicated number(s): ${info.numbers.map(n => n.phoneNumber).join(', ') || 'none listed'}${number ? '. Your private number is ' + number + '.' : '. Pick your number below.'}` };
    checkLowCredit(privateAccount(userId), info.credits, 'test');
  } else if (wantedNumber !== null) {
    const numbers = parseJson(row.numbers_json, []);
    if (wantedNumber && numbers.length && !numbers.some(n => normalizePhone(n.phoneNumber) === normalizePhone(wantedNumber)))
      throw bad(`That number is not one of the dedicated numbers on your SimpleSender account (${numbers.map(n => n.phoneNumber).join(', ')}). Pick one of those, or test the key again.`);
    run('UPDATE ss_private_accounts SET number=?, updated=? WHERE user_id=?',
      wantedNumber ? (normalizePhone(wantedNumber) || wantedNumber) : null, now(), Number(userId));
    audit(actor, 'simplesender.private_number', `user ${userId} private dedicated number ${wantedNumber ? 'set to ' + normalizePhone(wantedNumber) : 'cleared'}`);
  }
  if (b.enabled !== undefined) {
    run('UPDATE ss_private_accounts SET enabled=?, updated=? WHERE user_id=?', b.enabled ? 1 : 0, now(), Number(userId));
    audit(actor, b.enabled ? 'simplesender.private_on' : 'simplesender.private_off',
      `user ${userId} turned their private SimpleSender ${b.enabled ? 'on' : 'off (queued replies wait)'}`);
  }
  if (b.low_threshold !== undefined) {
    const v = Number(b.low_threshold);
    if (!Number.isFinite(v) || v < 0 || v > 1000000000) throw bad('Type your low-credit warning level (0 = off).');
    run('UPDATE ss_private_accounts SET low_threshold=?, updated=? WHERE user_id=?', v, now(), Number(userId));
    audit(actor, 'simplesender.private_low_threshold', `user ${userId} low-credit warning level = ${v}${v ? '' : ' (off)'}`);
    const account = privateAccount(userId);
    if (account) checkLowCredit(account, account.credits, 'threshold set');
  }
  if (b.who_can_text !== undefined) {
    if (!['anyone', 'list'].includes(String(b.who_can_text)))
      throw bad('Pick who can text your private number: anyone, or only your specific list.');
    run('UPDATE ss_private_accounts SET who_can_text=?, updated=? WHERE user_id=?', String(b.who_can_text), now(), Number(userId));
    audit(actor, 'simplesender.private_who_can_text',
      `user ${userId}: ${String(b.who_can_text) === 'anyone' ? 'ANYONE may text their private number (guests scoped per phone; replies use the owner SimpleSender credits)' : 'only their specific allowed list may text their private number'}`);
  }
  if (b.unknown_mode !== undefined) {
    if (!['reply_once', 'silence'].includes(String(b.unknown_mode)))
      throw bad('Pick what happens when an unknown number texts your private number: one plain reply, or silence.');
    run('UPDATE ss_private_accounts SET unknown_mode=?, updated=? WHERE user_id=?', String(b.unknown_mode), now(), Number(userId));
    audit(actor, 'simplesender.private_unknown_mode', `user ${userId} unknown-number choice: ${String(b.unknown_mode)}`);
  }
  if (enabled()) startSimplesender();
  drainSimplesender().catch(() => {});
  return { ...userStatus(userId), ...(test ? { test } : {}) };
}
export function disconnectPrivate(userId, actor = 'user') {
  if (!privateAllowed() && !privateRow(userId)) throw bad('Private SimpleSender is turned off by the admin.', 403);
  ensurePrivateRow(userId);
  setSecret(privateKeyName(userId), '');
  setSecret(privateHookName(userId), '');
  run(`UPDATE ss_private_accounts SET status='not_connected', credits_json=NULL, last_error='',
    webhook_token_hash=NULL, low_notice_text='', low_armed=1, updated=? WHERE user_id=?`, now(), Number(userId));
  audit(actor, 'simplesender.private_disconnected', `user ${userId} disconnected private SimpleSender (key + webhook secret removed; number choice and allowlist kept)`);
  return userStatus(userId);
}
export function addAllowlist(userId, { phone, label = '' } = {}, actor = 'user') {
  const owner = assertPrivateOwner(userId);
  ensurePrivateRow(userId);
  const p = normalizePhone(phone);
  if (!p) throw bad('Type the phone number with area code, e.g. +1 646 555 0100.');
  if (normalizePhone(owner.phone) === p) throw bad('Your own number is always allowed on your private number — no need to add it.');
  const count = get('SELECT COUNT(*) AS n FROM ss_private_allowlist WHERE owner_id=?', Number(userId)).n;
  const existingRow = get('SELECT * FROM ss_private_allowlist WHERE owner_id=? AND phone=?', Number(userId), p);
  if (!existingRow && count >= 100) throw bad('Your allowed list is full (100 numbers). Remove one first.');
  const cleanLabel = String(label || '').trim().slice(0, 80);
  if (existingRow) {
    run('UPDATE ss_private_allowlist SET label=?, updated=? WHERE id=?', cleanLabel || existingRow.label || '', now(), existingRow.id);
    audit(actor, 'simplesender.private_allowlist_add', `user ${userId} updated allowed number ${p}${cleanLabel ? ' (' + cleanLabel + ')' : ''}`);
  } else {
    run('INSERT INTO ss_private_allowlist(owner_id, phone, label, created, updated) VALUES(?,?,?,?,?)',
      Number(userId), p, cleanLabel, now(), now());
    audit(actor, 'simplesender.private_allowlist_add', `user ${userId} allowed ${p}${cleanLabel ? ' (' + cleanLabel + ')' : ''} to text their private number`);
  }
  return userStatus(userId);
}
export function removeAllowlist(userId, id, actor = 'user') {
  if (!privateAllowed() && !privateRow(userId)) throw bad('Private SimpleSender is turned off by the admin.', 403);
  const row = get('SELECT * FROM ss_private_allowlist WHERE id=? AND owner_id=?', Number(id), Number(userId));
  if (!row) throw bad('That allowed number is not on your list any more.', 404);
  run('DELETE FROM ss_private_allowlist WHERE id=?', row.id);
  audit(actor, 'simplesender.private_allowlist_remove',
    `user ${userId} removed ${row.phone} from their private allowed list (their guest history, if any, is kept but they can no longer text the number)`);
  return userStatus(userId);
}

// ---------- sending ----------
/** Send one text/MMS directly on one account (system OTP + the outbox drain). */
export async function sendDirect({ to, text = '', imageUrl = null, accountId = 0, ss = null, account = null }) {
  const acct = account || accountById(ss ? (ss.accountId ?? ss.ownerId ?? 0) : accountId);
  if (!acct) throw new Error('That SimpleSender account is not connected any more.');
  const body = { to: normalizePhone(to) || String(to), message: String(text || '') };
  if (imageUrl) body.imageUrl = imageUrl;
  const num = (ss && ss.fromNumber) || acct.number;
  if (num) body.dedicatedNumber = num;
  const r = await api(acct, 'POST', '/v1/messages/send', body);
  updateAccountCache(acct, { lastOut: now(), lastError: '' });
  return r;
}
const MIME_OF_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };
export const isImageFile = (file) => !!MIME_OF_EXT[path.extname(String(file || '')).toLowerCase()];
async function uploadImage(account, file) {
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).toLowerCase();
  const form = new FormData();
  form.append('file', new Blob([buf], { type: MIME_OF_EXT[ext] || 'application/octet-stream' }), path.basename(file));
  const r = await api(account, 'POST', '/v1/messages/upload-image', form, 120000);
  const url = r.url || r.imageUrl || r.publicUrl;
  if (!url) throw new Error('SimpleSender did not give an address for the uploaded picture');
  return url;
}

// ---------- outgoing: simplesender rows, each on its exact route ----------
let draining = false;
const holdUntil = new Map(), lastMediaNote = new Map();
export async function drainSimplesender() {
  if (draining || !enabled()) return;
  draining = true;
  try {
    for (;;) {
      const rows = all("SELECT * FROM outbox WHERE status='queued' AND channel='simplesender' ORDER BY priority, id LIMIT 50")
        .filter(r => (holdUntil.get(r.id) || 0) <= Date.now());
      let m = null, account = null;
      for (const r of rows) {
        const acct = accountById(r.ss_account_id ?? 0);
        if (!acct && Number(r.ss_account_id) > 0) {
          run("UPDATE outbox SET status='failed', error=? WHERE id=?", 'private SimpleSender account was removed', r.id);
          audit('system', 'simplesender.failed', `#${r.id} (${r.kind}): private SimpleSender account was removed — not sent on any other number`);
          continue;
        }
        if (accountReady(acct)) { m = r; account = acct; break; }
      }
      if (!m) return;
      const u = m.user_id ? userById(m.user_id) : (m.to_phone ? userByPhone(m.to_phone) : null);
      const phone = m.to_phone || m.ss_to_phone || (u && !u.phone.startsWith('conv:') && !u.phone.startsWith('ssguest:') ? u.phone : null);
      const route = { accountId: account.id, ownerId: account.ownerId, toPhone: phone, fromNumber: m.ss_from_number || account.number || null, private: account.private };
      if (!phone) {
        run("UPDATE outbox SET status='failed', error=? WHERE id=?", 'no phone number for this person', m.id);
        audit('system', 'simplesender.failed', `#${m.id} (${m.kind}): no phone number`);
        continue;
      }
      if (m.media && !isImageFile(m.media)) {
        run("UPDATE outbox SET status='failed', error=? WHERE id=?", 'SimpleSender can only send pictures as MMS, not this file', m.id);
        audit('system', 'simplesender.media_refused', `#${m.id} (${m.kind}): file cannot go by SimpleSender MMS — person told in plain words, no link sent`);
        if (u && m.kind !== 'notice') {
          const last = lastMediaNote.get(u.id + ':' + account.id) || 0;
          if (Date.now() - last > 600000) {
            lastMediaNote.set(u.id + ':' + account.id, Date.now());
            enqueueText({ userId: u.id, toPhone: phone, channel: 'simplesender', kind: 'notice', creditFree: true, ss: route,
              text: 'I tried to send you that voice note / file, but on this texting number I can only send pictures and words — not audio or files. Sorry about that. Ask me and I will answer in words, or use the app / WhatsApp for voice notes.' });
          }
        }
        continue;
      }
      run("UPDATE outbox SET status='sending', tries=tries+1 WHERE id=?", m.id);
      try {
        let imageUrl = null;
        if (m.media) imageUrl = await uploadImage(account, m.media);
        const caption = String(m.text || '').trim();
        const sent = await sendDirect({ to: phone, text: imageUrl ? (caption || 'Picture') : caption, imageUrl, account, ss: route });
        run("UPDATE outbox SET status='sent', sent_at=?, error=NULL WHERE id=?", now(), m.id);
        holdUntil.delete(m.id);
        // System/general rows charge the person's system credits once, on the
        // successful send (PINs/notices/admin exempt as before). Private rows
        // charge NO system credits — the owner's SimpleSender account paid.
        if (account.private) {
          run('UPDATE outbox SET credit_cost=0, credit_charged=1 WHERE id=?', m.id);
        } else if (u && !m.credit_free && m.kind !== 'code' && !m.credit_charged) {
          const ch = CREDITS.charge(u, caption, { mms: !!imageUrl, direction: 'out', outboxId: m.id });
          run('UPDATE outbox SET credit_cost=?, credit_charged=1 WHERE id=?', ch.cost, m.id);
        }
        await maybeCheckCreditsAfterSend(accountById(account.id), sent);
      } catch (e) {
        const tries = get('SELECT tries FROM outbox WHERE id=?', m.id).tries;
        const limit = m.media ? 3 : (m.kind === 'code' || m.kind === 'admin' ? 3 : 6);
        updateAccountCache(account, { lastError: redact(e.message).slice(0, 220), status: account.private ? 'error' : undefined });
        if (/credit|balance|insufficient|funds/i.test(e.message)) {
          // Out of provider credits: refresh + warn the owner/admin once.
          refreshCredits(accountById(account.id), 'send failed').catch(() => {
            checkLowCredit(accountById(account.id), { creditsRemaining: 0 }, 'send failed');
          });
        }
        if (tries >= limit) {
          holdUntil.delete(m.id);
          run("UPDATE outbox SET status='failed', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          audit('system', 'simplesender.failed', `#${m.id} (${m.kind}, ${account.private ? 'private user ' + account.ownerId : 'system'}): ${redact(e.message).slice(0, 250)}`);
          if (m.media && u && m.kind !== 'notice') {
            const last = lastMediaNote.get(u.id + ':' + account.id) || 0;
            if (Date.now() - last > 600000) {
              lastMediaNote.set(u.id + ':' + account.id, Date.now());
              enqueueText({ userId: u.id, toPhone: phone, channel: 'simplesender', kind: 'notice', creditFree: true, ss: route,
                text: 'I tried to send you that picture by text, but it would not go through. Sorry about that — ask me again and I will try once more, or ask me anything else and I will answer in words.' });
            }
          }
        } else {
          holdUntil.set(m.id, Date.now() + (cfg.testMode ? 30 : [10000, 30000, 120000, 300000, 600000][Math.min(tries, 5) - 1]));
          run("UPDATE outbox SET status='queued', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          return;
        }
      }
    }
  } finally { draining = false; }
}
setSimplesenderDrain(drainSimplesender);

// ---------- login PINs (system/general number only; never a private key) ----------
export async function sendOtpText({ userId = null, phone, text }) {
  if (otpSource() === 'simplesender') {
    if (systemAllowed() && hasKey()) {
      try {
        await sendDirect({ to: phone, text, accountId: 0 });
        audit('system', 'otp.sent', `login PIN by SimpleSender system/general number to ${phone.slice(0, 4)}…`);
        return { channel: 'simplesender' };
      } catch (e) {
        audit('system', 'otp.simplesender_failed_fallback',
          `SimpleSender could not send the login PIN (${redact(e.message).slice(0, 180)}); sent by Google Messages instead`);
      }
    } else {
      audit('system', 'otp.simplesender_failed_fallback',
        modeAllowsSystem()
          ? 'login PINs are set to SimpleSender but it is off / has no system key; sent by Google Messages instead'
          : 'login PINs are set to SimpleSender but the mode is private-only (PINs never use a private key); sent by Google Messages instead');
    }
  }
  enqueueText({ userId, toPhone: userId ? null : phone, text, kind: 'code', channel: 'text' });
  return { channel: 'text' };
}

// ---------- incoming: defensive parsing ----------
const pick = (o, keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return undefined; };
function mediaUrlsOf(m) {
  const urls = [];
  const add = (v) => {
    if (!v) return;
    if (typeof v === 'string') { if (/^https?:\/\//.test(v)) urls.push(v); return; }
    if (Array.isArray(v)) return v.forEach(add);
    if (typeof v === 'object') add(v.url || v.href || v.link || v.mediaUrl || v.imageUrl);
  };
  for (const k of ['imageUrl', 'image_url', 'mediaUrl', 'media_url', 'image', 'media', 'attachment', 'attachments', 'fileUrl', 'file_url', 'audioUrl', 'audio_url'])
    add(m[k]);
  return [...new Set(urls)];
}
/** One raw message object (any plausible spelling) -> normalized, or null. */
export function parseMessage(m, accountNumber = null) {
  if (!m || typeof m !== 'object') return null;
  const from = pick(m, ['from', 'phone', 'sender', 'fromNumber', 'from_number', 'senderNumber', 'msisdn', 'contact', 'number']);
  const text = pick(m, ['message', 'text', 'body', 'content', 'messageText', 'message_text']);
  const id = pick(m, ['id', 'messageId', 'message_id', 'sid', 'uuid', 'externalId']);
  const dir = String(pick(m, ['direction', 'type', 'status', 'event']) || '').toLowerCase();
  const to = pick(m, ['to', 'toNumber', 'to_number', 'recipient', 'dedicatedNumber', 'dedicated_number']);
  const urls = mediaUrlsOf(m);
  const textStr = typeof text === 'string' ? text : (text && typeof text.body === 'string' ? text.body : '');
  if (!from && !textStr && !urls.length) return null;
  const ownNumber = accountNumber || setting('simplesender_number');
  const outbound = /outbound|outgoing|^sent$/.test(dir)
    || (from && ownNumber && normalizePhone(String(from)) === normalizePhone(ownNumber));
  return { id: id !== undefined ? String(id) : '', from: from ? String(from) : '',
    to: to ? String(to) : '', text: String(textStr || ''), mediaUrls: urls,
    name: String(pick(m, ['name', 'senderName', 'contactName']) || ''),
    timestamp: pick(m, ['timestamp', 'createdAt', 'created_at', 'date', 'time']) || null,
    outbound };
}
export function parsePayload(payload, accountNumber = null) {
  if (!payload || typeof payload !== 'object') return [];
  const lists = [payload.messages, payload.data, payload.items, payload.events];
  for (const l of lists) if (Array.isArray(l)) return l.map(x => parseMessage(x?.message && typeof x.message === 'object' ? { ...x, ...x.message } : x, accountNumber)).filter(Boolean);
  const one = (payload.message && typeof payload.message === 'object') ? { ...payload, ...payload.message }
    : (payload.data && typeof payload.data === 'object') ? { ...payload, ...payload.data } : payload;
  const m = parseMessage(one, accountNumber);
  return m ? [m] : [];
}
const shapeOf = (payload) => {
  if (!payload || typeof payload !== 'object') return typeof payload;
  const keys = Object.keys(payload).slice(0, 12);
  const inner = payload.message && typeof payload.message === 'object' ? ' message:{' + Object.keys(payload.message).slice(0, 12).join(',') + '}'
    : payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? ' data:{' + Object.keys(payload.data).slice(0, 12).join(',') + '}' : '';
  return '{' + keys.join(',') + '}' + inner;
};
const extIdOf = (m, account) => (account?.private ? `ss:private:${account.ownerId}:` : 'ss:')
  + (m.id || crypto.createHash('sha256')
    .update([normalizePhone(m.from) || m.from, m.text, m.mediaUrls.join(','), String(m.timestamp || '')].join('|')).digest('hex').slice(0, 24));

const kindOfUrl = (url, mime = '') => {
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  if (mime.startsWith('audio/') || ['.mp3', '.m4a', '.ogg', '.wav', '.opus', '.amr'].includes(ext)) return 'audio';
  if (mime.startsWith('image/') || ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) return 'image';
  if (mime.startsWith('video/') || ['.mp4', '.webm', '.mov', '.3gp'].includes(ext)) return 'video';
  if (mime === 'application/pdf' || ext === '.pdf') return 'pdf';
  return 'file';
};
async function downloadMedia(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error('media download said ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length || buf.length > 26 * 1024 * 1024) throw new Error('media was empty or too large');
  const mime = String(r.headers.get('content-type') || '').split(';')[0].trim();
  const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'attachment');
  return { kind: kindOfUrl(url, mime), name, mime: mime || 'application/octet-stream', data: buf.toString('base64') };
}
async function mediaFor(m, source) {
  let media = [], mediaFailed = null;
  for (const url of m.mediaUrls.slice(0, 4)) {
    try { media.push(await downloadMedia(url)); }
    catch (e) {
      mediaFailed = kindOfUrl(url);
      audit('system', 'simplesender.media_failed', `${source}: incoming file could not be downloaded (${redact(e.message).slice(0, 160)})`);
    }
  }
  return { media, mediaFailed };
}

// ---------- incoming: system/general ----------
async function handleSystemMessage(m, source) {
  const account = systemAccount();
  if (m.outbound) return { action: 'outbound_ignored' };
  const phone = normalizePhone(m.from);
  if (!phone) {
    audit('system', 'simplesender.unknown_shape', `${source}: a message with no readable sender number (from="${String(m.from).slice(0, 40)}")`);
    return { action: 'no_sender' };
  }
  if (isSeen('in:' + extIdOf(m, account))) return { action: 'duplicate' };
  const { media, mediaFailed } = await mediaFor(m, source);
  setSetting('simplesender_last_in', String(now()));
  return handleIncoming({ phone, name: m.name || '', text: m.text, media,
    ...(mediaFailed && !media.length ? { mediaFailed } : {}),
    channel: 'simplesender', extId: extIdOf(m, account),
    ss: { accountId: 0, toPhone: phone, fromNumber: account.number || normalizePhone(m.to) || null } });
}

// ---------- incoming: private (allowlist + scoped guests) ----------
function rateLimited(ownerId, phone) {
  const since = now() - 3600000;
  const perPhone = get("SELECT COUNT(*) AS n FROM attempts WHERE kind='ss_private_in' AND k=? AND ts>?", ownerId + ':' + phone, since).n;
  const perAccount = get("SELECT COUNT(*) AS n FROM attempts WHERE kind='ss_private_account' AND k=? AND ts>?", String(ownerId), since).n;
  if (perPhone >= 30 || perAccount >= 120) {
    if (perPhone === 30 || perAccount === 120)
      audit('system', 'simplesender.private_rate_limited',
        `private number of user ${ownerId}: too many texts in an hour (${perPhone} from ${phone}, ${perAccount} total) — extra texts are dropped for now`);
    return true;
  }
  run("INSERT INTO attempts(kind,k,ts,ok) VALUES('ss_private_in',?,?,1)", ownerId + ':' + phone, now());
  run("INSERT INTO attempts(kind,k,ts,ok) VALUES('ss_private_account',?,?,1)", String(ownerId), now());
  return false;
}
function guestFor(owner, allowRow, phone) {
  if (allowRow && allowRow.guest_user_id) {
    const g = userById(allowRow.guest_user_id);
    if (g && g.phone.startsWith('ssguest:')) return g;
  }
  const key = `ssguest:${owner.id}:${phone}`;
  let g = get('SELECT * FROM users WHERE phone=?', key);
  if (!g) {
    const label = ((allowRow && allowRow.label) || phone).slice(0, 60);
    const r = run(`INSERT INTO users(phone, name, status, created, last_seen, first_text, approved_at, account)
      VALUES(?,?, 'approved', ?, ?, '', ?, 0)`, key, `${label} (private guest)`, now(), now(), now());
    g = userById(Number(r.lastInsertRowid));
    audit('system', 'simplesender.private_guest_created',
      `${phone} is a guest under private owner ${owner.id} (user ${g.id}) — separate history for this number, no general account`);
  }
  if (allowRow) run('UPDATE ss_private_allowlist SET guest_user_id=?, updated=? WHERE id=?', g.id, now(), allowRow.id);
  return g;
}
async function handlePrivateMessage(account, m, source) {
  if (m.outbound) return { action: 'outbound_ignored' };
  const phone = normalizePhone(m.from);
  if (!phone) {
    audit('system', 'simplesender.unknown_shape', `${source}: private message for user ${account.ownerId} with no readable sender number (from="${String(m.from).slice(0, 40)}")`);
    return { action: 'no_sender' };
  }
  if (m.to && account.number && normalizePhone(m.to) !== normalizePhone(account.number)) {
    audit('system', 'simplesender.private_wrong_number',
      `${source}: message to ${normalizePhone(m.to) || m.to} is not the linked private number ${account.number} of user ${account.ownerId} — ignored`);
    return { action: 'wrong_number' };
  }
  const extId = extIdOf(m, account);
  if (isSeen('in:' + extId)) return { action: 'duplicate' };
  if (!accountReady(account)) {
    audit('system', 'simplesender.private_not_ready',
      `${source}: text to private number of user ${account.ownerId} while it is ${account.adminDisabled ? 'disabled by admin' : !account.ownerEnabled ? 'turned off by the owner' : !modeAllowsPrivate() ? 'not allowed by the admin mode (' + mode() + ')' : 'not connected'} — not answered (polling can still deliver it after it is back on)`);
    return { action: 'private_not_ready' };
  }
  if (rateLimited(account.ownerId, phone)) { seenOnce('in:' + extId); return { action: 'rate_limited' }; }
  const owner = account.owner;
  const isOwner = normalizePhone(owner.phone) === phone;
  const allowRow = isOwner ? null
    : get('SELECT * FROM ss_private_allowlist WHERE owner_id=? AND phone=?', account.ownerId, phone);
  const anyone = account.row && account.row.who_can_text === 'anyone';   // 1.1.49 owner setting
  if (!isOwner && !allowRow && !anyone) {
    seenOnce('in:' + extId);
    const effective = account.row.unknown_mode || 'reply_once';   // 1.1.49 owner setting
    audit('system', 'simplesender.private_unknown',
      `${source}: ${phone} texted the private number ${account.number} of user ${account.ownerId} but is not on the allowed list — ${effective === 'silence' ? 'silence (no reply)' : 'one plain not-allowed reply (at most once a day)'}`);
    if (effective !== 'silence') {
      const notice = get('SELECT * FROM ss_unknown_notices WHERE owner_id=? AND phone=?', account.ownerId, phone);
      if (!notice || now() - (notice.last_notice_at || 0) > 24 * 3600000) {
        run(`INSERT INTO ss_unknown_notices(owner_id, phone, last_notice_at, notices) VALUES(?,?,?,1)
          ON CONFLICT(owner_id, phone) DO UPDATE SET last_notice_at=excluded.last_notice_at, notices=notices+1`,
          account.ownerId, phone, now());
        const bv = balanceValue(account.credits);
        if (!bv || bv.value > 0)
          enqueueText({ toPhone: phone, channel: 'simplesender', kind: 'notice', creditFree: true,
            ss: routeOf(account, phone),
            text: 'Hi — this is a private assistant number. Your number is not on the owner\'s allowed list, so I can\'t chat here. If the owner meant to allow you, please ask them to add your number on their page.' });
      }
    }
    return { action: 'private_unknown' };
  }
  // Provider credits are the limit: a cached zero is re-checked once live
  // (the owner may have just topped up) before refusing.
  let bv = balanceValue(account.credits);
  if (bv && bv.value <= 0) {
    try { bv = balanceValue(await refreshCredits(account, 'incoming')); } catch {}
    if (bv && bv.value <= 0) {
      seenOnce('in:' + extId);
      audit('system', 'simplesender.private_no_credits',
        `${source}: ${phone} texted private number of user ${account.ownerId} but the owner's SimpleSender balance is ${bv.value} — no reply can be sent until they top up`);
      checkLowCredit(privateAccount(account.ownerId), privateAccount(account.ownerId).credits, 'incoming');
      return { action: 'private_no_credits' };
    }
  }
  const { media, mediaFailed } = await mediaFor(m, source);
  updateAccountCache(account, { lastIn: now() });
  const route = routeOf(account, phone);
  const existing = isOwner ? owner : userByPhone(phone);
  if (existing) {
    // Their own account/history (approval rules still apply via the router).
    return handleIncoming({ phone, name: m.name || allowRow?.label || '', text: m.text, media,
      ...(mediaFailed && !media.length ? { mediaFailed } : {}),
      channel: 'simplesender', extId, ss: route });
  }
  const guest = guestFor(owner, allowRow, phone);
  return handleIncoming({ userId: guest.id, phone, name: (allowRow && allowRow.label) || m.name || '', text: m.text, media,
    ...(mediaFailed && !media.length ? { mediaFailed } : {}),
    channel: 'simplesender', extId, ss: { ...route, guest: true } });
}
/** One normalized inbound message -> the right account's router path. */
export async function handleSimplesenderMessage(m, source = 'webhook', account = null) {
  const acct = account || systemAccount();
  return acct.private ? handlePrivateMessage(acct, m, source) : handleSystemMessage(m, source);
}

// ---------- webhook routing/auth ----------
function privateByWebhookToken(token) {
  if (!token) return null;
  const hash = crypto.createHash('sha256').update(String(token)).digest('hex');
  const row = get('SELECT user_id FROM ss_private_accounts WHERE webhook_token_hash=?', hash);
  return row ? privateAccount(row.user_id) : null;
}
function privateBySecret(candidate) {
  if (!candidate) return null;
  for (const r of all('SELECT user_id FROM ss_private_accounts')) {
    const s = secret(privateHookName(r.user_id));
    if (s && safeEqual(String(candidate), s)) return privateAccount(r.user_id);
  }
  return null;
}
function privateByNumber(number) {
  const n = normalizePhone(number);
  if (!n) return null;
  const row = all('SELECT user_id, number FROM ss_private_accounts WHERE number IS NOT NULL AND number<>\'\'')
    .find(r => normalizePhone(r.number) === n);
  return row ? privateAccount(row.user_id) : null;
}
/**
 * POST /webhooks/simplesender (+ /private/<token>).
 * Routing: private token > dedicatedNumber/to > matching private secret >
 * system number / no number (system, as before). Private messages must be
 * authenticated by token or secret; system keeps verify-when-present.
 */
export async function handleWebhook(payload, { secretCandidate = '', privateToken = '' } = {}) {
  let tokenAccount = null;
  if (privateToken) {
    tokenAccount = privateByWebhookToken(privateToken);
    if (!tokenAccount) {
      audit('system', 'simplesender.webhook_refused', 'private webhook URL token did not match any private account — refused');
      throw Object.assign(new Error('Wrong webhook secret'), { status: 401 });
    }
  }
  const msgs = parsePayload(payload, tokenAccount?.number || null);
  if (!msgs.length) {
    audit('system', 'simplesender.unknown_shape',
      `webhook arrived in a shape we do not know yet: ${shapeOf(payload)} — nothing was handled. Paste this line to support so the shape can be added.`);
    return { ok: true, ignored: 'unknown_shape' };
  }
  const secretAccount = privateBySecret(secretCandidate);
  const systemSecret = secret(SEC_HOOK);
  const plans = [];
  for (const m of msgs) {
    const to = normalizePhone(m.to);
    let account = null, auth = '';
    if (tokenAccount) { account = tokenAccount; auth = 'private webhook URL'; }
    else if (to && privateByNumber(to)) {
      account = privateByNumber(to);
      if (!secretAccount || secretAccount.ownerId !== account.ownerId) {
        audit('system', 'simplesender.webhook_refused',
          `webhook to private number ${to} (user ${account.ownerId}) carried no matching private secret — refused; polling on the owner's key will still deliver the real message`);
        throw Object.assign(new Error('Wrong webhook secret'), { status: 401 });
      }
      auth = 'private secret';
    } else if (secretAccount && (!to || normalizePhone(secretAccount.number) === to)) {
      account = secretAccount; auth = 'private secret';
    } else if (!to || (setting('simplesender_number') && to === normalizePhone(setting('simplesender_number')))) {
      if (!modeAllowsSystem()) {
        plans.push({ m, account: null, action: 'system_not_allowed' });
        audit('system', 'simplesender.system_not_allowed',
          `webhook to the system/general number while mode is ${mode()} — ignored (private accounts only)`);
        continue;
      }
      if (systemSecret && secretCandidate && !safeEqual(String(secretCandidate), systemSecret)) {
        audit('system', 'simplesender.webhook_refused', 'webhook carried a WRONG shared secret — refused');
        throw Object.assign(new Error('Wrong webhook secret'), { status: 401 });
      }
      account = systemAccount();
      auth = systemSecret && secretCandidate ? 'system secret' : systemSecret ? 'no shared secret on the webhook — accepted and flagged' : 'no secret set';
    } else {
      plans.push({ m, account: null, action: 'unknown_number' });
      audit('system', 'simplesender.unknown_number',
        `webhook for dedicated number ${to || m.to} which is not the system number and not any linked private number — ignored`);
      continue;
    }
    if (account.private && !modeAllowsPrivate()) {
      plans.push({ m, account: null, action: 'private_not_allowed' });
      audit('system', 'simplesender.private_not_allowed',
        `webhook to private number of user ${account.ownerId} while mode is ${mode()} — ignored (system/general only)`);
      continue;
    }
    plans.push({ m, account, auth });
  }
  const handledPlans = plans.filter(p => p.account);
  if (handledPlans.length) {
    audit('system', 'simplesender.webhook_received',
      `${handledPlans.length} message(s): ` + handledPlans.map(p =>
        `${p.account.private ? 'private user ' + p.account.ownerId : 'system'} ${normalizePhone(p.m.from) || p.m.from || '?'}${p.m.mediaUrls.length ? ' with file' : ''} (${p.m.text.length} chars, ${p.auth})`).join('; ').slice(0, 400));
  }
  const results = [];
  for (const p of plans) {
    if (!p.account) { results.push(p.action); continue; }
    try { results.push((await handleSimplesenderMessage(p.m, 'webhook', p.account)).action); }
    catch (e) { audit('system', 'simplesender.handle_failed', redact(e.message).slice(0, 250)); results.push('failed'); }
  }
  return { ok: true, handled: results };
}

// ---------- polling fallback (every account, on its own key) ----------
async function pollAccount(account, { creditCheck = false } = {}) {
  if (!accountReady(account)) return { handled: 0, seen: 0, skipped: true };
  try {
    const j = await api(account, 'GET', '/v1/messages?page=1&pageSize=50');
    const msgs = parsePayload(j, account.number)
      .filter(m => !m.outbound)
      .filter(m => !m.to || !account.number || normalizePhone(m.to) === normalizePhone(account.number))
      .filter(m => {
        const t = m.timestamp ? Date.parse(m.timestamp) || (Number(m.timestamp) > 1e12 ? Number(m.timestamp) : Number(m.timestamp) * 1000) : 0;
        return !t || t > now() - 24 * 3600000;
      })
      .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
    let handled = 0;
    for (const m of msgs) {
      if (isSeen('in:' + extIdOf(m, account))) continue;
      audit('system', account.private ? 'simplesender.private_poll_received' : 'simplesender.poll_received',
        `polling ${account.private ? 'private account of user ' + account.ownerId : 'system account'} found a message the webhook had not delivered (${normalizePhone(m.from) || m.from}, ${m.text.length} chars)`);
      try { await handleSimplesenderMessage(m, 'poll', account); handled++; }
      catch (e) { audit('system', 'simplesender.handle_failed', redact(e.message).slice(0, 250)); }
    }
    updateAccountCache(account, { lastPoll: now(), lastError: '' });
    const lastCheck = account.private ? (account.row?.last_credit_check || 0) : 0;
    if (creditCheck || now() - lastCheck > 5 * 60000) {
      try { await refreshCredits(accountById(account.id), 'poll'); }
      catch (e) { log('simplesender', 'credit check on poll failed:', redact(e.message).slice(0, 160)); }
    }
    return { handled, seen: msgs.length };
  } catch (e) {
    const msg = redact(e.message).slice(0, 200);
    const prev = account.private ? account.row?.last_error : setting('simplesender_last_error');
    updateAccountCache(account, { lastError: msg, status: account.private ? 'error' : undefined, lastPoll: now() });
    if (prev !== msg)
      audit('system', account.private ? 'simplesender.private_poll_failed' : 'simplesender.poll_failed',
        `${account.private ? 'private user ' + account.ownerId + ': ' : ''}${msg}`);
    return { handled: 0, seen: 0, error: msg };
  }
}
export async function pollOnce(opts = {}) {
  if (!enabled()) return { skipped: true, handled: 0, seen: 0 };
  const accounts = [];
  if (systemAllowed() && hasKey()) accounts.push(systemAccount());
  if (privateAllowed())
    for (const r of all('SELECT user_id FROM ss_private_accounts ORDER BY user_id')) {
      const a = privateAccount(r.user_id);
      if (accountReady(a)) accounts.push(a);
    }
  let handled = 0, seen = 0;
  const per = [];
  for (const account of accounts) {
    const r = await pollAccount(account, { creditCheck: opts.creditCheck !== false });
    handled += r.handled || 0; seen += r.seen || 0;
    per.push({ account_id: account.id, private: account.private, ...r });
  }
  return { handled, seen, accounts: per, ...(accounts.length ? {} : { skipped: true }) };
}
let pollTimer = null, drainTimer = null;
export function startSimplesender() {
  if (!pollTimer) {
    pollTimer = setInterval(() => { if (enabled()) pollOnce({ creditCheck: false }).catch(e => log('simplesender', 'poll failed:', redact(e.message).slice(0, 200))); },
      cfg.testMode ? Math.min(cfg.simplesenderPollMs, 1000) : cfg.simplesenderPollMs);
    pollTimer.unref?.();
  }
  if (!drainTimer) { drainTimer = setInterval(() => drainSimplesender().catch(() => {}), cfg.testMode ? 100 : 5000); drainTimer.unref?.(); }
}
export function stopSimplesender() {
  if (pollTimer) clearInterval(pollTimer); pollTimer = null;
  if (drainTimer) clearInterval(drainTimer); drainTimer = null;
}

// Owner removed: their private key/secret go too, and scoped guests under
// them are removed with their history (allowlist rows are cleared in users.js).
whenRemoving((u) => {
  const guests = [...new Set([
    ...all('SELECT guest_user_id FROM ss_private_allowlist WHERE owner_id=? AND guest_user_id IS NOT NULL', u.id).map(r => r.guest_user_id),
    ...all("SELECT id FROM users WHERE phone LIKE ?", 'ssguest:' + u.id + ':%').map(r => r.id),   // 1.1.49 anyone-mode guests too
  ])];
  setSecret(privateKeyName(u.id), '');
  setSecret(privateHookName(u.id), '');
  for (const gid of guests) { try { removeUser(gid, 'system'); } catch {} }
});
