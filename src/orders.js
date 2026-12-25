// 1.1.26: ordering with an always-confirm gate.
// The assistant may prepare an order in the person's browser (their vault logins / saved
// payment on the store account), but NOTHING is ordered until the person replies YES to a
// server-sent question naming exactly what, from where, price + delivery + total.
// No YES = no order. A changed price/item = a fresh question. Card numbers are never asked
// for by text/chat — payment only from what the person saved (vault / store account), and
// the secure vault link is sent when nothing is saved. Honest limit: there is no generic
// card-typing tool; checkout uses the store account's saved payment after vault login,
// and a store that demands a fresh card stops with a plain message.
import { all, get, run, now, audit } from './db.js';
import { enqueueText } from './outbox.js';
import { addMessage } from './users.js';

export const ORDER_TTL_MS = 30 * 60000;
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const clean = (s, n = 300) => String(s || '').trim().slice(0, n);

export function expire() {
  run("UPDATE orders SET status='expired' WHERE status='pending_confirmation' AND expires<?", now());
}
export function pendingFor(userId) {
  expire();
  return get("SELECT * FROM orders WHERE user_id=? AND status='pending_confirmation' ORDER BY id DESC LIMIT 1", Number(userId)) || null;
}
export function questionText(o) {
  return `Please confirm this order:\n• What: ${o.summary}\n• From: ${o.store || 'the provider'}\n• Price: ${o.price_text || '—'}\n• When / details: ${o.delivery_text || '—'}\n• Total: ${o.total_text || '—'}\n\nReply YES to place this order, or NO to cancel. Nothing is ordered or booked until you reply YES.`;
}
/** The assistant prepared everything and asks. Sends the exact question on their channel. */
export function requestConfirmation(user, { summary, store = '', price = '', delivery = '', total = '', channel = 'text', ss = null } = {}) {
  const s = clean(summary, 500);
  if (!s) throw bad('Say exactly what would be ordered.');
  if (!clean(total, 80)) throw bad('Give the total (price + delivery) so the person can confirm the real amount.');
  // a fresh question replaces an older unanswered one (price/item changed = fresh YES)
  run("UPDATE orders SET status='cancelled' WHERE user_id=? AND status='pending_confirmation'", user.id);
  const r = run(`INSERT INTO orders(user_id, summary, store, price_text, delivery_text, total_text, status, created, expires, ss_account_id, ss_to_phone, ss_from_number)
    VALUES(?,?,?,?,?,?,'pending_confirmation',?,?,?,?,?)`,
    user.id, s, clean(store, 120), clean(price, 80), clean(delivery, 80), clean(total, 80), now(), now() + ORDER_TTL_MS,
    ss ? Number(ss.accountId ?? ss.ownerId ?? 0) : null, ss?.toPhone || null, ss?.fromNumber || null);
  const o = get('SELECT * FROM orders WHERE id=?', Number(r.lastInsertRowid));
  const text = questionText(o);
  enqueueText({ userId: user.id, text, kind: 'reply', channel: ['whatsapp', 'simplesender', 'juliet'].includes(channel) ? channel : 'text', ss });
  addMessage(user.id, 'assistant', text);
  audit('assistant', 'order.confirmation_asked', `#${o.id} for user ${user.id}: ${s.slice(0, 120)} — total ${o.total_text}`);
  return o;
}
/** The person's YES/NO (router). Returns the order when it decided one. */
export function decide(user, yes) {
  const o = pendingFor(user.id);
  if (!o) return null;
  if (yes) {
    run("UPDATE orders SET status='confirmed', confirmed_at=? WHERE id=?", now(), o.id);
    audit('user#' + user.id, 'order.confirmed', `#${o.id}: ${o.summary.slice(0, 120)} — total ${o.total_text}`);
  } else {
    run("UPDATE orders SET status='cancelled' WHERE id=?", o.id);
    audit('user#' + user.id, 'order.cancelled', `#${o.id}: ${o.summary.slice(0, 120)}`);
  }
  return get('SELECT * FROM orders WHERE id=?', o.id);
}
/** After checkout: record + tell the person in plain words (no links unless asked). */
export function placed(user, orderId, confirmation, channel = 'text', ss = null) {
  const o = get('SELECT * FROM orders WHERE id=? AND user_id=?', Number(orderId), user.id);
  if (!o) throw bad('That order is not waiting.');
  if (o.status !== 'confirmed') throw bad(`That order is ${o.status.replace(/_/g, ' ')} — it can only be placed after the person replies YES.`);
  const detail = clean(confirmation, 600) || 'Order placed.';
  run("UPDATE orders SET status='placed', placed_at=?, confirmation_detail=? WHERE id=?", now(), detail, o.id);
  const text = `Your order is placed ✓\n• ${o.summary}\n• From: ${o.store || 'the provider'}\n• Total: ${o.total_text}\n• ${detail}`;
  enqueueText({ userId: user.id, text, kind: 'reply', channel: ['whatsapp', 'simplesender', 'juliet'].includes(channel) ? channel : 'text', ss: ss || (o.ss_account_id !== null && o.ss_account_id !== undefined ? { accountId: Number(o.ss_account_id) || 0, toPhone: o.ss_to_phone || null, fromNumber: o.ss_from_number || null } : null) });
  addMessage(user.id, 'assistant', text);
  audit('assistant', 'order.placed', `#${o.id} for user ${user.id}: ${o.summary.slice(0, 120)} — total ${o.total_text}`);
  return get('SELECT * FROM orders WHERE id=?', o.id);
}
export function cancel(user, orderId) {
  const o = get('SELECT * FROM orders WHERE id=? AND user_id=?', Number(orderId), user.id);
  if (!o) return null;
  if (o.status === 'pending_confirmation' || o.status === 'confirmed') {
    run("UPDATE orders SET status='cancelled' WHERE id=?", o.id);
    audit('assistant', 'order.cancelled', `#${o.id}: ${o.summary.slice(0, 120)}`);
  }
  return get('SELECT * FROM orders WHERE id=?', o.id);
}
export function recent(limit = 20) { expire(); return all('SELECT * FROM orders ORDER BY id DESC LIMIT ?', limit); }
