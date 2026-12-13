// 1.1.24: WhatsApp connect, through WhatsApp's own Agents feature (FLS, Dec 13 2026).
//   - The person creates an agent in WhatsApp (Settings → Agents → Create), WhatsApp gives them an
//     API token, and they paste it on their account page. Same model as the secure vault: their own
//     token, no admin setup. The admin only has an on/off switch for everybody.
//   - The token is sealed in secrets (AES-256-GCM, like the AI keys), never shown back, never logged,
//     never given to the model. redact() knows it too (rememberSecret on save and on read).
//   - One long-poll loop per connected person (Meta allows ONE poller per token; a second gets 409).
//     Incoming messages go through the SAME router/brain/history as a text, with channel 'whatsapp',
//     and the answer goes back through WhatsApp. Media they send (voice note / picture / file) is
//     downloaded into the same incoming-media pipeline, so a voice note is heard the same way.
//   - API (api.whatsapp.com/agent/v1, Bearer token): GET /updates?offset=&timeout=25 (204 = nothing
//     new), POST /messages (text or media, to the agent's creator only, proactive sends allowed),
//     POST /statuses (read ticks / typing), GET /media/{id}. Limits: ~12 sends/min, 12 statuses/min,
//     15 polls/min, text 4,096 characters. Only the creator can talk to their agent; the chat is not
//     end-to-end encrypted; Agents is still rolling out country by country.
//   - 1.1.30 LIVE FIX: FLS's first real token did not respond. Root cause found by audit against
//     Meta's developer-manual shapes (whagent docs / whatsappapi client, checked 2026-12-13): a real
//     update is { messages:[{from:'user:<id>', id, type:'text', text:{body}}], statuses:[...],
//     next_offset } — the old parser looked for text as a plain string, so every real message was
//     silently dropped and the offset advanced past it. Sends were also wrong-shaped
//     ({type:'text', text:'...'} instead of {to:'user:<id>', type:'text', text:{body}}), media must
//     be UPLOADED first (POST /media, multipart) then referenced by id, and a status is
//     {message_id, status:'read', typing_indicator:{type:'text'}}. All fixed below; a one-time
//     offset replay on upgrade re-reads retained messages (30 days, de-duped by message id) so the
//     message that was dropped is answered.
//   - 1.1.31 LIVE EVIDENCE (FLS, 2026-12-13, on 1.1.30): Test connection reached Meta and
//     Meta answered 400 code 131009 — "violated JSON schema constraint 'required' for the
//     JSON field 'messaging_product'". So auth/base URL are right and every POST /messages
//     (and, defensively, POST /statuses) body must carry messaging_product:"whatsapp"
//     (Cloud API style) alongside type. All send paths fixed below; the fake-API tests
//     now REJECT sends without it, 131009-style, so this cannot regress silently.
//   - 1.1.32 LIVE EVIDENCE #2 (FLS, 2026-12-13, on 1.1.31): messaging_product accepted,
//     next refusal was the same 131009 for required field 'to' — the confirmation send
//     happens BEFORE any inbound message, so no 'user:<id>' was known yet and 'to' was
//     omitted. The Agent Platform manual/SDK (whatsapp-agent, checked 2026-12-13) says
//     'to' accepts the inbound 'from' value OR a bare phone number for the creator, so
//     sends now ALWAYS carry 'to': learned 'user:<id>' when known, else the person's
//     phone digits; a schema/'to' refusal retries once with the alternate form. A failed
//     test send also no longer leaves the card saying "Connected ✓" — status is 'error'
//     with the full plain reason until a send succeeds.
//   - 1.1.33 LIVE EVIDENCE #3 (FLS screenshot, 2026-12-13, on 1.1.32): Meta answered
//     400 code 131009 'Invalid participant format; expected "<type>:<int id>", where
//     type = agent|user'. So bare phone digits (and user:<phone>) are NOT accepted —
//     the SDK claim behind 1.1.32 is proven false live. 'to' is only ever the opaque
//     "user:<id>" learned from an inbound message's 'from' (it can change when the
//     person changes number / re-registers). Before the first inbound there is nowhere
//     to send a confirmation: the token is validated by polling /updates instead, the
//     card shows an honest 'waiting' state ("Token works ✓ — now say hi…"), and the
//     first inbound teaches the recipient, gets answered, and flips state to connected.
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, now, setting, setSetting, secret, setSecret, hasSecret, rememberSecret, audit, log, redact } from './db.js';
import { cfg } from './config.js';
import { userById, userByPhone, whenRemoved } from './users.js';
import { enqueueText, setWhatsappDrain } from './outbox.js';
import { handleIncoming } from './router.js';

const SEC = (id) => 'whatsapp_token_' + Number(id);
export const TEXT_MAX = 4096;
export const SENDS_PER_MINUTE = 12;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export const enabled = () => setting('whatsapp_connect_enabled') !== '0';
export function setEnabled(on, actor = 'admin') {
  setSetting('whatsapp_connect_enabled', on ? '1' : '0');
  audit(actor, 'whatsapp.' + (on ? 'on' : 'off'), on ? 'people can connect WhatsApp' : 'WhatsApp connect off; poll loops stopped (tokens kept)');
  if (on) startAll(); else stopAll();
}

const RECIPIENT_RE = /^user:\d+$/;
const validRecipient = (v) => (v && RECIPIENT_RE.test(String(v))) ? String(v) : null;
/** Honest state from what is actually known: a token alone is 'waiting' until an
 *  inbound message teaches us the creator's user:<id> (1.1.33 live evidence). */
function stateOf(u) {
  const stored = (u && u.whatsapp_status) || 'waiting';
  if (stored === 'conflict' || stored === 'error' || stored === 'disconnected') return stored;
  return validRecipient(u && u.whatsapp_recipient) ? 'connected' : 'waiting';
}
/** What a page may see: status only, never the token (and never the recipient id). */
export function status(userId) {
  const u = userById(userId);
  const connected = !!(u && hasSecret(SEC(userId)));
  return { enabled: enabled(), connected,
    state: !enabled() ? 'off' : !connected ? 'disconnected' : stateOf(u),
    waiting: connected && stateOf(u) === 'waiting',
    error: (u && u.whatsapp_error) || '', connected_at: (u && u.whatsapp_connected_at) || null,
    last_poll_at: (u && u.whatsapp_last_poll_at) || null,
    last_message_at: (u && u.whatsapp_last_message_at) || null,
    last_sent_at: (u && u.whatsapp_last_sent_at) || null };
}
/** Can we actually SEND on WhatsApp right now? Only with a learned recipient —
 *  a waiting token cannot receive a PIN/bulk/reply yet, so callers fall back. */
export function isConnected(userId) {
  const s = status(userId);
  return s.enabled && s.connected && (s.state === 'connected' || s.state === 'conflict')
    && !!validRecipient((userById(userId) || {}).whatsapp_recipient);
}
/** Admin view: who has WhatsApp connected (status only, never a token). */
export function adminList() {
  return all("SELECT id, phone, name, whatsapp_status, whatsapp_recipient, whatsapp_error, whatsapp_connected_at, whatsapp_last_poll_at, whatsapp_last_message_at, whatsapp_last_sent_at FROM users WHERE whatsapp_status IS NOT NULL AND whatsapp_status<>'disconnected' ORDER BY whatsapp_connected_at DESC")
    .map(u => ({ id: u.id, label: u.name || u.phone, phone: u.phone.startsWith('conv:') ? '' : u.phone,
      state: stateOf(u), error: u.whatsapp_error || '', connected_at: u.whatsapp_connected_at,
      last_poll_at: u.whatsapp_last_poll_at, last_message_at: u.whatsapp_last_message_at, last_sent_at: u.whatsapp_last_sent_at }));
}

export async function connect(userId, rawToken) {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  const tok = String(rawToken || '').replace(/\s+/g, '');   // pasted tokens pick up spaces/newlines
  if (tok.length < 10 || tok.length > 500)
    throw Object.assign(new Error('That does not look like a WhatsApp agent token. In WhatsApp: Settings → Agents → your agent → View API key, then paste the whole token here.'), { status: 400 });
  const u = userById(userId); if (!u) throw Object.assign(new Error('That person is not on the list any more'), { status: 404 });
  setSecret(SEC(userId), tok); rememberSecret(tok);
  stopLoop(Number(userId));   // a replaced token must not leave the old poller racing the test poll
  // offset 0 = read everything WhatsApp retained (30 days), so a hi sent before connecting is answered.
  // 1.1.33: state starts 'waiting' — no recipient is known until an inbound message teaches it.
  run("UPDATE users SET whatsapp_status='waiting', whatsapp_offset='0', whatsapp_recipient=NULL, whatsapp_last_message_at=NULL, whatsapp_connected_at=?, whatsapp_error=NULL WHERE id=?", now(), Number(userId));
  audit('user#' + userId, 'whatsapp.connected', 'WhatsApp agent token saved (sealed); waiting for the first message in the agent chat');
  // 1.1.30 (FLS): test it right away so a token that does not work says so here instead
  // of silently never answering. 1.1.33: the test POLLS first (validates the token and
  // processes retained messages, learning the recipient); the confirmation message is
  // sent only when a recipient is actually known — never a doomed guess.
  const test = await testConnection(Number(userId));
  startLoop(Number(userId));
  drainWhatsapp().catch(() => {});
  return { ...status(userId), test };
}
/** Start polling again with the token already saved (e.g. after a 409 conflict is cleared). */
export async function resume(userId) {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  if (!hasSecret(SEC(userId))) throw Object.assign(new Error('WhatsApp is not connected yet — paste your agent token first.'), { status: 409 });
  // re-read retained messages from the start (de-duped by message id) — recovers anything missed.
  // The learned recipient (if any) is kept; state is derived honestly from it.
  const known = validRecipient((userById(userId) || {}).whatsapp_recipient);
  run("UPDATE users SET whatsapp_status=?, whatsapp_offset='0', whatsapp_error=NULL WHERE id=?",
    known ? 'connected' : 'waiting', Number(userId));
  audit('user#' + userId, 'whatsapp.resumed', 'polling restarted with the saved token; re-reading retained messages');
  const test = await testConnection(Number(userId));
  startLoop(Number(userId));
  return { ...status(userId), test };
}
export function disconnect(userId, actor = null) {
  stopLoop(Number(userId));
  setSecret(SEC(userId), '');
  run("UPDATE users SET whatsapp_status='disconnected', whatsapp_offset=NULL, whatsapp_recipient=NULL, whatsapp_error=NULL WHERE id=?", Number(userId));
  audit(actor || ('user#' + userId), 'whatsapp.disconnected', 'WhatsApp agent token removed from this server');
  return status(userId);
}
whenRemoved((uid) => { stopLoop(Number(uid)); setSecret(SEC(uid), ''); });
const WAITING_WORDS = 'Token works \u2713 \u2014 now say hi in your WhatsApp agent chat and the assistant will answer there.';
const plainReason = (e) => e.status === 401 || e.status === 403
  ? 'WhatsApp refused the token (' + e.status + '). Create a new agent token in WhatsApp and paste it here again.'
  : e.conflict ? 'Another program is already reading this WhatsApp agent (409). Turn that off, then press Test connection.'
  : 'WhatsApp could not be reached: ' + redact(e.message);   // full plain reason on the card, never truncated
/** 1.1.30: prove the token NOW. 1.1.33: proof is a POLL, not a guessed send — Meta only
 *  accepts 'to' as the opaque user:<id> from an inbound message (live 131009 participant
 *  format), so before the first inbound a confirmation cannot be addressed at all.
 *  Polling validates the token AND processes retained messages normally (learning the
 *  recipient); only then is the Connected ✓ confirmation sent. No inbound yet = honest
 *  'waiting', not an error and not a fake Connected. */
export async function testConnection(userId) {
  if (!enabled()) return { ok: false, error: 'WhatsApp connect is turned off by the admin.' };
  if (!hasSecret(SEC(userId))) return { ok: false, error: 'WhatsApp is not connected yet — paste your agent token first.' };
  const k = Number(userId);
  try {
    await pollNow(k);   // coordinated with the poll loop — never a second poller (409)
    if (managerOn) startLoop(k);   // a test after an error/conflict restarts polling too
  } catch (e) {
    const reason = plainReason(e);
    if (!e.conflict) run("UPDATE users SET whatsapp_status='error', whatsapp_error=? WHERE id=? AND whatsapp_status<>'conflict'", reason, k);
    audit('system', 'whatsapp.test_failed', `#${k}: ${redact(e.message).slice(0, 200)}`);
    return { ok: false, error: reason };
  }
  if (!validRecipient((userById(k) || {}).whatsapp_recipient)) {
    run("UPDATE users SET whatsapp_status='waiting', whatsapp_error=NULL WHERE id=? AND whatsapp_status<>'conflict'", k);
    audit('system', 'whatsapp.test_waiting', `#${k}: token works; no WhatsApp message received yet — waiting for the first hi in the agent chat`);
    return { ok: true, waiting: true, message: WAITING_WORDS };
  }
  try {
    await sendText(k, 'Connected \u2713 This is your Message-Assistant. Say hi here and I will answer on WhatsApp.');
    run("UPDATE users SET whatsapp_status='connected', whatsapp_error=NULL WHERE id=? AND whatsapp_status<>'conflict'", k);
    audit('system', 'whatsapp.test_ok', `#${k}: confirmation message accepted by WhatsApp`);
    return { ok: true, message: 'Connected \u2713 A confirmation message was sent to your WhatsApp agent chat.' };
  } catch (e) {
    if (e.noRecipient) {   // recipient was cleared under us (id changed) — waiting, not error
      audit('system', 'whatsapp.test_waiting', `#${k}: token works; recipient not known yet — waiting for the first hi`);
      return { ok: true, waiting: true, message: WAITING_WORDS };
    }
    const reason = plainReason(e);
    // a failed test send must never leave the card claiming Connected
    // (409 conflict stays conflict — already honest, with its own plain words)
    run("UPDATE users SET whatsapp_status='error', whatsapp_error=? WHERE id=? AND whatsapp_status<>'conflict'", reason, k);
    audit('system', 'whatsapp.test_failed', `#${k}: ${redact(e.message).slice(0, 200)}`);
    return { ok: false, error: reason };
  }
}

// ---------- the Meta agent API ----------
function tokenOf(userId) { const t = secret(SEC(userId)); if (t) rememberSecret(t); return t; }
async function api(userId, method, p, body = null, timeoutMs = 30000) {
  const tok = tokenOf(userId);
  if (!tok) { const e = new Error('WhatsApp is not connected'); e.noToken = true; throw e; }
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const r = await fetch(cfg.whatsappBase + p, { method,
    headers: { Authorization: 'Bearer ' + tok, ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined, signal: AbortSignal.timeout(timeoutMs) });
  if (r.status === 204) return { status: 204, json: null };
  const t = await r.text().catch(() => '');
  let j = null; try { j = JSON.parse(t); } catch {}
  if (!r.ok) {
    const detail = j && (j.error?.error_data?.details || j.error?.message || j.message);
    const code = j && (j.error?.code ?? j.code);
    const e = new Error(`WhatsApp said ${r.status}${code !== undefined ? ' (code ' + code + ')' : ''}${detail ? ': ' + String(detail).slice(0, 200) : ''}`);
    e.status = r.status; e.code = code; e.conflict = r.status === 409 || Number(code) === 1752041;
    throw e;
  }
  return { status: r.status, json: j };
}
function recipientOf(userId) {
  return validRecipient((userById(userId) || {}).whatsapp_recipient);
}
const maskRecipient = (r) => 'user:\u2026' + String(r).slice(-4);
/** 1.1.33 LIVE: 'to' must be "<type>:<int id>" (agent|user) — bare phone digits and
 *  user:<phone> are refused (131009 participant format). The only address we may ever
 *  use is the opaque user:<id> Meta itself gave us on an inbound message. No guessing,
 *  no alternate-form retry: unknown recipient = no send attempted at all. */
async function sendMessage(userId, payload, timeoutMs = 30000) {
  const to = recipientOf(userId);
  if (!to) {
    const e = new Error('WhatsApp cannot send yet — say hi in your WhatsApp agent chat first, so WhatsApp tells us where to reply.');
    e.noRecipient = true;
    throw e;
  }
  try {
    return await api(userId, 'POST', '/messages',
      { messaging_product: 'whatsapp', to, ...payload }, timeoutMs);
  } catch (e) {
    // the learned id went stale (number changed / re-registered): forget it and go back
    // to waiting, so the next inbound message re-teaches the current id
    if (/invalid participant|participant format|not the creator|only (the )?creator|recipient (is )?not/i.test(String(e.message || ''))) {
      run("UPDATE users SET whatsapp_recipient=NULL, whatsapp_status='waiting', whatsapp_error=NULL WHERE id=? AND whatsapp_status<>'conflict'", Number(userId));
      audit('system', 'whatsapp.recipient_cleared', `#${userId}: WhatsApp refused the learned recipient ${maskRecipient(to)} (${redact(e.message).slice(0, 140)}); waiting for the next message in the agent chat to learn the new one`);
      const err = new Error('WhatsApp could not deliver to the old agent-chat address (it may have changed). Say hi in your WhatsApp agent chat and the assistant will answer there.');
      err.noRecipient = true; err.cause = e;
      throw err;
    }
    throw e;
  }
}
/** Learn the creator's user:<id> from anything Meta sent us. Only a real user:<int>
 *  is ever stored; the full id never appears in Activity/UI/logs (last 4 only). */
function rememberRecipient(userId, from) {
  const r = validRecipient(from);
  if (!r) return false;
  const u = userById(userId);
  if (u && u.whatsapp_recipient === r) return false;
  run("UPDATE users SET whatsapp_recipient=?, whatsapp_status=CASE WHEN whatsapp_status IN ('waiting','connected') THEN 'connected' ELSE whatsapp_status END WHERE id=?",
    r, Number(userId));
  audit('system', 'whatsapp.recipient_learned', `#${userId}: learned the agent-chat recipient ${maskRecipient(r)} from an incoming WhatsApp message`);
  return true;
}
/** Defensive learning: participant identifiers can ride on contacts/statuses/top-level
 *  fields, not only messages[].from. Accept only documented-looking user:<int> values. */
function learnRecipientFromPayload(userId, json, list) {
  if (!json || typeof json !== 'object') return;
  const pick = (o) => {
    if (!o || typeof o !== 'object') return null;
    for (const k of ['from', 'participant', 'user_id', 'userId', 'wa_id', 'recipient_id', 'sender', 'creator', 'user']) {
      const v = o[k];
      if (validRecipient(v)) return String(v);
      if (v && typeof v === 'object' && validRecipient(v.id)) return String(v.id);
    }
    return null;
  };
  for (const src of [json, ...(Array.isArray(json.contacts) ? json.contacts : []),
                     ...(Array.isArray(json.statuses) ? json.statuses : []),
                     ...(Array.isArray(list) ? list : [])]) {
    const r = pick(src);
    if (r) rememberRecipient(userId, r);
  }
}

// Pacing: at most 12 sends (and 12 statuses) a minute per agent. A burst of 12 may go at once;
// after that each send waits for the oldest in the window to age out.
const sendTimes = new Map(), statusTimes = new Map(), sendChains = new Map();
export function paceWaitMs(times, t, perMinute = SENDS_PER_MINUTE) {
  const recent = times.filter(x => t - x < 60000);
  return recent.length < perMinute ? 0 : Math.max(0, 60000 - (t - recent[recent.length - perMinute]) + 50);
}
async function pace(map, userId) {
  const k = Number(userId);
  for (;;) {
    const times = (map.get(k) || []).filter(x => Date.now() - x < 60000);
    map.set(k, times);
    const wait = paceWaitMs(times, Date.now(), cfg.testMode ? 600 : SENDS_PER_MINUTE);   // test rig: don't wait a real minute (math unit-tested)
    if (!wait) { times.push(Date.now()); return; }
    await sleep(Math.min(wait, 60000));
  }
}
/** Split under Meta's 4,096-character cap, at a space/newline when one is near. */
export function chunkText(text, max = TEXT_MAX) {
  const s = String(text || '');
  if (s.length <= max) return s ? [s] : [];
  const out = []; let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}
/** Send text to the person's agent chat (chunked + paced, one send at a time per person). */
export function sendText(userId, text) {
  const k = Number(userId);
  const job = async () => {
    for (const part of chunkText(text)) {
      await pace(sendTimes, k);
      await sendMessage(k, { type: 'text', text: { body: part } });   // messaging_product + 'to' always (live 131009 x2)
      run('UPDATE users SET whatsapp_last_sent_at=? WHERE id=?', now(), k);
    }
  };
  const p = (sendChains.get(k) || Promise.resolve()).then(job, job);
  sendChains.set(k, p.catch(() => {}));
  return p;
}
const MIME_OF_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf' };
/** Send a file itself (picture / voice note / document). Throws when Meta refuses — the caller then
 *  tells the person in plain words. NEVER a link instead (standing rule). Shape untested live. */
export async function sendMedia(userId, file, name = '', caption = '') {
  if (!recipientOf(userId)) {   // never upload a file we cannot address (1.1.33)
    const e = new Error('WhatsApp cannot send yet — say hi in your WhatsApp agent chat first, so WhatsApp tells us where to reply.');
    e.noRecipient = true;
    throw e;
  }
  const buf = fs.readFileSync(file);
  const ext = path.extname(name || file).toLowerCase();
  const mime = MIME_OF_EXT[ext] || 'application/octet-stream';
  const type = mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'document';
  const cap = type === 'image' ? 5 * 1024 * 1024 : 16 * 1024 * 1024;   // Meta's caps
  if (buf.length > cap) throw new Error('the file is too large for WhatsApp');
  const fname = name || path.basename(file);
  // 1.1.30: media never travels inside a message — upload the bytes, get an id, reference it
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([buf], { type: mime }), fname);
  await pace(sendTimes, Number(userId));
  const up = await api(userId, 'POST', '/media', form, 120000);
  const mediaId = up.json && (up.json.id || up.json.media_id || up.json.media?.id);
  if (!mediaId) throw new Error('WhatsApp did not give an id for the uploaded file');
  const obj = { id: String(mediaId),
    ...(caption && caption.trim() && type !== 'audio' ? { caption: String(caption).slice(0, 1024) } : {}),
    ...(type === 'document' ? { filename: fname } : {}) };
  await sendMessage(userId, { type, [type]: obj }, 120000);   // messaging_product + 'to' always, media too
  run('UPDATE users SET whatsapp_last_sent_at=? WHERE id=?', now(), Number(userId));
}
async function markRead(userId, messageId) {
  if (!messageId) return;
  try { await pace(statusTimes, Number(userId));
    await api(userId, 'POST', '/statuses', { messaging_product: 'whatsapp', status: 'read', message_id: messageId }, 15000);   // 1.1.31: Cloud-API style, defensively aligned
  } catch (e) { audit('system', 'whatsapp.status_failed', `#${userId}: ${redact(e.message).slice(0, 160)}`); }
}

// ---------- incoming: one long-poll loop per connected person ----------
const loops = new Map();   // userId -> { stop, wake, waiters, quick, seq, done }
let managerOn = false;
export function startAll() {
  managerOn = true;
  if (!enabled()) return;
  // 1.1.33: a token with no learned recipient is 'waiting', not connected — fix rows
  // written by older versions so the card and counts tell the truth after the update.
  run("UPDATE users SET whatsapp_status='waiting' WHERE whatsapp_status='connected' AND (whatsapp_recipient IS NULL OR whatsapp_recipient NOT LIKE 'user:%')");
  // 1.1.30 one-time: messages received before the shape fix were dropped while the offset moved
  // past them. Re-read retained messages once (de-duped by id) so they get answered.
  if (setting('whatsapp_replay_1130') !== '1') {
    setSetting('whatsapp_replay_1130', '1');
    const n = run("UPDATE users SET whatsapp_offset='0' WHERE whatsapp_status IN ('connected','waiting')").changes;
    if (n) audit('system', 'whatsapp.replay', `re-reading retained WhatsApp messages for ${n} person(s) after the 1.1.30 shape fix`);
  }
  for (const u of all("SELECT id FROM users WHERE whatsapp_status IN ('connected','waiting')")) startLoop(u.id);
  drainWhatsapp().catch(() => {});
}
export function stopAll() { managerOn = false; for (const id of [...loops.keys()]) stopLoop(id); }
export function startLoop(userId) {
  const k = Number(userId);
  if (!enabled() || !hasSecret(SEC(k))) return;
  if (loops.has(k)) {
    // an old loop is still winding down (switch off→on, resume): never run two pollers on one
    // token (WhatsApp answers 409 and the new loop would die) — retry once it has exited
    if (loops.get(k).stop) setTimeout(() => startLoop(k), cfg.testMode ? 50 : 1000).unref?.();
    return;
  }
  const loop = { stop: false, wake: null, waiters: [], quick: false, seq: 0, done: null };
  loops.set(k, loop);
  loop.done = pollLoop(k, loop)
    .catch(e => { log('whatsapp', 'loop', k, 'ended:', redact(e.message));
      audit('system', 'whatsapp.loop_failed', `#${k}: ${redact(e.message).slice(0, 200)}`); })
    .finally(() => {
      if (loops.get(k) === loop) loops.delete(k);
      for (const w of loop.waiters.splice(0)) w.reject(Object.assign(new Error('WhatsApp polling stopped'), { stopped: true }));
      // supervisor: a loop that ended by itself starts again (never after a deliberate stop,
      // a 409 conflict, or a refused token — those set a non-polling status first)
      const u = userById(k);
      if (!loop.stop && managerOn && enabled() && hasSecret(SEC(k)) && u && ['connected', 'waiting'].includes(u.whatsapp_status))
        setTimeout(() => startLoop(k), cfg.testMode ? 50 : 5000).unref?.();
    });
}
export function stopLoop(userId) {
  const l = loops.get(Number(userId));
  if (l) { l.stop = true; if (l.wake) l.wake(); }
}   // entry removed when the loop actually exits
export const _loops = () => [...loops.keys()];
/** Interruptible sleep so a Test-connection press can poll right away. */
function loopSleep(loop, ms) {
  if (ms <= 0 || loop.stop) return Promise.resolve();
  return new Promise(resolve => {
    const t = setTimeout(() => { loop.wake = null; resolve(); }, ms);
    t.unref?.();
    loop.wake = () => { clearTimeout(t); loop.wake = null; resolve(); };
  });
}
/** Poll /updates NOW (Test connection / token save), coordinated with the loop so we
 *  never become a second poller on the token (Meta 409s that). Resolves after a poll
 *  that started after this call, with retained messages processed normally. */
async function pollNow(userId) {
  const k = Number(userId);
  let loop = loops.get(k);
  if (loop && loop.stop) { await loop.done?.catch(() => {}); loop = loops.get(k); }
  if (loop && !loop.stop)
    return new Promise((resolve, reject) => {
      loop.waiters.push({ afterSeq: loop.seq, resolve, reject });
      loop.quick = true;
      if (loop.wake) loop.wake();
    });
  return pollOnce(k, 0);
}

const kindOfMime = (mime) => mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image'
  : mime.startsWith('video/') ? 'video' : mime === 'application/pdf' ? 'pdf' : 'file';
/** One inbound message → { id, from, text, mediaId, mime, name, caption } or null.
 *  Real Meta shape (developer manual v1): { from:'user:<id>', id:'wamid.…', timestamp, type:'text',
 *  text:{body} } or type image/audio/video/document/sticker with that object {id, mime_type, caption,
 *  filename, voice}. Legacy stub shapes still parse, so old tests/fixtures keep working. */
export function parseUpdate(u) {
  if (!u || typeof u !== 'object') return null;
  const m = (u.message && typeof u.message === 'object') ? u.message : u;
  const type = String(m.type || u.type || '').toLowerCase();
  if (type === 'reaction') return null;
  const mediaObj = ['image', 'audio', 'video', 'document', 'sticker']
    .map(k => (m[k] && typeof m[k] === 'object') ? { ...m[k], _kind: k } : null).find(Boolean)
    || ((m.media && typeof m.media === 'object') ? m.media : null)
    || ((u.media && typeof u.media === 'object') ? u.media : null);
  const text = typeof m.text === 'string' ? m.text
    : (m.text && typeof m.text.body === 'string') ? m.text.body
    : typeof u.text === 'string' ? u.text
    : (u.text && typeof u.text.body === 'string') ? u.text.body
    : typeof m.body === 'string' ? m.body
    : typeof u.body === 'string' ? u.body
    : typeof u.message === 'string' ? u.message : '';
  const caption = String((mediaObj && mediaObj.caption) || '');
  const mediaId = (mediaObj && mediaObj.id) || u.media_id || m.media_id || u.mediaId || m.mediaId || u.attachment?.id || null;
  if (!text && !caption && !mediaId) return null;            // a receipt / status / typing note
  return { id: String(m.id || u.id || m.message_id || u.message_id || ''),
    from: String(m.from || u.from || ''), type,
    text: String(text || caption || ''),
    mediaId: mediaId ? String(mediaId) : null,
    mime: String((mediaObj && (mediaObj.mime_type || mediaObj.mime)) || u.mime_type || m.mime_type || ''),
    name: String((mediaObj && (mediaObj.filename || mediaObj.name)) || u.filename || m.filename || ''),
    timestamp: m.timestamp || u.timestamp || null };
}
async function downloadMedia(userId, upd) {
  const { json } = await api(userId, 'GET', '/media/' + encodeURIComponent(upd.mediaId));
  const j = json || {};
  const url = j.url || j.download_url || j.media?.url || j.media?.download_url || '';
  const mime = String(j.mime_type || j.mime || j.media?.mime_type || upd.mime || 'application/octet-stream');
  const name = String(j.filename || j.name || upd.name || 'attachment');
  if (j.data) return { kind: kindOfMime(mime), name, mime, data: String(j.data) };
  if (!url) throw new Error('WhatsApp gave no download address for the file');
  // the token goes only to Meta's own hosts (api.whatsapp.com / *.fbsbx.com media), nowhere else
  const metaHost = (() => { try { const h = new URL(url).hostname;
    return h === new URL(cfg.whatsappBase).hostname || h.endsWith('.fbsbx.com') || h.endsWith('.whatsapp.com') || h.endsWith('.whatsapp.net'); } catch { return false; } })();
  const r = await fetch(url, { headers: metaHost ? { Authorization: 'Bearer ' + tokenOf(userId) } : {}, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error('the file could not be downloaded from WhatsApp (' + r.status + ')');
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length || buf.length > 26 * 1024 * 1024) throw new Error('the file from WhatsApp was empty or too large');
  return { kind: kindOfMime(mime), name, mime, data: buf.toString('base64') };
}
async function handleUpdate(userId, upd) {
  let media = [], mediaFailed = null;
  if (upd.mediaId) {
    try { media = [await downloadMedia(userId, upd)]; }
    catch (e) { mediaFailed = kindOfMime(upd.mime || ''); audit('system', 'whatsapp.media_failed', `#${userId}: ${redact(e.message).slice(0, 200)}`); }
  }
  const r = await handleIncoming({ userId, channel: 'whatsapp', text: upd.text, media,
    ...(mediaFailed ? { mediaFailed } : {}),
    extId: upd.id ? 'wa:' + userId + ':' + upd.id : 'wa:' + userId + ':' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) });
  if (upd.id) await markRead(userId, upd.id);   // read tick only after handling (marking removes it from Meta's buffer)
  return r;
}
const lastPollError = new Map();
/** One /updates poll: process the batch through the normal pipeline (learning the
 *  recipient, answering retained messages), advance the offset only after handling.
 *  Throws on refusal; conflict/token-refused also set their honest states. */
async function pollOnce(userId, timeoutSec = cfg.whatsappPollSeconds) {
  const u = userById(userId);
  if (!u) throw Object.assign(new Error('WhatsApp is not connected'), { stopped: true });
  const offset = u.whatsapp_offset ?? '';
  const q = new URLSearchParams({ timeout: String(timeoutSec), limit: '50' });
  if (offset !== '' && offset !== null) q.set('offset', String(offset));
  let code, json;
  try {
    ({ status: code, json } = await api(userId, 'GET', '/updates?' + q.toString(), null, (timeoutSec + 15) * 1000));
  } catch (e) {
    if (e.conflict) {
      run("UPDATE users SET whatsapp_status='conflict', whatsapp_error=? WHERE id=?",
        'Another program is already reading this WhatsApp agent (WhatsApp allows only one). Turn that off, then press Try again here.', userId);
      audit('system', 'whatsapp.conflict', `#${userId}: another poller holds the token (409); polling stopped`);
      e.fatal = true;
    } else if (e.status === 401 || e.status === 403) {
      run("UPDATE users SET whatsapp_status='error', whatsapp_error=? WHERE id=?",
        'WhatsApp refused the token. Create a new agent token in WhatsApp and paste it here again.', userId);
      audit('system', 'whatsapp.token_refused', `#${userId}: WhatsApp said ${e.status}; polling stopped`);
      e.fatal = true;
    } else {
      const msg = redact(e.message).slice(0, 200);
      if (msg !== lastPollError.get(userId)) {
        lastPollError.set(userId, msg);
        run('UPDATE users SET whatsapp_error=? WHERE id=?', 'WhatsApp could not be reached just now (' + msg + '); trying again.', userId);
        audit('system', 'whatsapp.poll_failed', `#${userId}: ${msg}`);
      }
    }
    throw e;
  }
  run('UPDATE users SET whatsapp_last_poll_at=? WHERE id=?', now(), userId);
  if (code !== 204 && json) {
    // real shape: { messages:[...], statuses:[...], contacts:[...], next_offset }
    const list = Array.isArray(json) ? json
      : (json.messages || json.updates || json.events || []);
    if (!Array.isArray(json.messages) && !Array.isArray(json.updates) && !Array.isArray(json))
      audit('system', 'whatsapp.unknown_shape', `#${userId}: updates answer had keys ${Object.keys(json).slice(0, 8).join(',')}`);
    learnRecipientFromPayload(userId, json, list);
    for (const raw of Array.isArray(list) ? list : []) {
      const upd = parseUpdate(raw);
      if (!upd) continue;
      rememberRecipient(userId, upd.from);
      // skip very old retained backlog on a replay; his recent hi is answered, month-old is not
      const ts = Number(upd.timestamp);
      if (ts && ts * (ts < 1e12 ? 1000 : 1) < Date.now() - 7 * 86400000) continue;
      run('UPDATE users SET whatsapp_last_message_at=? WHERE id=?', now(), userId);
      audit('system', 'whatsapp.message_received', `#${userId}: ${upd.type || 'message'}${upd.mediaId ? ' with file' : ''} (${String(upd.text || '').length} chars)`);
      try { await handleUpdate(userId, upd); }
      catch (e) { audit('system', 'whatsapp.handle_failed', `#${userId}: ${redact(e.message).slice(0, 200)}`); }
    }
    // the offset moves only after the batch is handled; a crash replays it and the router's
    // seen-once check drops the duplicates
    const next = json.next_offset ?? json.nextOffset ?? json.offset;
    if (next !== undefined && next !== null && String(next) !== String(offset))
      run('UPDATE users SET whatsapp_offset=? WHERE id=?', String(next), userId);
  }
  lastPollError.delete(userId);
  // a successful poll proves the token; state follows whether a recipient is known
  run("UPDATE users SET whatsapp_status=?, whatsapp_error=NULL WHERE id=? AND whatsapp_status IN ('waiting','connected','error','conflict')",
    recipientOf(userId) ? 'connected' : 'waiting', userId);
  return { ok: true };
}
async function pollLoop(userId, loop) {
  while (!loop.stop && enabled() && hasSecret(SEC(userId))) {
    const t0 = Date.now();
    const seq = ++loop.seq;
    const quick = loop.quick; loop.quick = false;
    let failure = null;
    try { await pollOnce(userId, quick ? 0 : cfg.whatsappPollSeconds); }
    catch (e) { failure = e; }
    for (let i = loop.waiters.length - 1; i >= 0; i--) {
      const w = loop.waiters[i];
      if (w.afterSeq < seq) { loop.waiters.splice(i, 1); failure ? w.reject(failure) : w.resolve({ ok: true }); }
    }
    if (loop.stop) return;
    if (failure) {
      if (failure.fatal || failure.stopped) return;
      await loopSleep(loop, cfg.whatsappBackoffMs);
      continue;
    }
    const gap = cfg.whatsappPollGapMs - (Date.now() - t0);   // stay under ~15 polls/min
    if (gap > 0) await loopSleep(loop, gap);
  }
}

// ---------- outgoing: the whatsapp rows of the outbox ----------
let draining = false;
const holdUntil = new Map(), lastMediaNote = new Map();
export async function drainWhatsapp() {
  if (draining || !enabled()) return;
  draining = true;
  try {
    for (;;) {
      const m = all("SELECT * FROM outbox WHERE status='queued' AND channel='whatsapp' ORDER BY priority, id LIMIT 50")
        .find(r => (holdUntil.get(r.id) || 0) <= Date.now());
      if (!m) return;
      const u = m.user_id ? userById(m.user_id) : (m.to_phone ? userByPhone(m.to_phone) : null);
      if (!u || !hasSecret(SEC(u.id))) {
        run("UPDATE outbox SET status='failed', error=? WHERE id=?", 'WhatsApp is not connected for this person', m.id);
        audit('system', 'whatsapp.failed', `#${m.id} (${m.kind}): WhatsApp is not connected for this person`);
        continue;
      }
      run("UPDATE outbox SET status='sending', tries=tries+1 WHERE id=?", m.id);
      try {
        if (m.media) await sendMedia(u.id, m.media, decodeURIComponent(String(m.media_url || '').split('/').pop() || '') || path.basename(m.media), m.text);
        else await sendText(u.id, m.text);
        run("UPDATE outbox SET status='sent', sent_at=?, error=NULL WHERE id=?", now(), m.id);
        holdUntil.delete(m.id);
      } catch (e) {
        const tries = get('SELECT tries FROM outbox WHERE id=?', m.id).tries;
        const limit = m.media ? 3 : (m.kind === 'code' || m.kind === 'admin' ? 3 : 6);
        if (e.noRecipient) {
          // 1.1.33: no learned user:<id> yet — retrying cannot help, queue nothing doomed.
          holdUntil.delete(m.id);
          run("UPDATE outbox SET status='failed', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          audit('system', 'whatsapp.failed', `#${m.id} (${m.kind}): ${redact(e.message).slice(0, 250)}`);
          if (m.kind === 'code' && u.phone && !u.phone.startsWith('conv:')) {
            // a login PIN must never be lost: same code goes by text instead
            enqueueText({ userId: u.id, channel: 'text', kind: 'code', text: m.text });
            audit('system', 'whatsapp.pin_fallback', `#${u.id}: PIN could not go on WhatsApp yet (waiting for first agent-chat message); sent by text instead`);
          }
          continue;
        }
        if (tries >= limit) {
          holdUntil.delete(m.id);
          run("UPDATE outbox SET status='failed', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          audit('system', 'whatsapp.failed', `#${m.id} (${m.kind}): ${redact(e.message).slice(0, 250)}`);
          if (m.media && m.kind !== 'notice' && recipientOf(u.id)) {
            // the file could not go through: say so in plain words on WhatsApp — never a link
            const last = lastMediaNote.get(u.id) || 0;
            if (Date.now() - last > 600000) {
              lastMediaNote.set(u.id, Date.now());
              enqueueText({ userId: u.id, channel: 'whatsapp', kind: 'notice',
                text: 'I tried to send you that picture / voice note on WhatsApp, but it would not go through. Sorry about that — ask me again and I will try once more, or ask me anything else and I will answer in words.' });
            }
          }
        } else {
          holdUntil.set(m.id, Date.now() + (cfg.testMode ? 30 : [10000, 30000, 120000, 300000, 600000][Math.min(tries, 5) - 1]));
          run("UPDATE outbox SET status='queued', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          return;   // a pause before the next try, like the text outbox
        }
      }
    }
  } finally { draining = false; }
}
setWhatsappDrain(drainWhatsapp);
let drainTimer = null;
export function startWhatsapp() {
  startAll();
  if (!drainTimer) { drainTimer = setInterval(() => drainWhatsapp().catch(() => {}), cfg.testMode ? 100 : 5000); drainTimer.unref?.(); }
}
export function stopWhatsapp() { stopAll(); if (drainTimer) clearInterval(drainTimer); drainTimer = null; }
export const _managerOn = () => managerOn;
