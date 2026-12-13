// 1.1.31: per-person credits — SimpleSender channel ONLY (FLS's choice for this
// version; Google Messages / WhatsApp / app chat never cost credits).
//   - Every SimpleSender text costs per SMS SEGMENT, incoming and outgoing:
//     GSM-7 text = 160 chars in one segment, 153 per segment after that;
//     Unicode text (emoji, Hebrew, …) = 70 / 67. Extension-table GSM chars
//     ({ } [ ] ~ | ^ € \ and form feed) count as 2.
//   - A picture (MMS) costs a flat admin-set amount instead of segments.
//   - The admin sets credits-per-segment (default 1), the MMS cost (default 3)
//     and the starting credits each person gets once (default 100).
//   - A message that crosses zero is still served (and charged); the NEXT one
//     is not — the person gets one plain out-of-credits text (free, at most
//     once per 6 hours) and no service until the admin tops them up.
//   - Texting BALANCE and the out-of-credits notice are free, so the number
//     they hear is the number they have. Login PINs never cost credits.
//   - The admin's own number is exempt (the operator is not their own customer).
// Every grant and deduction is a credit_ledger row (the audit trail); grants
// and out-of-credits also land in Activity.
import { all, get, run, now, setting, audit, tx } from './db.js';
import { isAdminPhone, userById } from './users.js';

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
export const perSegment = () => Math.max(0, num(setting('credits_per_segment'), 1));
export const mmsCost = () => Math.max(0, num(setting('credits_mms_cost'), 3));
export const defaultStart = () => Math.max(0, num(setting('credits_default_start'), 100));
export const fmt = (n) => {
  const x = Math.round(num(n, 0) * 100) / 100;
  return Number.isInteger(x) ? String(x) : String(x);
};

// GSM 03.38 basic character set (each 1 septet) + extension set (2 septets).
const GSM_BASIC = new Set([...'@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà']);
const GSM_EXT = new Set([...'\f^{}\\[]~|€']);
/** SMS segments for a text: { segments, unicode, units }. Empty text = 0. */
export function segments(text) {
  const s = String(text || '');
  if (!s) return { segments: 0, unicode: false, units: 0 };
  let units = 0, gsm = true;
  for (const ch of s) {
    if (GSM_BASIC.has(ch)) units += 1;
    else if (GSM_EXT.has(ch)) units += 2;
    else { gsm = false; break; }
  }
  if (gsm) return { segments: units <= 160 ? 1 : Math.ceil(units / 153), unicode: false, units };
  const u = s.length;   // UTF-16 code units (an emoji counts 2, like UCS-2 SMS)
  return { segments: u <= 70 ? 1 : Math.ceil(u / 67), unicode: true, units: u };
}
/** Credit cost of one SimpleSender message. MMS = flat cost (caption included). */
export function costOf(text, { mms = false } = {}) {
  if (mms) return { cost: mmsCost(), segments: 0, mms: true };
  const seg = segments(text);
  return { cost: seg.segments * perSegment(), segments: seg.segments, unicode: seg.unicode, mms: false };
}

function ledger(userId, delta, balanceAfter, kind, { channel = 'simplesender', segments: seg = null, detail = '', actor = 'system', outboxId = null } = {}) {
  run('INSERT INTO credit_ledger(user_id, delta, balance_after, kind, channel, segments, detail, actor, outbox_id, ts) VALUES(?,?,?,?,?,?,?,?,?,?)',
    Number(userId), delta, balanceAfter, kind, channel, seg, String(detail).slice(0, 300), actor, outboxId, now());
}
/** Grant the starting credits once (first time the balance is looked at). */
export function ensureBalance(user) {
  const u = typeof user === 'object' ? user : userById(user);
  if (!u) return 0;
  if (u.credits !== null && u.credits !== undefined) return num(u.credits, 0);
  const start = defaultStart();
  tx(() => {
    const fresh = userById(u.id);
    if (fresh.credits !== null && fresh.credits !== undefined) return;
    run('UPDATE users SET credits=? WHERE id=?', start, u.id);
    ledger(u.id, start, start, 'starting', { detail: 'starting credits' });
  });
  return num(userById(u.id).credits, 0);
}
export const balanceOf = (user) => ensureBalance(user);
export const exempt = (user) => !!(user && isAdminPhone(user.phone));

/** Admin: add (or take away, negative) credits. Returns the new balance. */
export function addCredits(userId, amount, actor = 'admin', detail = '') {
  const u = userById(userId); if (!u) throw Object.assign(new Error('That person is not on the list any more'), { status: 404 });
  const amt = num(amount, NaN);
  if (!Number.isFinite(amt) || amt === 0) throw Object.assign(new Error('Type how many credits to add (or a negative number to take away).'), { status: 400 });
  ensureBalance(u);
  let bal;
  tx(() => {
    bal = num(userById(u.id).credits, 0) + amt;
    run('UPDATE users SET credits=? WHERE id=?', bal, u.id);
    ledger(u.id, amt, bal, amt > 0 ? 'grant' : 'adjust', { actor, detail: detail || (amt > 0 ? 'admin added credits' : 'admin took credits away') });
  });
  audit(actor, 'credits.grant', `#${u.id} ${u.phone}: ${amt > 0 ? '+' : ''}${fmt(amt)} credits, balance ${fmt(bal)}`);
  return bal;
}
/** Admin: set the balance to an exact number. */
export function setCredits(userId, amount, actor = 'admin') {
  const u = userById(userId); if (!u) throw Object.assign(new Error('That person is not on the list any more'), { status: 404 });
  const target = num(amount, NaN);
  if (!Number.isFinite(target) || target < 0) throw Object.assign(new Error('Type the new balance (0 or more).'), { status: 400 });
  const before = ensureBalance(u);
  tx(() => {
    run('UPDATE users SET credits=? WHERE id=?', target, u.id);
    ledger(u.id, target - before, target, 'set', { actor, detail: 'admin set the balance' });
  });
  audit(actor, 'credits.set', `#${u.id} ${u.phone}: balance set to ${fmt(target)} (was ${fmt(before)})`);
  return target;
}
/**
 * Charge one SimpleSender message. Returns { cost, balance, exempt }.
 * The balance may go below zero (the message that crosses zero is served).
 */
export function charge(user, text, { mms = false, direction = 'in', outboxId = null } = {}) {
  if (!user) return { cost: 0, balance: 0, exempt: true };
  if (exempt(user)) return { cost: 0, balance: ensureBalance(user), exempt: true };
  const { cost, segments: seg } = costOf(text, { mms });
  ensureBalance(user);
  let bal;
  tx(() => {
    bal = num(userById(user.id).credits, 0) - cost;
    run('UPDATE users SET credits=? WHERE id=?', bal, user.id);
    ledger(user.id, -cost, bal, direction === 'out' ? 'message_out' : 'message_in',
      { segments: mms ? null : seg, outboxId, detail: mms ? `MMS picture ${direction}` : `${seg} segment(s) ${direction}` });
  });
  return { cost, balance: bal, exempt: false, segments: seg };
}
/** May this person be served on SimpleSender right now? (admin always; balance > 0) */
export function canServe(user) {
  if (!user) return false;
  if (exempt(user)) return true;
  return ensureBalance(user) > 0;
}
export function balanceText(user) {
  if (exempt(user)) return 'You are the admin — texting here does not use credits.';
  const bal = ensureBalance(user);
  const per = perSegment(), mms = mmsCost();
  return `Your credit balance is ${fmt(bal)} credit${bal === 1 ? '' : 's'}. Each text segment in or out costs ${fmt(per)} credit${per === 1 ? '' : 's'} (a short text is 1 segment); a picture costs ${fmt(mms)}. Texting BALANCE is free.`;
}
export function outOfCreditsText(user) {
  return `You are out of credits (balance ${fmt(ensureBalance(user))}), so I can't answer by text here until the admin adds more credits for you. Your message was received. Text BALANCE any time to check — that is free.`;
}
/** One out-of-credits notice per person per 6 hours (the notice itself is free). */
export function noticeDue(userId) {
  const last = get("SELECT ts FROM credit_ledger WHERE user_id=? AND kind='out_of_credits_notice' ORDER BY id DESC LIMIT 1", Number(userId));
  return !last || now() - last.ts > 6 * 3600000;
}
export function markNotice(user) {
  const bal = ensureBalance(user);
  ledger(user.id, 0, bal, 'out_of_credits_notice', { detail: 'told once: out of credits' });
  audit('system', 'credits.out', `#${user.id} ${user.phone}: out of credits (balance ${fmt(bal)}); told once, no service until topped up`);
}
export function recentLedger(userId, limit = 20) {
  return all('SELECT id, delta, balance_after, kind, channel, segments, detail, actor, ts FROM credit_ledger WHERE user_id=? ORDER BY id DESC LIMIT ?', Number(userId), limit);
}
export function statusFor(user) {
  if (!user) return null;
  return { balance: ensureBalance(user), exempt: exempt(user), per_segment: perSegment(), mms_cost: mmsCost(),
    recent: recentLedger(user.id, 10) };
}
