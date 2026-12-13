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

/** What a page may see: status only, never the token. */
export function status(userId) {
  const u = userById(userId);
  const connected = !!(u && hasSecret(SEC(userId)));
  return { enabled: enabled(), connected,
    state: !enabled() ? 'off' : !connected ? 'disconnected' : (u.whatsapp_status || 'connected'),
    error: (u && u.whatsapp_error) || '', connected_at: (u && u.whatsapp_connected_at) || null,
    last_poll_at: (u && u.whatsapp_last_poll_at) || null,
    last_message_at: (u && u.whatsapp_last_message_at) || null,
    last_sent_at: (u && u.whatsapp_last_sent_at) || null };
}
export function isConnected(userId) {
  const s = status(userId);
  return s.enabled && s.connected && (s.state === 'connected' || s.state === 'conflict');
}
/** Admin view: who has WhatsApp connected (status only, never a token). */
export function adminList() {
  return all("SELECT id, phone, name, whatsapp_status, whatsapp_error, whatsapp_connected_at, whatsapp_last_poll_at, whatsapp_last_message_at, whatsapp_last_sent_at FROM users WHERE whatsapp_status IS NOT NULL AND whatsapp_status<>'disconnected' ORDER BY whatsapp_connected_at DESC")
    .map(u => ({ id: u.id, label: u.name || u.phone, phone: u.phone.startsWith('conv:') ? '' : u.phone,
      state: u.whatsapp_status, error: u.whatsapp_error || '', connected_at: u.whatsapp_connected_at,
      last_poll_at: u.whatsapp_last_poll_at, last_message_at: u.whatsapp_last_message_at, last_sent_at: u.whatsapp_last_sent_at }));
}

export async function connect(userId, rawToken) {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  const tok = String(rawToken || '').replace(/\s+/g, '');   // pasted tokens pick up spaces/newlines
  if (tok.length < 10 || tok.length > 500)
    throw Object.assign(new Error('That does not look like a WhatsApp agent token. In WhatsApp: Settings → Agents → your agent → View API key, then paste the whole token here.'), { status: 400 });
  const u = userById(userId); if (!u) throw Object.assign(new Error('That person is not on the list any more'), { status: 404 });
  setSecret(SEC(userId), tok); rememberSecret(tok);
  // offset 0 = read everything WhatsApp retained (30 days), so a hi sent before connecting is answered
  run("UPDATE users SET whatsapp_status='connected', whatsapp_offset='0', whatsapp_recipient=NULL, whatsapp_last_message_at=NULL, whatsapp_connected_at=?, whatsapp_error=NULL WHERE id=?", now(), Number(userId));
  audit('user#' + userId, 'whatsapp.connected', 'WhatsApp agent token saved (sealed)');
  startLoop(Number(userId));
  drainWhatsapp().catch(() => {});
  // 1.1.30 (FLS): test it right away and send a confirmation into the agent chat, so a
  // token that does not work says so here instead of silently never answering.
  const test = await testConnection(Number(userId));
  return { ...status(userId), test };
}
/** Start polling again with the token already saved (e.g. after a 409 conflict is cleared). */
export async function resume(userId) {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  if (!hasSecret(SEC(userId))) throw Object.assign(new Error('WhatsApp is not connected yet — paste your agent token first.'), { status: 409 });
  stopLoop(Number(userId));
  // re-read retained messages from the start (de-duped by message id) — recovers anything missed
  run("UPDATE users SET whatsapp_status='connected', whatsapp_offset='0', whatsapp_error=NULL WHERE id=?", Number(userId));
  audit('user#' + userId, 'whatsapp.resumed', 'polling restarted with the saved token; re-reading retained messages');
  startLoop(Number(userId));
  const test = await testConnection(Number(userId));
  return { ...status(userId), test };
}
export function disconnect(userId, actor = null) {
  stopLoop(Number(userId));
  setSecret(SEC(userId), '');
  run("UPDATE users SET whatsapp_status='disconnected', whatsapp_offset=NULL, whatsapp_error=NULL WHERE id=?", Number(userId));
  audit(actor || ('user#' + userId), 'whatsapp.disconnected', 'WhatsApp agent token removed from this server');
  return status(userId);
}
whenRemoved((uid) => { stopLoop(Number(uid)); setSecret(SEC(uid), ''); });
/** 1.1.30: prove the token + send path NOW: a confirmation message into the agent chat.
 *  Result is plain words for the account page; every outcome lands in Activity. */
export async function testConnection(userId) {
  if (!enabled()) return { ok: false, error: 'WhatsApp connect is turned off by the admin.' };
  if (!hasSecret(SEC(userId))) return { ok: false, error: 'WhatsApp is not connected yet — paste your agent token first.' };
  try {
    await sendText(Number(userId), 'Connected \u2713 This is your Message-Assistant. Say hi here and I will answer on WhatsApp.');
    // success proves Connected — unless the poll loop is in 409 conflict, which is its own honest state
    run("UPDATE users SET whatsapp_status='connected', whatsapp_error=NULL WHERE id=? AND whatsapp_status<>'conflict'", Number(userId));
    audit('system', 'whatsapp.test_ok', `#${userId}: confirmation message accepted by WhatsApp`);
    return { ok: true, message: 'Connected \u2713 A confirmation message was sent to your WhatsApp agent chat.' };
  } catch (e) {
    const reason = e.status === 401 || e.status === 403
      ? 'WhatsApp refused the token (' + e.status + '). Create a new agent token in WhatsApp and paste it here again.'
      : e.conflict ? 'Another program is already reading this WhatsApp agent (409). Turn that off, then press Test connection.'
      : 'WhatsApp could not be reached: ' + redact(e.message);   // 1.1.31: full plain reason on the card, never truncated
    // 1.1.32: a failed test send must never leave the card claiming Connected
    // (409 conflict stays conflict — already honest, with its own plain words)
    run("UPDATE users SET whatsapp_status='error', whatsapp_error=? WHERE id=? AND whatsapp_status<>'conflict'", reason, Number(userId));
    audit('system', 'whatsapp.test_failed', `#${userId}: ${redact(e.message).slice(0, 200)}`);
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
  const u = userById(userId);
  return (u && u.whatsapp_recipient) || null;   // 'user:<id>' learned from an inbound 'from'
}
/** 1.1.32: 'to' is REQUIRED on every send (live 131009). Manual/SDK: 'to' accepts the
 *  inbound 'from' value OR a bare phone number for the creator — so before any inbound
 *  message, address the confirmation to the person's own phone digits. */
function recipientCandidates(userId) {
  const u = userById(userId);
  const learned = (u && u.whatsapp_recipient) || null;
  const digits = u && u.phone && !u.phone.startsWith('conv:') ? u.phone.replace(/\D/g, '') : '';
  const list = [learned, digits || null].filter(Boolean);
  return [...new Set(list)];
}
const isToRefusal = (e) => Number(e.code) === 131009 || /'to'|\"to\"|field 'to'|recipient/i.test(String(e.message || ''));
/** POST /messages with 'to' always present; one alternate-form retry on a schema/'to'
 *  refusal (never a second send after success). */
async function sendMessage(userId, payload, timeoutMs = 30000) {
  const candidates = recipientCandidates(userId);
  if (!candidates.length)
    throw new Error('WhatsApp needs a recipient (\'to\') and none is known yet — say hi in your WhatsApp agent chat first, then press Test connection.');
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await api(userId, 'POST', '/messages',
        { messaging_product: 'whatsapp', to: candidates[i], ...payload }, timeoutMs);
    } catch (e) {
      lastErr = e;
      if (i + 1 >= candidates.length || !isToRefusal(e)) throw e;
      audit('system', 'whatsapp.to_retry', `#${userId}: 'to' form refused (${redact(e.message).slice(0, 140)}); retrying with the alternate form`);
    }
  }
  throw lastErr;
}
function rememberRecipient(userId, from) {
  if (from && /^user:\d+$/.test(String(from)))
    run('UPDATE users SET whatsapp_recipient=? WHERE id=?', String(from), Number(userId));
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
const loops = new Map();   // userId -> { stop: bool }
let managerOn = false;
export function startAll() {
  managerOn = true;
  if (!enabled()) return;
  // 1.1.30 one-time: messages received before the shape fix were dropped while the offset moved
  // past them. Re-read retained messages once (de-duped by id) so they get answered.
  if (setting('whatsapp_replay_1130') !== '1') {
    setSetting('whatsapp_replay_1130', '1');
    const n = run("UPDATE users SET whatsapp_offset='0' WHERE whatsapp_status='connected'").changes;
    if (n) audit('system', 'whatsapp.replay', `re-reading retained WhatsApp messages for ${n} person(s) after the 1.1.30 shape fix`);
  }
  for (const u of all("SELECT id FROM users WHERE whatsapp_status='connected'")) startLoop(u.id);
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
  const loop = { stop: false };
  loops.set(k, loop);
  pollLoop(k, loop)
    .catch(e => { log('whatsapp', 'loop', k, 'ended:', redact(e.message));
      audit('system', 'whatsapp.loop_failed', `#${k}: ${redact(e.message).slice(0, 200)}`); })
    .finally(() => {
      if (loops.get(k) === loop) loops.delete(k);
      // supervisor: a connected loop that ended by itself starts again (never after a deliberate stop,
      // a 409 conflict, or a refused token — those set a non-connected status first)
      const u = userById(k);
      if (!loop.stop && managerOn && enabled() && hasSecret(SEC(k)) && u && u.whatsapp_status === 'connected')
        setTimeout(() => startLoop(k), cfg.testMode ? 50 : 5000).unref?.();
    });
}
export function stopLoop(userId) { const l = loops.get(Number(userId)); if (l) l.stop = true; }   // entry removed when the loop actually exits
export const _loops = () => [...loops.keys()];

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
async function pollLoop(userId, loop) {
  let lastError = '';
  while (!loop.stop && enabled() && hasSecret(SEC(userId))) {
    const t0 = Date.now();
    try {
      const u = userById(userId); if (!u) return;
      const offset = u.whatsapp_offset ?? '';
      const q = new URLSearchParams({ timeout: String(cfg.whatsappPollSeconds), limit: '50' });
      if (offset !== '' && offset !== null) q.set('offset', String(offset));
      const { status: code, json } = await api(userId, 'GET', '/updates?' + q.toString(), null, (cfg.whatsappPollSeconds + 15) * 1000);
      if (loop.stop) return;
      run('UPDATE users SET whatsapp_last_poll_at=? WHERE id=?', now(), userId);
      if (code !== 204 && json) {
        // real shape: { messages:[...], statuses:[...], contacts:[...], next_offset }
        const list = Array.isArray(json) ? json
          : (json.messages || json.updates || json.events || []);
        if (!Array.isArray(json.messages) && !Array.isArray(json.updates) && !Array.isArray(json))
          audit('system', 'whatsapp.unknown_shape', `#${userId}: updates answer had keys ${Object.keys(json).slice(0, 8).join(',')}`);
        for (const c of (Array.isArray(json.contacts) ? json.contacts : []))
          rememberRecipient(userId, c.wa_id || c.id || c.from);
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
      if (lastError) { lastError = ''; run('UPDATE users SET whatsapp_error=NULL WHERE id=?', userId); }
    } catch (e) {
      if (loop.stop) return;
      if (e.conflict) {
        run("UPDATE users SET whatsapp_status='conflict', whatsapp_error=? WHERE id=?",
          'Another program is already reading this WhatsApp agent (WhatsApp allows only one). Turn that off, then press Try again here.', userId);
        audit('system', 'whatsapp.conflict', `#${userId}: another poller holds the token (409); polling stopped`);
        return;
      }
      if (e.status === 401 || e.status === 403) {
        run("UPDATE users SET whatsapp_status='error', whatsapp_error=? WHERE id=?",
          'WhatsApp refused the token. Create a new agent token in WhatsApp and paste it here again.', userId);
        audit('system', 'whatsapp.token_refused', `#${userId}: WhatsApp said ${e.status}; polling stopped`);
        return;
      }
      const msg = redact(e.message).slice(0, 200);
      if (msg !== lastError) { lastError = msg;
        run('UPDATE users SET whatsapp_error=? WHERE id=?', 'WhatsApp could not be reached just now (' + msg + '); trying again.', userId);
        audit('system', 'whatsapp.poll_failed', `#${userId}: ${msg}`); }
      await sleep(cfg.whatsappBackoffMs);
      continue;
    }
    const gap = cfg.whatsappPollGapMs - (Date.now() - t0);   // stay under ~15 polls/min
    if (gap > 0 && !loop.stop) await sleep(gap);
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
        if (tries >= limit) {
          holdUntil.delete(m.id);
          run("UPDATE outbox SET status='failed', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          audit('system', 'whatsapp.failed', `#${m.id} (${m.kind}): ${redact(e.message).slice(0, 250)}`);
          if (m.media && m.kind !== 'notice') {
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
