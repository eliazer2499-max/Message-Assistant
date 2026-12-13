// 1.1.31: SimpleSender texting (FLS's saved developer page is the ground truth
// for sending): base https://simplesenderapi.com, Authorization: Bearer <key>.
//   POST /v1/messages/send {to, message, imageUrl?, dedicatedNumber?}
//   POST /v1/messages/upload-image (multipart "file") -> {url}
//   GET  /v1/messages/credits, GET /v1/messages/dedicated-numbers,
//   GET  /v1/messages?page&pageSize (list)
// The API key is the ADMIN's, sealed in secrets, never shown back/logged/given
// to the model. Saving a key tests it immediately (credits + numbers) and says
// plainly whether it works. People text the dedicated number and chat with the
// same assistant (same person by phone, default chat, brain, terms, approval);
// replies go back by SimpleSender and cost credits (credits.js).
// INCOMING: their webhook payload format is UNKNOWN (only "webhook settings
// exist in their dashboard"), so POST /webhooks/simplesender parses defensively
// across plausible field spellings, dedupes by message id, and writes a loud
// Activity line for every arrival (simplesender.webhook_received, or
// simplesender.unknown_shape with the shape — key names only, no secrets).
// A shared secret can be generated in admin: if a webhook carries it (header
// x-webhook-secret, Authorization: Bearer, or ?secret=) it must match; a
// webhook with NO secret is still accepted but flagged in Activity — chosen so
// a dashboard that cannot send a secret does not silently break texting.
// Polling GET /v1/messages is the fallback; dedupe is shared with the webhook.
// LIVE-UNTESTED against real SimpleSender until FLS pastes a real key.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, get, run, now, setting, setSetting, secret, setSecret, hasSecret, rememberSecret, audit, log, redact, isSeen } from './db.js';
import { cfg } from './config.js';
import { userById, userByPhone, normalizePhone } from './users.js';
import { enqueueText, setSimplesenderDrain } from './outbox.js';
import { handleIncoming } from './router.js';
import * as CREDITS from './credits.js';
import { safeEqual } from './crypto.js';

const SEC_KEY = 'simplesender_api_key';
const SEC_HOOK = 'simplesender_webhook_secret';
export const enabled = () => setting('simplesender_enabled') === '1';
export const hasKey = () => hasSecret(SEC_KEY);
export const ready = () => enabled() && hasKey();
export const otpSource = () => (setting('otp_source') === 'simplesender' ? 'simplesender' : 'google');

function jsonSetting(k, d) { try { return JSON.parse(setting(k) || ''); } catch { return d; } }
/** What the admin page may see — never the API key. The webhook secret IS shown
 *  (the admin must paste it into SimpleSender's dashboard if they use it). */
export function status() {
  return { enabled: enabled(), has_key: hasKey(), ready: ready(),
    number: setting('simplesender_number') || '',
    numbers: jsonSetting('simplesender_numbers', []),
    credits: jsonSetting('simplesender_credits', null),
    webhook_url: cfg.publicUrl + '/webhooks/simplesender',
    webhook_secret: secret(SEC_HOOK) || '',
    last_in: Number(setting('simplesender_last_in')) || 0,
    last_out: Number(setting('simplesender_last_out')) || 0,
    last_error: setting('simplesender_last_error') || '',
    last_test: Number(setting('simplesender_last_test')) || 0,
    otp_source: otpSource(),
    credits_settings: { default_start: CREDITS.defaultStart(), per_segment: CREDITS.perSegment(), mms_cost: CREDITS.mmsCost() } };
}
const bad = (m) => Object.assign(new Error(m), { status: 400 });

/** Save admin setup. A pasted key is tested ON ENTRY and the result returned. */
export async function saveConfig(b = {}, actor = 'admin') {
  if (b.enabled !== undefined) {
    setSetting('simplesender_enabled', b.enabled ? '1' : '0');
    audit(actor, 'simplesender.' + (b.enabled ? 'on' : 'off'), b.enabled ? 'SimpleSender texting on' : 'SimpleSender texting off (queued rows wait)');
  }
  if (b.number !== undefined) {
    const n = String(b.number || '').trim();
    if (n && !normalizePhone(n)) throw bad('That dedicated number does not look like a phone number.');
    setSetting('simplesender_number', n ? (normalizePhone(n) || n) : '');
    audit(actor, 'simplesender.number', n ? 'dedicated number set to ' + normalizePhone(n) : 'dedicated number cleared (SimpleSender default)');
  }
  if (b.otp_source !== undefined) {
    if (!['google', 'simplesender'].includes(String(b.otp_source))) throw bad('Pick where login PINs are sent: Google Messages or SimpleSender.');
    setSetting('otp_source', String(b.otp_source));
    audit(actor, 'otp.source', 'login PINs by ' + (b.otp_source === 'simplesender' ? 'SimpleSender' : 'Google Messages'));
  }
  for (const [k, label] of [['credits_default_start', 'starting credits'], ['credits_per_segment', 'credits per segment'], ['credits_mms_cost', 'MMS cost']]) {
    if (b[k] !== undefined) {
      const v = Number(b[k]);
      if (!Number.isFinite(v) || v < 0 || v > 100000) throw bad(`Type the ${label} (0 or more).`);
      setSetting(k, String(v));
      audit(actor, 'credits.settings', `${label} = ${v}`);
    }
  }
  let test = null;
  if (b.api_key) {
    const key = String(b.api_key).replace(/\s+/g, '');
    if (key.length < 8) throw bad('That does not look like a SimpleSender API key — paste the whole key.');
    setSecret(SEC_KEY, key); rememberSecret(key);
    audit(actor, 'simplesender.key_saved', 'SimpleSender API key saved (sealed) — testing it now');
    test = await testConnection(actor);
  }
  if (enabled()) startSimplesender();
  drainSimplesender().catch(() => {});
  return { ...status(), ...(test ? { test } : {}) };
}
export function generateWebhookSecret(actor = 'admin') {
  const s = crypto.randomBytes(18).toString('base64url');
  setSecret(SEC_HOOK, s); rememberSecret(s);
  audit(actor, 'simplesender.webhook_secret', 'a new webhook shared secret was generated (shown in admin only)');
  return status();
}

// ---------- the SimpleSender API ----------
async function api(method, p, body = null, timeoutMs = 30000) {
  const key = secret(SEC_KEY);
  if (!key) { const e = new Error('SimpleSender is not set up yet — paste the API key in Settings → SimpleSender.'); e.noKey = true; throw e; }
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
/** Prove the key NOW: credits + dedicated numbers, cached for the admin page. */
export async function testConnection(actor = 'admin') {
  if (!hasKey()) return { ok: false, error: 'No API key saved yet — paste it above and press Save; it is tested right away.' };
  try {
    const credits = await api('GET', '/v1/messages/credits');
    const nums = await api('GET', '/v1/messages/dedicated-numbers');
    const numbers = (Array.isArray(nums.numbers) ? nums.numbers : [])
      .map(n => ({ phoneNumber: String(n.phoneNumber || n.phone_number || n.number || ''),
        name: String(n.name || ''), isDefault: !!n.isDefault, id: n.tollFreeNumberId ?? n.id ?? null }))
      .filter(n => n.phoneNumber);
    setSetting('simplesender_credits', JSON.stringify(credits));
    setSetting('simplesender_numbers', JSON.stringify(numbers));
    setSetting('simplesender_last_test', String(now()));
    setSetting('simplesender_last_error', '');
    if (!setting('simplesender_number') && numbers.length) {
      const pick = numbers.find(n => n.isDefault) || numbers[0];
      setSetting('simplesender_number', normalizePhone(pick.phoneNumber) || pick.phoneNumber);
    }
    audit('system', 'simplesender.test_ok',
      `key works: ${credits.creditsRemaining ?? '?'} SimpleSender credits left, ${numbers.length} dedicated number(s)`);
    return { ok: true, credits, numbers,
      message: `Connected ✓ SimpleSender accepted the key. Credits left there: ${credits.creditsRemaining ?? '—'}${credits.balanceRemaining !== undefined && credits.balanceRemaining !== null ? ` (balance ${credits.balanceRemaining})` : ''}. Dedicated number(s): ${numbers.map(n => n.phoneNumber).join(', ') || 'none listed'}.` };
  } catch (e) {
    const reason = e.status === 401 || e.status === 403
      ? `SimpleSender refused the key (${e.status}). Create a new API key in SimpleSender and paste it here again.`
      : redact(e.message).slice(0, 220);
    setSetting('simplesender_last_test', String(now()));
    setSetting('simplesender_last_error', reason);
    audit('system', 'simplesender.test_failed', redact(e.message).slice(0, 250));
    return { ok: false, error: reason };
  }
}
/** Send one text/MMS directly (OTP + the outbox drain). Returns their answer. */
export async function sendDirect({ to, text = '', imageUrl = null }) {
  const body = { to: normalizePhone(to) || String(to), message: String(text || '') };
  if (imageUrl) body.imageUrl = imageUrl;
  const num = setting('simplesender_number');
  if (num) body.dedicatedNumber = num;
  const r = await api('POST', '/v1/messages/send', body);
  setSetting('simplesender_last_out', String(now()));
  setSetting('simplesender_last_error', '');
  return r;
}
const MIME_OF_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };
export const isImageFile = (file) => !!MIME_OF_EXT[path.extname(String(file || '')).toLowerCase()];
async function uploadImage(file) {
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).toLowerCase();
  const form = new FormData();
  form.append('file', new Blob([buf], { type: MIME_OF_EXT[ext] || 'application/octet-stream' }), path.basename(file));
  const r = await api('POST', '/v1/messages/upload-image', form, 120000);
  const url = r.url || r.imageUrl || r.publicUrl;
  if (!url) throw new Error('SimpleSender did not give an address for the uploaded picture');
  return url;
}

// ---------- outgoing: the simplesender rows of the outbox ----------
let draining = false;
const holdUntil = new Map(), lastMediaNote = new Map();
export async function drainSimplesender() {
  if (draining || !ready()) return;
  draining = true;
  try {
    for (;;) {
      const m = all("SELECT * FROM outbox WHERE status='queued' AND channel='simplesender' ORDER BY priority, id LIMIT 50")
        .find(r => (holdUntil.get(r.id) || 0) <= Date.now());
      if (!m) return;
      const u = m.user_id ? userById(m.user_id) : (m.to_phone ? userByPhone(m.to_phone) : null);
      const phone = m.to_phone || (u && !u.phone.startsWith('conv:') ? u.phone : null);
      if (!phone) {
        run("UPDATE outbox SET status='failed', error=? WHERE id=?", 'no phone number for this person', m.id);
        audit('system', 'simplesender.failed', `#${m.id} (${m.kind}): no phone number`);
        continue;
      }
      // audio / files cannot travel as imageUrl: say so in plain words, never a link
      if (m.media && !isImageFile(m.media)) {
        run("UPDATE outbox SET status='failed', error=? WHERE id=?", 'SimpleSender can only send pictures as MMS, not this file', m.id);
        audit('system', 'simplesender.media_refused', `#${m.id} (${m.kind}): file cannot go by SimpleSender MMS — person told in plain words, no link sent`);
        if (u && m.kind !== 'notice') {
          const last = lastMediaNote.get(u.id) || 0;
          if (Date.now() - last > 600000) {
            lastMediaNote.set(u.id, Date.now());
            enqueueText({ userId: u.id, channel: 'simplesender', kind: 'notice', creditFree: true,
              text: 'I tried to send you that voice note / file, but on this texting number I can only send pictures and words — not audio or files. Sorry about that. Ask me and I will answer in words, or use the app / WhatsApp for voice notes.' });
          }
        }
        continue;
      }
      run("UPDATE outbox SET status='sending', tries=tries+1 WHERE id=?", m.id);
      try {
        let imageUrl = null;
        if (m.media) imageUrl = await uploadImage(m.media);
        const caption = String(m.text || '').trim();
        await sendDirect({ to: phone, text: imageUrl ? (caption || 'Picture') : caption, imageUrl });
        run("UPDATE outbox SET status='sent', sent_at=?, error=NULL WHERE id=?", now(), m.id);
        holdUntil.delete(m.id);
        // credits: charged once, on the successful send. PINs (kind code),
        // BALANCE / out-of-credits / media notices (credit_free) and the
        // admin's own number never cost credits.
        if (u && !m.credit_free && m.kind !== 'code' && !m.credit_charged) {
          const ch = CREDITS.charge(u, caption, { mms: !!imageUrl, direction: 'out', outboxId: m.id });
          run('UPDATE outbox SET credit_cost=?, credit_charged=1 WHERE id=?', ch.cost, m.id);
        }
      } catch (e) {
        const tries = get('SELECT tries FROM outbox WHERE id=?', m.id).tries;
        const limit = m.media ? 3 : (m.kind === 'code' || m.kind === 'admin' ? 3 : 6);
        setSetting('simplesender_last_error', redact(e.message).slice(0, 220));
        if (tries >= limit) {
          holdUntil.delete(m.id);
          run("UPDATE outbox SET status='failed', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          audit('system', 'simplesender.failed', `#${m.id} (${m.kind}): ${redact(e.message).slice(0, 250)}`);
          if (m.media && u && m.kind !== 'notice') {
            const last = lastMediaNote.get(u.id) || 0;
            if (Date.now() - last > 600000) {
              lastMediaNote.set(u.id, Date.now());
              enqueueText({ userId: u.id, channel: 'simplesender', kind: 'notice', creditFree: true,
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

// ---------- login PINs (OTP source: Google Messages or SimpleSender) ----------
/**
 * Send a login PIN by text. The admin picks the source; WhatsApp choice is
 * handled by the caller. SimpleSender chosen but broken → fall back to Google
 * Messages and say so in Activity — a code is never lost silently.
 * PINs never deduct user credits.
 */
export async function sendOtpText({ userId = null, phone, text }) {
  if (otpSource() === 'simplesender') {
    if (ready()) {
      try {
        await sendDirect({ to: phone, text });
        audit('system', 'otp.sent', `login PIN by SimpleSender to ${phone.slice(0, 4)}…`);
        return { channel: 'simplesender' };
      } catch (e) {
        audit('system', 'otp.simplesender_failed_fallback',
          `SimpleSender could not send the login PIN (${redact(e.message).slice(0, 180)}); sent by Google Messages instead`);
      }
    } else {
      audit('system', 'otp.simplesender_failed_fallback',
        'login PINs are set to SimpleSender but it is off / has no key; sent by Google Messages instead');
    }
  }
  enqueueText({ userId, toPhone: userId ? null : phone, text, kind: 'code', channel: 'text' });
  return { channel: 'text' };
}

// ---------- incoming: webhook (defensive) + polling fallback ----------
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
export function parseMessage(m) {
  if (!m || typeof m !== 'object') return null;
  const from = pick(m, ['from', 'phone', 'sender', 'fromNumber', 'from_number', 'senderNumber', 'msisdn', 'contact', 'number']);
  const text = pick(m, ['message', 'text', 'body', 'content', 'messageText', 'message_text']);
  const id = pick(m, ['id', 'messageId', 'message_id', 'sid', 'uuid', 'externalId']);
  const dir = String(pick(m, ['direction', 'type', 'status', 'event']) || '').toLowerCase();
  const to = pick(m, ['to', 'toNumber', 'to_number', 'recipient', 'dedicatedNumber']);
  const urls = mediaUrlsOf(m);
  const textStr = typeof text === 'string' ? text : (text && typeof text.body === 'string' ? text.body : '');
  if (!from && !textStr && !urls.length) return null;
  const outbound = /outbound|outgoing|^sent$/.test(dir)
    || (from && setting('simplesender_number') && normalizePhone(String(from)) === normalizePhone(setting('simplesender_number')));
  return { id: id !== undefined ? String(id) : '', from: from ? String(from) : '',
    to: to ? String(to) : '', text: String(textStr || ''), mediaUrls: urls,
    name: String(pick(m, ['name', 'senderName', 'contactName']) || ''),
    timestamp: pick(m, ['timestamp', 'createdAt', 'created_at', 'date', 'time']) || null,
    outbound };
}
/** A whole webhook/list payload -> normalized messages (possibly empty). */
export function parsePayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const lists = [payload.messages, payload.data, payload.items, payload.events];
  for (const l of lists) if (Array.isArray(l)) return l.map(x => parseMessage(x?.message && typeof x.message === 'object' ? { ...x, ...x.message } : x)).filter(Boolean);
  const one = (payload.message && typeof payload.message === 'object') ? { ...payload, ...payload.message }
    : (payload.data && typeof payload.data === 'object') ? { ...payload, ...payload.data } : payload;
  const m = parseMessage(one);
  return m ? [m] : [];
}
const shapeOf = (payload) => {
  if (!payload || typeof payload !== 'object') return typeof payload;
  const keys = Object.keys(payload).slice(0, 12);
  const inner = payload.message && typeof payload.message === 'object' ? ' message:{' + Object.keys(payload.message).slice(0, 12).join(',') + '}'
    : payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? ' data:{' + Object.keys(payload.data).slice(0, 12).join(',') + '}' : '';
  return '{' + keys.join(',') + '}' + inner;
};
const extIdOf = (m) => 'ss:' + (m.id || crypto.createHash('sha256')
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
/** One normalized inbound message -> the same router as every other channel. */
export async function handleSimplesenderMessage(m, source = 'webhook') {
  if (m.outbound) return { action: 'outbound_ignored' };
  const phone = normalizePhone(m.from);
  if (!phone) {
    audit('system', 'simplesender.unknown_shape', `${source}: a message with no readable sender number (from="${String(m.from).slice(0, 40)}")`);
    return { action: 'no_sender' };
  }
  if (isSeen('in:' + extIdOf(m))) return { action: 'duplicate' };
  let media = [], mediaFailed = null;
  for (const url of m.mediaUrls.slice(0, 4)) {
    try { media.push(await downloadMedia(url)); }
    catch (e) {
      mediaFailed = kindOfUrl(url);
      audit('system', 'simplesender.media_failed', `${source}: incoming file could not be downloaded (${redact(e.message).slice(0, 160)})`);
    }
  }
  setSetting('simplesender_last_in', String(now()));
  return handleIncoming({ phone, name: m.name || '', text: m.text, media,
    ...(mediaFailed && !media.length ? { mediaFailed } : {}),
    channel: 'simplesender', extId: extIdOf(m) });
}
/**
 * POST /webhooks/simplesender. Secret: verified when present, flagged when
 * absent (see header). Unknown shapes are answered 200 + Activity, so the
 * provider does not retry-storm and FLS can paste us the shape line.
 */
export async function handleWebhook(payload, { secretCandidate = '' } = {}) {
  const want = secret(SEC_HOOK);
  if (want && secretCandidate && !safeEqual(String(secretCandidate), want)) {
    audit('system', 'simplesender.webhook_refused', 'webhook carried a WRONG shared secret — refused');
    throw Object.assign(new Error('Wrong webhook secret'), { status: 401 });
  }
  const msgs = parsePayload(payload);
  if (!msgs.length) {
    audit('system', 'simplesender.unknown_shape',
      `webhook arrived in a shape we do not know yet: ${shapeOf(payload)} — nothing was handled. Paste this line to support so the shape can be added.`);
    return { ok: true, ignored: 'unknown_shape' };
  }
  audit('system', 'simplesender.webhook_received',
    `${msgs.length} message(s)${want && !secretCandidate ? ' (no shared secret on the webhook — accepted; add the secret in SimpleSender if it lets you)' : ''}: ` +
    msgs.map(m => `${normalizePhone(m.from) || m.from || '?'} ${m.mediaUrls.length ? 'with file ' : ''}(${m.text.length} chars)`).join('; ').slice(0, 300));
  const results = [];
  for (const m of msgs) {
    try { results.push((await handleSimplesenderMessage(m, 'webhook')).action); }
    catch (e) { audit('system', 'simplesender.handle_failed', redact(e.message).slice(0, 250)); results.push('failed'); }
  }
  return { ok: true, handled: results };
}
/** Polling fallback: recent inbound from GET /v1/messages, deduped vs webhook. */
export async function pollOnce() {
  if (!ready()) return { skipped: true };
  const j = await api('GET', '/v1/messages?page=1&pageSize=50');
  const msgs = parsePayload(j)
    .filter(m => !m.outbound)
    .filter(m => {   // never answer ancient history on a first poll
      const t = m.timestamp ? Date.parse(m.timestamp) || (Number(m.timestamp) > 1e12 ? Number(m.timestamp) : Number(m.timestamp) * 1000) : 0;
      return !t || t > now() - 24 * 3600000;
    })
    .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  let handled = 0;
  for (const m of msgs) {
    if (isSeen('in:' + extIdOf(m))) continue;
    audit('system', 'simplesender.poll_received', `polling found a message the webhook had not delivered (${normalizePhone(m.from) || m.from}, ${m.text.length} chars)`);
    try { await handleSimplesenderMessage(m, 'poll'); handled++; }
    catch (e) { audit('system', 'simplesender.handle_failed', redact(e.message).slice(0, 250)); }
  }
  return { handled, seen: msgs.length };
}
let pollTimer = null, drainTimer = null;
export function startSimplesender() {
  if (!pollTimer) {
    pollTimer = setInterval(() => { if (ready()) pollOnce().catch(e => {
      const msg = redact(e.message).slice(0, 200);
      if (setting('simplesender_last_error') !== msg) {
        setSetting('simplesender_last_error', msg);
        audit('system', 'simplesender.poll_failed', msg);
      }
    }); }, cfg.testMode ? Math.min(cfg.simplesenderPollMs, 1000) : cfg.simplesenderPollMs);
    pollTimer.unref?.();
  }
  if (!drainTimer) { drainTimer = setInterval(() => drainSimplesender().catch(() => {}), cfg.testMode ? 100 : 5000); drainTimer.unref?.(); }
}
export function stopSimplesender() {
  if (pollTimer) clearInterval(pollTimer); pollTimer = null;
  if (drainTimer) clearInterval(drainTimer); drainTimer = null;
}
