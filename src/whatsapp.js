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
//   - HONEST LIMIT: no live WhatsApp token exists on the build machine, so the real Meta route is
//     untested live. The shapes below are read defensively (several field spellings), every failure is
//     written to Activity as whatsapp.* with Meta's status, and the test suite drives this exact code
//     against a fake agent API. The evidence that settles it: FLS creates an agent, pastes the token,
//     and says hi in the agent chat.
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
    error: (u && u.whatsapp_error) || '', connected_at: (u && u.whatsapp_connected_at) || null };
}
export function isConnected(userId) {
  const s = status(userId);
  return s.enabled && s.connected && (s.state === 'connected' || s.state === 'conflict');
}
/** Admin view: who has WhatsApp connected (status only, never a token). */
export function adminList() {
  return all("SELECT id, phone, name, whatsapp_status, whatsapp_error, whatsapp_connected_at FROM users WHERE whatsapp_status IS NOT NULL AND whatsapp_status<>'disconnected' ORDER BY whatsapp_connected_at DESC")
    .map(u => ({ id: u.id, label: u.name || u.phone, phone: u.phone.startsWith('conv:') ? '' : u.phone,
      state: u.whatsapp_status, error: u.whatsapp_error || '', connected_at: u.whatsapp_connected_at }));
}

export function connect(userId, rawToken) {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  const tok = String(rawToken || '').trim();
  if (tok.length < 10 || tok.length > 500 || /\s/.test(tok))
    throw Object.assign(new Error('That does not look like a WhatsApp agent token. In WhatsApp: Settings → Agents → your agent → View API key, then paste the whole token here.'), { status: 400 });
  const u = userById(userId); if (!u) throw Object.assign(new Error('That person is not on the list any more'), { status: 404 });
  setSecret(SEC(userId), tok); rememberSecret(tok);
  run("UPDATE users SET whatsapp_status='connected', whatsapp_offset=NULL, whatsapp_connected_at=?, whatsapp_error=NULL WHERE id=?", now(), Number(userId));
  audit('user#' + userId, 'whatsapp.connected', 'WhatsApp agent token saved (sealed)');
  startLoop(Number(userId));
  drainWhatsapp().catch(() => {});
  return status(userId);
}
/** Start polling again with the token already saved (e.g. after a 409 conflict is cleared). */
export function resume(userId) {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  if (!hasSecret(SEC(userId))) throw Object.assign(new Error('WhatsApp is not connected yet — paste your agent token first.'), { status: 409 });
  run("UPDATE users SET whatsapp_status='connected', whatsapp_error=NULL WHERE id=?", Number(userId));
  audit('user#' + userId, 'whatsapp.resumed', 'polling restarted with the saved token');
  startLoop(Number(userId));
  return status(userId);
}
export function disconnect(userId, actor = null) {
  stopLoop(Number(userId));
  setSecret(SEC(userId), '');
  run("UPDATE users SET whatsapp_status='disconnected', whatsapp_offset=NULL, whatsapp_error=NULL WHERE id=?", Number(userId));
  audit(actor || ('user#' + userId), 'whatsapp.disconnected', 'WhatsApp agent token removed from this server');
  return status(userId);
}
whenRemoved((uid) => { stopLoop(Number(uid)); setSecret(SEC(uid), ''); });

// ---------- the Meta agent API ----------
function tokenOf(userId) { const t = secret(SEC(userId)); if (t) rememberSecret(t); return t; }
async function api(userId, method, p, body = null, timeoutMs = 30000) {
  const tok = tokenOf(userId);
  if (!tok) { const e = new Error('WhatsApp is not connected'); e.noToken = true; throw e; }
  const r = await fetch(cfg.whatsappBase + p, { method,
    headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
  if (r.status === 204) return { status: 204, json: null };
  const t = await r.text().catch(() => '');
  let j = null; try { j = JSON.parse(t); } catch {}
  if (!r.ok) {
    const e = new Error(`WhatsApp said ${r.status}${j && (j.error?.message || j.message) ? ': ' + String(j.error?.message || j.message).slice(0, 160) : ''}`);
    e.status = r.status; e.conflict = r.status === 409;
    throw e;
  }
  return { status: r.status, json: j };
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
    const wait = paceWaitMs(times, Date.now());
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
      await api(k, 'POST', '/messages', { type: 'text', text: part });
    }
  };
  const p = (sendChains.get(k) || Promise.resolve()).then(job, job);
  sendChains.set(k, p.catch(() => {}));
  return p;
}
const MIME_OF_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'webp', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf' };
/** Send a file itself (picture / voice note / document). Throws when Meta refuses — the caller then
 *  tells the person in plain words. NEVER a link instead (standing rule). Shape untested live. */
export async function sendMedia(userId, file, name = '', caption = '') {
  const buf = fs.readFileSync(file);
  if (buf.length > 25 * 1024 * 1024) throw new Error('the file is too large for WhatsApp');
  const ext = path.extname(name || file).toLowerCase();
  const mime = MIME_OF_EXT[ext] || 'application/octet-stream';
  const type = mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'document';
  await pace(sendTimes, Number(userId));
  await api(userId, 'POST', '/messages', { type, media: { data: buf.toString('base64'), filename: name || path.basename(file), mime_type: mime },
    ...(caption && caption.trim() ? { caption: String(caption).slice(0, 1024) } : {}) }, 120000);
}
async function sendStatus(userId, body) {
  try { await pace(statusTimes, Number(userId)); await api(userId, 'POST', '/statuses', body, 15000); } catch {}
}

// ---------- incoming: one long-poll loop per connected person ----------
const loops = new Map();   // userId -> { stop: bool }
let managerOn = false;
export function startAll() {
  managerOn = true;
  if (!enabled()) return;
  for (const u of all("SELECT id FROM users WHERE whatsapp_status='connected'")) startLoop(u.id);
  drainWhatsapp().catch(() => {});
}
export function stopAll() { managerOn = false; for (const id of [...loops.keys()]) stopLoop(id); }
export function startLoop(userId) {
  const k = Number(userId);
  if (!enabled() || loops.has(k) || !hasSecret(SEC(k))) return;
  const loop = { stop: false };
  loops.set(k, loop);
  pollLoop(k, loop).catch(e => log('whatsapp', 'loop', k, 'ended:', redact(e.message))).finally(() => { if (loops.get(k) === loop) loops.delete(k); });
}
export function stopLoop(userId) { const l = loops.get(Number(userId)); if (l) l.stop = true; loops.delete(Number(userId)); }
export const _loops = () => [...loops.keys()];

const kindOfMime = (mime) => mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image'
  : mime.startsWith('video/') ? 'video' : mime === 'application/pdf' ? 'pdf' : 'file';
/** One update → { id, text, mediaId, mime, name } or null (receipts and other non-messages). */
export function parseUpdate(u) {
  if (!u || typeof u !== 'object') return null;
  const m = (u.message && typeof u.message === 'object') ? u.message : u;
  const type = String(u.type || m.type || '').toLowerCase();
  const text = typeof u.text === 'string' ? u.text : typeof m.text === 'string' ? m.text
    : typeof u.body === 'string' ? u.body : typeof m.body === 'string' ? m.body
    : typeof u.message === 'string' ? u.message : '';
  const media = (m.media && typeof m.media === 'object') ? m.media : (u.media && typeof u.media === 'object') ? u.media : null;
  const mediaId = u.media_id || m.media_id || u.mediaId || m.mediaId || (media && media.id) || u.attachment?.id || null;
  if (!text && !mediaId) return null;                       // a receipt / status / typing note
  if (/receipt|delivered|read|status/.test(type) && !mediaId && !text) return null;
  return { id: String(u.id || u.message_id || m.id || m.message_id || ''), text: String(text || ''),
    mediaId: mediaId ? String(mediaId) : null,
    mime: String((media && (media.mime_type || media.mime)) || u.mime_type || m.mime_type || ''),
    name: String((media && (media.filename || media.name)) || u.filename || m.filename || '') };
}
async function downloadMedia(userId, upd) {
  const { json } = await api(userId, 'GET', '/media/' + encodeURIComponent(upd.mediaId));
  const j = json || {};
  const url = j.url || j.download_url || j.media?.url || j.media?.download_url || '';
  const mime = String(j.mime_type || j.mime || j.media?.mime_type || upd.mime || 'application/octet-stream');
  const name = String(j.filename || j.name || upd.name || 'attachment');
  if (j.data) return { kind: kindOfMime(mime), name, mime, data: String(j.data) };
  if (!url) throw new Error('WhatsApp gave no download address for the file');
  // the token goes only to Meta's own host, never to a signed download address elsewhere
  const sameHost = (() => { try { return new URL(url).origin === new URL(cfg.whatsappBase).origin; } catch { return false; } })();
  const r = await fetch(url, { headers: sameHost ? { Authorization: 'Bearer ' + tokenOf(userId) } : {}, signal: AbortSignal.timeout(60000) });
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
  await sendStatus(userId, { status: 'typing' });
  const r = await handleIncoming({ userId, channel: 'whatsapp', text: upd.text, media,
    ...(mediaFailed ? { mediaFailed } : {}),
    extId: upd.id ? 'wa:' + userId + ':' + upd.id : 'wa:' + userId + ':' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) });
  if (upd.id) await sendStatus(userId, { message_id: upd.id, status: 'read' });   // read tick only after handling
  return r;
}
async function pollLoop(userId, loop) {
  let lastError = '';
  while (!loop.stop && enabled() && hasSecret(SEC(userId))) {
    const t0 = Date.now();
    try {
      const u = userById(userId); if (!u) return;
      const offset = u.whatsapp_offset || '';
      const q = new URLSearchParams({ timeout: String(cfg.whatsappPollSeconds) });
      if (offset) q.set('offset', offset);
      const { status: code, json } = await api(userId, 'GET', '/updates?' + q.toString(), null, (cfg.whatsappPollSeconds + 15) * 1000);
      if (loop.stop) return;
      if (code !== 204 && json) {
        const list = Array.isArray(json) ? json : (json.updates || json.messages || json.events || []);
        for (const raw of Array.isArray(list) ? list : []) {
          const upd = parseUpdate(raw);
          if (!upd) continue;
          try { await handleUpdate(userId, upd); }
          catch (e) { audit('system', 'whatsapp.handle_failed', `#${userId}: ${redact(e.message).slice(0, 200)}`); }
        }
        // the offset moves only after the batch is handled; a crash replays it and the router's
        // seen-once check drops the duplicates
        const next = json.next_offset ?? json.nextOffset ?? json.offset;
        if (next !== undefined && next !== null && String(next) !== offset)
          run('UPDATE users SET whatsapp_offset=? WHERE id=?', String(next), userId);
      }
      if (lastError) { lastError = ''; run('UPDATE users SET whatsapp_error=NULL WHERE id=?', userId); }
    } catch (e) {
      if (loop.stop) return;
      if (e.conflict) {
        // another program is polling this token (Meta allows one). Stop; the person sees why on
        // their page and in the dashboard, and can press "Try again" once the other poller is off.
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
      if (msg !== lastError) { lastError = msg; run('UPDATE users SET whatsapp_error=? WHERE id=?', 'WhatsApp could not be reached just now; trying again.', userId);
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
