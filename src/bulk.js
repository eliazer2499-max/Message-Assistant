// 1.1.26: admin bulk message / notification to all users.
// Audience is approved users only (never pending/blocked; the admin's own numbers are left
// out). Each person gets ONE copy on their connected channel: WhatsApp if they connected
// it, otherwise text — or the admin can force text-only / WhatsApp-only. It also appears in
// their app chat history (the outbox row is what the app shows). Sending needs an explicit
// confirm after a preview with the recipient count. Bulk sits at the lowest outbox
// priority, below live replies, so a blast never starves answers; WhatsApp sends are paced
// by whatsapp.js (12/min per agent) and text by the single Messages queue.
import { all, get, run, now, audit, setting } from './db.js';
import { isAdminPhone, publicUser } from './users.js';
import { enqueueText } from './outbox.js';
import * as WA from './whatsapp.js';

export const CHANNELS = ['connected', 'text', 'whatsapp', 'simplesender', 'juliet'];   // 1.1.31; 1.1.48 juliet
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

export function recipients(channel = 'connected') {
  if (!CHANNELS.includes(channel)) throw bad('Unknown channel choice.');
  const rows = all("SELECT * FROM users WHERE status='approved' ORDER BY id")
    .filter(u => !isAdminPhone(u.phone));
  const out = [];
  for (const u of rows) {
    const wa = WA.isConnected(u.id);
    const hasPhone = u.phone && !u.phone.startsWith('conv:') && !u.phone.startsWith('ssguest:');
    // 1.1.46: an admin bulk message only ever uses the SYSTEM/general SimpleSender
    // account — never a private owner's key/credits. Private-only people are
    // reached by text/WhatsApp in 'connected', and are not SimpleSender bulk rows.
    const ss = hasPhone && setting('simplesender_enabled') === '1'
      && ['system', 'both'].includes(setting('simplesender_mode') || 'system')
      && u.last_channel === 'simplesender'
      && (u.last_ss_account_id === null || u.last_ss_account_id === undefined || Number(u.last_ss_account_id) === 0);
    let ch = null;
    // connected = where they actually talk: WhatsApp if connected, else the
    // SimpleSender number if that is their channel, else Google Messages text
    const ju = u.juliet_status === 'connected' && !u.juliet_disabled && setting('juliet_enabled') !== '0';   // 1.1.48
    if (channel === 'connected') ch = wa ? 'whatsapp' : ss ? 'simplesender' : ju && u.last_channel === 'juliet' ? 'juliet' : hasPhone ? 'text' : ju ? 'juliet' : null;
    else if (channel === 'text') ch = hasPhone ? 'text' : null;
    else if (channel === 'whatsapp') ch = wa ? 'whatsapp' : null;
    else if (channel === 'simplesender') ch = ss ? 'simplesender' : null;
    else if (channel === 'juliet') ch = ju ? 'juliet' : null;
    if (ch) out.push({ user: u, channel: ch });
  }
  return out;
}
export function preview({ text = '', channel = 'connected' } = {}) {
  const t = String(text || '').trim();
  const list = recipients(channel);
  return { channel, text: t, count: list.length,
    by_channel: { text: list.filter(r => r.channel === 'text').length, whatsapp: list.filter(r => r.channel === 'whatsapp').length, simplesender: list.filter(r => r.channel === 'simplesender').length, juliet: list.filter(r => r.channel === 'juliet').length },
    recipients: list.map(r => ({ id: r.user.id, label: publicUser(r.user).label, channel: r.channel })) };
}
export function send({ text = '', channel = 'connected', confirm = false } = {}, actor = 'admin') {
  const t = String(text || '').trim();
  if (!t) throw bad('Type the message first.');
  if (t.length > 4000) throw bad('That message is too long (4000 characters at most).');
  if (!confirm) throw bad('Preview it and press confirm first — a message to everyone is never sent by accident.');
  const list = recipients(channel);
  if (!list.length) throw bad('Nobody would receive it with that channel choice.');
  const r = run('INSERT INTO bulk_messages(text, channel, created, created_by, total) VALUES(?,?,?,?,?)',
    t, channel, now(), actor, list.length);
  const bulkId = Number(r.lastInsertRowid);
  for (const { user, channel: ch } of list) {
    const outboxId = enqueueText({ userId: user.id, text: t, kind: 'bulk', priority: 8, channel: ch, ss: ch === 'simplesender' ? { accountId: 0, toPhone: user.phone, fromNumber: setting('simplesender_number') || null } : null });
    run('INSERT INTO bulk_recipients(bulk_id, user_id, channel, outbox_id) VALUES(?,?,?,?)', bulkId, user.id, ch, outboxId);
  }
  audit(actor, 'bulk.sent', `message to ${list.length} approved user(s) by ${channel}: "${t.slice(0, 120)}"`);
  return status(bulkId);
}
export function status(bulkId) {
  const b = get('SELECT * FROM bulk_messages WHERE id=?', Number(bulkId));
  if (!b) return null;
  const rows = all(`SELECT br.user_id, br.channel, o.status, o.error, u.name, u.phone
    FROM bulk_recipients br JOIN users u ON u.id=br.user_id LEFT JOIN outbox o ON o.id=br.outbox_id
    WHERE br.bulk_id=? ORDER BY br.id`, b.id);
  const counts = { sent: 0, queued: 0, failed: 0, other: 0 };
  const failures = [];
  for (const r of rows) {
    if (r.status === 'sent') counts.sent++;
    else if (r.status === 'failed' || r.status === 'cancelled') { counts.failed++; failures.push({ label: r.name || r.phone, channel: r.channel, error: r.error || r.status }); }
    else if (r.status === 'queued' || r.status === 'sending' || r.status === 'unconfirmed') counts.queued++;
    else counts.other++;
  }
  return { id: b.id, text: b.text, channel: b.channel, created: b.created, total: b.total, counts, failures };
}
export function recent(limit = 10) {
  return all('SELECT id FROM bulk_messages ORDER BY id DESC LIMIT ?', limit).map(r => status(r.id));
}
