// 1.1.48: Juliet connector (FLS: "Lets add this connector too to chat with
// https://juliet.selahpass.com/agents/docs"). Like WhatsApp: each person creates
// their own agent in the Juliet app (Settings → Agents → Connect your own agent),
// gets a jul_ key for ONE private chat, and pastes it on their account page.
// The admin only has an on/off switch (+ per-user disable). Same person, same
// default chat/history/brain/tools/terms/approval as text/WhatsApp/app; channel
// 'juliet' is carried through router → job → tools → YES gates → outbox.
//   - Key + optional whsec_ webhook secret + webhook URL token: sealed in secrets,
//     never shown back (masked last-4 only), never logged, never given to the model.
//     redact() knows jul_/whsec_ shapes too.
//   - API (docs fetched 2026-12-25): base printed as http://juliet.selahpass.com/
//     agent-api/v1, but https answers on the same host (GET /me without a key =
//     401 over https, checked 2026-12-25), so the default base is https and the
//     key never travels over http. Bearer jul_. GET /me (agent/person/chat names;
//     key test), GET /messages?after=ID&wait=0-25&limit=1-100 oldest first
//     ({messages,last_id}; after=0 = latest), POST /messages {text,reply_to} or
//     multipart file + text caption (30/min), POST /typing (~8s). Message
//     {id,from:user|agent,kind:text|image|video|audio|file,text,media_url,
//     media_name,reply_to,created_at}. No reaction endpoint — reactions are
//     skipped silently, never faked as an emoji text.
//   - Inbound: webhook primary (per-user unguessable URL token; HMAC-SHA256
//     "<timestamp>.<raw body>" verified when a whsec_ secret is saved, timestamp
//     freshness checked; dedupe by message id; 200 fast, process async) +
//     long-poll fallback per key (wait=25, one poller per key — same key on two
//     records shares the primary poller), cursor last_id persisted and NEVER
//     advanced past unparsed/failed content. Own agent messages are skipped.
//   - Live-unproven until a real jul_ key is used: shapes above are the docs;
//     the first real inbound/outbound is the evidence (juliet.* Activity lines
//     log raw top-level keys, parsed count and cursor before/after).
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { all, get, run, now, setting, setSetting, secret, setSecret, hasSecret, rememberSecret, audit, log, redact, isSeen, mask } from './db.js';
import { cfg } from './config.js';
import { userById, whenRemoved } from './users.js';
import { enqueueText, setJulietDrain } from './outbox.js';
import { handleIncoming } from './router.js';
import { assertPublicUrl } from './browser.js';

const SEC_KEY = (id) => 'juliet_key_' + Number(id);
const SEC_HOOK = (id) => 'juliet_webhook_secret_' + Number(id);      // whsec_ from Juliet (HMAC)
const SEC_TOKEN = (id) => 'juliet_webhook_token_' + Number(id);      // our URL token (routing + auth)
export const SENDS_PER_MINUTE = 30;                                  // docs: up to 30 messages a minute
const TEXT_CHUNK = 4000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

export const enabled = () => setting('juliet_enabled') !== '0';
export function setEnabled(on, actor = 'admin') {
  setSetting('juliet_enabled', on ? '1' : '0');
  audit(actor, 'juliet.' + (on ? 'on' : 'off'), on ? 'people can connect Juliet' : 'Juliet connect off; poll loops stopped (keys kept sealed)');
  if (on) startAll(); else stopAll();
}
const keyOf = (userId) => { const k = secret(SEC_KEY(userId)); if (k) rememberSecret(k); return k; };
const hookSecretOf = (userId) => { const s = secret(SEC_HOOK(userId)); if (s) rememberSecret(s); return s; };
function ensureWebhookToken(userId) {
  let t = secret(SEC_TOKEN(userId));
  if (!t) { t = crypto.randomBytes(24).toString('base64url'); setSecret(SEC_TOKEN(userId), t); }
  rememberSecret(t);
  run('UPDATE users SET juliet_webhook_token_hash=? WHERE id=?',
    crypto.createHash('sha256').update(t).digest('hex'), Number(userId));
  return t;
}
export const webhookUrl = (userId) => cfg.publicUrl + '/webhooks/juliet/' + ensureWebhookToken(userId);

// One poller per KEY (same key pasted on two records = one chat; the lowest
// user id is primary and answers, the other record shares its status).
const keyHash = (k) => k ? crypto.createHash('sha256').update(String(k)).digest('hex') : null;
function keyOwners() {
  const byHash = new Map();
  for (const u of all("SELECT id FROM users WHERE juliet_status IN ('connected','waiting','error') AND COALESCE(juliet_disabled,0)=0 ORDER BY id")) {
    const h = keyHash(secret(SEC_KEY(u.id)));
    if (!h) continue;
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(Number(u.id));
  }
  return byHash;
}
function sharedInfo(userId) {
  const k = Number(userId);
  const h = keyHash(secret(SEC_KEY(k)));
  if (!h) return { primaryId: k, shared: false, owners: [k] };
  const owners = keyOwners().get(h) || [k];
  return { primaryId: owners[0], shared: owners.length > 1 && owners[0] !== k, owners };
}

function stateOf(u) {
  if (!u || !hasSecret(SEC_KEY(u.id))) return 'disconnected';
  if (u.juliet_disabled) return 'disabled';
  return u.juliet_status === 'error' ? 'error' : u.juliet_status === 'waiting' ? 'waiting' : 'connected';
}
/** What the person's own page may see: status + names, masked key, webhook URL
 *  (theirs to paste into Juliet), never the key or whsec_ secret itself. */
export function status(userId) {
  const u = userById(userId);
  const connected = !!(u && hasSecret(SEC_KEY(userId)));
  const shared = connected ? sharedInfo(userId) : { shared: false };
  return { enabled: enabled(), connected,
    state: !enabled() ? 'off' : stateOf(u),
    admin_disabled: !!(u && u.juliet_disabled),
    shared_key: !!shared.shared,
    agent_name: (u && u.juliet_agent_name) || '', person_name: (u && u.juliet_person_name) || '',
    chat_id: (u && u.juliet_chat_id) || '',
    masked_key: connected ? mask(keyOf(userId)) : '',
    has_webhook_secret: !!(u && hasSecret(SEC_HOOK(userId))),
    masked_webhook_secret: u && hasSecret(SEC_HOOK(userId)) ? mask(hookSecretOf(userId)) : '',
    webhook_url: connected ? webhookUrl(userId) : '',
    error: (u && u.juliet_error) || '', connected_at: (u && u.juliet_connected_at) || null,
    last_poll_at: (u && u.juliet_last_poll_at) || null,
    last_message_at: (u && u.juliet_last_message_at) || null,
    last_sent_at: (u && u.juliet_last_sent_at) || null };
}
export function isConnected(userId) {
  const s = status(userId);
  return s.enabled && s.connected && s.state === 'connected';
}
/** Admin view: who connected Juliet (status/names/masked only, never key/secret/URL). */
export function adminList() {
  return all(`SELECT id, phone, name, juliet_status, juliet_disabled, juliet_agent_name, juliet_person_name,
      juliet_error, juliet_connected_at, juliet_last_poll_at, juliet_last_message_at, juliet_last_sent_at
    FROM users WHERE juliet_status IS NOT NULL AND juliet_status<>'disconnected' ORDER BY juliet_connected_at DESC`)
    .map(u => ({ id: u.id, label: u.name || u.phone, phone: String(u.phone || '').startsWith('conv:') ? '' : u.phone,
      state: stateOf(u), admin_disabled: !!u.juliet_disabled,
      agent_name: u.juliet_agent_name || '', person_name: u.juliet_person_name || '',
      masked_key: hasSecret(SEC_KEY(u.id)) ? mask(keyOf(u.id)) : '',
      error: u.juliet_error || '', connected_at: u.juliet_connected_at,
      last_poll_at: u.juliet_last_poll_at, last_message_at: u.juliet_last_message_at, last_sent_at: u.juliet_last_sent_at }));
}

// ---------- the Juliet Agent API ----------
async function apiWithKey(key, method, p, body = null, timeoutMs = 30000) {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let r;
  try {
    r = await fetch(cfg.julietBase + p, { method,
      headers: { Authorization: 'Bearer ' + key, ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) { throw new Error('Juliet could not be reached: ' + redact(e.message).slice(0, 160)); }
  const t = await r.text().catch(() => '');
  let j = null; try { j = JSON.parse(t); } catch {}
  if (!r.ok) {
    const detail = j && (j.error?.message || j.error || j.message);
    const e = new Error(`Juliet said ${r.status}${detail ? ': ' + String(detail).slice(0, 200) : ''}`);
    e.status = r.status;
    throw e;
  }
  return { status: r.status, json: j, keys: j && typeof j === 'object' ? Object.keys(j).slice(0, 10) : [] };
}
async function api(userId, method, p, body = null, timeoutMs = 30000) {
  const key = keyOf(userId);
  if (!key) { const e = new Error('Juliet is not connected'); e.noKey = true; throw e; }
  return apiWithKey(key, method, p, body, timeoutMs);
}
/** GET /me shape is documented in words only ("agent's name, person's name, chat
 *  id") — read it defensively; unknown keys are logged by name, never values. */
export function parseMe(j) {
  const o = (j && typeof j === 'object') ? (j.data && typeof j.data === 'object' ? j.data : j) : {};
  const str = (...vals) => { for (const v of vals) if (v !== undefined && v !== null && String(v).trim()) return String(v).trim().slice(0, 120); return ''; };
  return {
    agentName: str(o.agent_name, o.agentName, o.agent?.name, o.name),
    personName: str(o.person_name, o.personName, o.user_name, o.userName, o.person?.name, o.user?.name, o.owner_name),
    chatId: str(o.chat_id, o.chatId, o.chat?.id),
    agentId: str(o.agent_id, o.agentId, o.agent?.id, o.id),
    keys: Object.keys(o).slice(0, 10),
  };
}
const plainReason = (e) => e.status === 401 || e.status === 403
  ? 'Juliet refused the key (' + e.status + '). In Juliet: Settings → Agents → Connect your own agent, make a fresh key and paste it here again.'
  : 'Juliet could not be reached: ' + redact(e.message).slice(0, 200);

/** Connect (or replace key / set webhook secret). A pasted key is tested with
 *  GET /me BEFORE it replaces the old one — a dead key is refused, never saved. */
export async function connect(userId, { key = '', webhookSecret = undefined } = {}) {
  if (!enabled()) throw bad('Juliet connect is turned off by the admin.', 403);
  const u = userById(userId); if (!u) throw bad('That person is not on the list any more', 404);
  if (u.juliet_disabled) throw bad('Juliet is turned off for you by the admin. Ask the admin to enable it.', 403);
  const k = Number(userId);
  const pasted = String(key || '').replace(/\s+/g, '');
  let test = null;
  if (pasted) {
    if (!/^jul_[A-Za-z0-9_\-]{8,}$/.test(pasted))
      throw bad('That does not look like a Juliet agent key (it starts with jul_). In Juliet: Settings → Agents → Connect your own agent, then paste the whole key here.');
    let me;
    try { me = parseMe((await apiWithKey(pasted, 'GET', '/me', null, 20000)).json); }
    catch (e) {
      audit('system', 'juliet.key_refused', `#${k}: pasted key refused on GET /me test (${redact(e.message).slice(0, 160)}) — not saved, old key kept`);
      return { ...status(k), test: { ok: false, error: plainReason(e) + ' The key was not saved.' } };
    }
    const sameKey = keyHash(pasted) === keyHash(secret(SEC_KEY(k)));
    const oldOwners = sharedInfo(k).owners;
    stopLoop(k);
    setSecret(SEC_KEY(k), pasted); rememberSecret(pasted);
    ensureWebhookToken(k);
    run(`UPDATE users SET juliet_status='connected', juliet_agent_name=?, juliet_person_name=?,
        juliet_chat_id=?, juliet_agent_id=?, juliet_connected_at=?, juliet_error=NULL,
        juliet_hi_sent_at=CASE WHEN ? THEN juliet_hi_sent_at ELSE NULL END,
        juliet_cursor=CASE WHEN ? THEN juliet_cursor ELSE NULL END WHERE id=?`,
      me.agentName || null, me.personName || null, me.chatId || null, me.agentId || null, now(),
      sameKey ? 1 : 0, sameKey ? 1 : 0, k);
    audit('user#' + k, 'juliet.connected',
      `Juliet agent key saved (sealed, tested ✓ via GET /me keys [${me.keys.join(',')}]): agent "${me.agentName || '?'}", person "${me.personName || '?'}", chat ${me.chatId || '?'}`);
    if (!sameKey) await primeCursor(k).catch(e =>
      audit('system', 'juliet.cursor_prime_failed', `#${k}: could not read latest message id to start the cursor (${redact(e.message).slice(0, 140)}); polling will start from the latest page`));
    test = { ok: true, message: `Connected ✓ Juliet accepted the key — agent "${me.agentName || 'your agent'}"${me.personName ? ' for ' + me.personName : ''}${me.chatId ? ' (chat ' + me.chatId + ')' : ''}. Say hi in that Juliet chat and the assistant answers there. For instant messages, paste your webhook address below into Juliet if it asks for one; polling works either way.` };
    for (const id of oldOwners) if (id !== k) startLoop(id);
  }
  if (webhookSecret !== undefined) {
    const s = String(webhookSecret || '').replace(/\s+/g, '');
    if (s) {
      if (!/^whsec_[A-Za-z0-9_\-]{8,}$/.test(s))
        throw bad('That does not look like a Juliet webhook secret (it starts with whsec_). Paste the whole secret Juliet showed you, or leave it empty.');
      setSecret(SEC_HOOK(k), s); rememberSecret(s);
      audit('user#' + k, 'juliet.webhook_secret_saved', 'Juliet webhook secret saved (sealed); webhook signatures will be verified');
      if (!test) test = { ok: true, message: 'Webhook secret saved ✓ Juliet webhook calls will be signature-checked.' };
    } else if (hasSecret(SEC_HOOK(k))) {
      setSecret(SEC_HOOK(k), '');
      audit('user#' + k, 'juliet.webhook_secret_removed', 'Juliet webhook secret removed; webhook URL token still required');
      if (!test) test = { ok: true, message: 'Webhook secret removed. Your private webhook address still protects the route; polling keeps working.' };
    }
  }
  if (!pasted && webhookSecret === undefined) throw bad('Paste your Juliet agent key (jul_…) first.');
  if (hasSecret(SEC_KEY(k))) { startLoop(k); drainJuliet().catch(() => {}); }
  // Confirmation in the Juliet chat itself, once per connect (proves send live).
  if (pasted && test?.ok && !sharedInfo(k).shared && !(userById(k) || {}).juliet_hi_sent_at) {
    try {
      await sendText(k, 'Hi! Connected ✓ This is your Message-Assistant. Talk to me here in Juliet and I will answer — same assistant and history as your texts and web page.');
      run('UPDATE users SET juliet_hi_sent_at=? WHERE id=?', now(), k);
      audit('system', 'juliet.hi_sent', `#${k}: Connected hi accepted by Juliet`);
    } catch (e) {
      const reason = plainReason(e);
      run("UPDATE users SET juliet_status='error', juliet_error=? WHERE id=?", reason, k);
      audit('system', 'juliet.hi_failed', `#${k}: key tested ✓ but the Connected hi could not be sent (${redact(e.message).slice(0, 160)})`);
      test = { ok: false, error: 'The key works (GET /me ✓) but sending the Connected hi failed: ' + reason };
    }
  }
  return { ...status(k), ...(test ? { test } : {}) };
}
/** Skip chat history on first connect: cursor = latest message id (after=0). */
async function primeCursor(userId) {
  const { json, keys } = await api(userId, 'GET', '/messages?after=0&wait=0&limit=1', null, 20000);
  const last = Number(json?.last_id);
  if (Number.isFinite(last) && last >= 0) {
    run('UPDATE users SET juliet_cursor=? WHERE id=?', Math.floor(last), Number(userId));
    audit('system', 'juliet.cursor_primed', `#${userId}: cursor starts at latest message ${Math.floor(last)} (keys [${keys.join(',')}]; old chat history is not answered)`);
  } else audit('system', 'juliet.unknown_shape', `#${userId}: GET /messages keys [${keys.join(',')}] carried no numeric last_id; cursor left unset`);
}
export async function testConnection(userId) {
  if (!enabled()) return { ok: false, error: 'Juliet connect is turned off by the admin.' };
  if (!hasSecret(SEC_KEY(userId))) return { ok: false, error: 'Juliet is not connected yet — paste your jul_ agent key first.' };
  const k = Number(userId);
  try {
    const me = parseMe((await api(k, 'GET', '/me', null, 20000)).json);
    run(`UPDATE users SET juliet_status=CASE WHEN juliet_disabled THEN juliet_status ELSE 'connected' END,
        juliet_agent_name=COALESCE(NULLIF(?,''), juliet_agent_name),
        juliet_person_name=COALESCE(NULLIF(?,''), juliet_person_name),
        juliet_chat_id=COALESCE(NULLIF(?,''), juliet_chat_id),
        juliet_agent_id=COALESCE(NULLIF(?,''), juliet_agent_id), juliet_error=NULL WHERE id=?`,
      me.agentName, me.personName, me.chatId, me.agentId, k);
    audit('system', 'juliet.test_ok', `#${k}: GET /me ✓ agent "${me.agentName || '?'}", person "${me.personName || '?'}", chat ${me.chatId || '?'}`);
    startLoop(k);
    return { ok: true, message: `Connected ✓ Juliet key works — agent "${me.agentName || 'your agent'}"${me.personName ? ' for ' + me.personName : ''}. Say hi in that Juliet chat.` };
  } catch (e) {
    const reason = plainReason(e);
    if (e.status === 401 || e.status === 403) { stopLoop(k); run("UPDATE users SET juliet_status='error', juliet_error=? WHERE id=?", reason, k); }
    audit('system', 'juliet.test_failed', `#${k}: ${redact(e.message).slice(0, 200)}`);
    return { ok: false, error: reason };
  }
}
export function disconnect(userId, actor = null) {
  const k = Number(userId);
  const owners = sharedInfo(k).owners;
  stopTyping(k); stopLoop(k);
  setSecret(SEC_KEY(k), ''); setSecret(SEC_HOOK(k), ''); setSecret(SEC_TOKEN(k), '');
  run(`UPDATE users SET juliet_status='disconnected', juliet_cursor=NULL, juliet_agent_name=NULL,
      juliet_person_name=NULL, juliet_chat_id=NULL, juliet_agent_id=NULL, juliet_hi_sent_at=NULL,
      juliet_webhook_token_hash=NULL, juliet_error=NULL WHERE id=?`, k);
  run("UPDATE outbox SET status='failed', error='Juliet was disconnected' WHERE channel='juliet' AND user_id=? AND status='queued'", k);
  audit(actor || ('user#' + k), 'juliet.disconnected', 'Juliet agent key + webhook secret removed from this server; polling stopped');
  for (const id of owners) if (id !== k) startLoop(id);
  return status(k);
}
export function adminSetDisabled(userId, disabled, actor = 'admin') {
  const k = Number(userId);
  run('UPDATE users SET juliet_disabled=? WHERE id=?', disabled ? 1 : 0, k);
  audit(actor, disabled ? 'juliet.admin_disabled' : 'juliet.admin_enabled',
    `Juliet for user ${k} ${disabled ? 'disabled by admin (key kept sealed, nothing polls/sends)' : 'enabled again by admin'}`);
  if (disabled) { stopTyping(k); stopLoop(k); }
  else { startLoop(k); drainJuliet().catch(() => {}); }
  return adminList();
}
export async function adminTest(userId, actor = 'admin') {
  const test = await testConnection(Number(userId));
  audit(actor, 'juliet.admin_test', `admin tested Juliet for user ${userId}: ${test.ok ? 'ok' : 'failed'}`);
  return { people: adminList(), test };
}
whenRemoved((uid) => { stopLoop(Number(uid)); setSecret(SEC_KEY(uid), ''); setSecret(SEC_HOOK(uid), ''); setSecret(SEC_TOKEN(uid), ''); });

// ---------- sending (paced under Juliet's 30/min) ----------
const sendTimes = new Map(), sendChains = new Map();
export function paceWaitMs(times, t, perMinute = SENDS_PER_MINUTE) {
  const recent = times.filter(x => t - x < 60000);
  return recent.length < perMinute ? 0 : Math.max(0, 60000 - (t - recent[recent.length - perMinute]) + 50);
}
async function pace(userId) {
  const k = Number(userId);
  for (;;) {
    const times = (sendTimes.get(k) || []).filter(x => Date.now() - x < 60000);
    sendTimes.set(k, times);
    const wait = paceWaitMs(times, Date.now(), cfg.testMode ? 6000 : SENDS_PER_MINUTE);
    if (!wait) { times.push(Date.now()); return; }
    await sleep(Math.min(wait, 60000));
  }
}
export function chunkText(text, max = TEXT_CHUNK) {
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
const replyToValue = (v) => {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && String(Math.floor(n)) === String(v).trim() ? Math.floor(n) : String(v);
};
function sendChain(userId, job) {
  const k = Number(userId);
  const p = (sendChains.get(k) || Promise.resolve()).then(job, job);
  sendChains.set(k, p.catch(() => {}));
  return p;
}
export function sendText(userId, text, replyTo = null) {
  const k = Number(userId);
  return sendChain(k, async () => {
    let first = true;
    for (const part of chunkText(text)) {
      await pace(k);
      await api(k, 'POST', '/messages',
        { text: part, ...(first && replyToValue(replyTo) !== undefined ? { reply_to: replyToValue(replyTo) } : {}) }, 30000);
      first = false;
      stopTyping(k);
      run('UPDATE users SET juliet_last_sent_at=? WHERE id=?', now(), k);
    }
  });
}
const MIME_OF_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf' };
/** Send the file itself (multipart file + optional text caption). Never a link. */
export function sendMedia(userId, file, name = '', caption = '', replyTo = null) {
  const k = Number(userId);
  return sendChain(k, async () => {
    const buf = fs.readFileSync(file);
    if (!buf.length || buf.length > 26 * 1024 * 1024) throw new Error('the file is empty or too large for Juliet');
    const fname = name || path.basename(file);
    const mime = MIME_OF_EXT[path.extname(fname).toLowerCase()] || 'application/octet-stream';
    const cap = String(caption || '').trim();
    const form = new FormData();
    form.append('file', new Blob([buf], { type: mime }), fname);
    if (cap) form.append('text', cap.slice(0, 1000));
    if (replyToValue(replyTo) !== undefined) form.append('reply_to', String(replyToValue(replyTo)));
    await pace(k);
    await api(k, 'POST', '/messages', form, 120000);
    stopTyping(k);
    run('UPDATE users SET juliet_last_sent_at=? WHERE id=?', now(), k);
    if (cap.length > 1000) {   // the rest of a long caption follows as its own text, nothing lost
      for (const part of chunkText(cap.slice(1000))) { await pace(k); await api(k, 'POST', '/messages', { text: part }, 30000); }
    }
  });
}
// Typing shows ~8s in Juliet; refresh while the brain works. Failure never blocks the reply.
const typingSessions = new Map();
export function startTyping(userId) {
  const k = Number(userId);
  if (!enabled() || !hasSecret(SEC_KEY(k)) || (userById(k) || {}).juliet_disabled) return;
  stopTyping(k);
  const sess = { timer: null, startedAt: Date.now(), failed: false };
  typingSessions.set(k, sess);
  const tick = async () => {
    if (typingSessions.get(k) !== sess) return;
    if (Date.now() - sess.startedAt > cfg.julietTypingMaxMs) { stopTyping(k); return; }
    try { await api(k, 'POST', '/typing', {}, 10000); }
    catch (e) {
      if (!sess.failed) { sess.failed = true;
        audit('system', 'juliet.typing_failed', `#${k}: ${redact(e.message).slice(0, 160)} (reply unaffected)`); }
    }
    if (typingSessions.get(k) === sess) {
      sess.timer = setTimeout(tick, cfg.testMode ? 60000 : cfg.julietTypingRefreshMs);
      sess.timer.unref?.();
    }
  };
  tick().catch(() => {});
}
export function stopTyping(userId) {
  const sess = typingSessions.get(Number(userId));
  if (sess) { if (sess.timer) clearTimeout(sess.timer); typingSessions.delete(Number(userId)); }
}
export const _typing = () => [...typingSessions.keys()];

// ---------- incoming ----------
const kindOf = (m) => {
  const kind = String(m?.kind || '').toLowerCase();
  if (['image', 'video', 'audio', 'file'].includes(kind)) return kind;
  if (kind === 'text') return 'text';
  return null;
};
const mimeOf = (kind, name, url) => {
  const ext = path.extname(String(name || '') || (() => { try { return new URL(url).pathname; } catch { return ''; } })()).toLowerCase();
  return MIME_OF_EXT[ext] || (kind === 'image' ? 'image/jpeg' : kind === 'audio' ? 'audio/ogg'
    : kind === 'video' ? 'video/mp4' : 'application/octet-stream');
};
/** One Juliet message → normalized, or null when unreadable (caller holds cursor). */
export function parseMessage(m) {
  if (!m || typeof m !== 'object') return null;
  const id = m.id;
  if (id === undefined || id === null || String(id) === '') return null;
  const from = String(m.from || '').toLowerCase();
  if (from !== 'user' && from !== 'agent') return null;
  const kind = kindOf(m);
  if (!kind) return null;
  const text = typeof m.text === 'string' ? m.text : '';
  const mediaUrl = typeof m.media_url === 'string' ? m.media_url : '';
  if (kind === 'text' && !text.trim()) return { id: String(id), from, kind, text: '', empty: true };
  if (kind !== 'text' && !mediaUrl && !text.trim()) return null;
  return { id: String(id), from, kind, text,
    mediaUrl: mediaUrl || null, mediaName: String(m.media_name || ''),
    replyTo: m.reply_to ?? null, createdAt: m.created_at || null };
}
async function downloadMedia(msg) {
  // SSRF guard on every hop: media_url comes from the provider payload, and a
  // redirect must not bounce us onto a private address. Size-capped streaming.
  let url = msg.mediaUrl;
  for (let hop = 0; hop < 4; hop++) {
    const checked = await assertPublicUrl(url);
    const r = await fetch(checked, { redirect: 'manual', signal: AbortSignal.timeout(60000) });
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.get('location');
      if (!loc) throw new Error('the file address redirected nowhere');
      url = new URL(loc, checked).href;
      continue;
    }
    if (!r.ok) throw new Error('the file could not be downloaded from Juliet (' + r.status + ')');
    const declared = Number(r.headers.get('content-length') || 0);
    if (declared > 26 * 1024 * 1024) throw new Error('the file from Juliet was too large');
    const chunks = []; let total = 0;
    for await (const c of r.body) {
      total += c.length;
      if (total > 26 * 1024 * 1024) throw new Error('the file from Juliet was too large');
      chunks.push(c);
    }
    const buf = Buffer.concat(chunks);
    if (!buf.length) throw new Error('the file from Juliet was empty');
    const mime = String(r.headers.get('content-type') || '').split(';')[0].trim() || mimeOf(msg.kind, msg.mediaName, msg.mediaUrl);
    const name = msg.mediaName || path.basename(new URL(msg.mediaUrl).pathname) || 'attachment';
    return { kind: msg.kind === 'file' && mime === 'application/pdf' ? 'pdf' : msg.kind, name, mime, data: buf.toString('base64') };
  }
  throw new Error('the file address redirected too many times');
}
/** One inbound user message → the same router/brain as every channel. */
export async function handleMessage(userId, msg, via = 'poll') {
  const k = Number(userId);
  const extId = 'juliet:' + k + ':' + msg.id;
  if (isSeen('in:' + extId)) return { action: 'duplicate' };
  let media = [], mediaFailed = null;
  if (msg.kind !== 'text' && msg.mediaUrl) {
    try { media = [await downloadMedia(msg)]; }
    catch (e) {
      mediaFailed = msg.kind;
      audit('system', 'juliet.media_failed', `#${k}: incoming ${msg.kind} could not be downloaded (${redact(e.message).slice(0, 180)}); the person is told plainly in the answer`);
    }
  }
  run('UPDATE users SET juliet_last_message_at=? WHERE id=?', now(), k);
  audit('system', 'juliet.message_received', `#${k}: ${msg.kind} via ${via} (${String(msg.text || '').length} chars${media.length ? ', with file' : ''})`);
  const r = await handleIncoming({ userId: k, channel: 'juliet', text: msg.text, media,
    ...(mediaFailed ? { mediaFailed } : {}), extId, replyTo: msg.id });
  if (r && r.action === 'run') startTyping(k);
  return r;
}
function advanceCursor(userId, id) {
  const n = Number(id);
  if (!Number.isFinite(n)) return;
  run('UPDATE users SET juliet_cursor=MAX(COALESCE(juliet_cursor,0), ?) WHERE id=?', Math.floor(n), Number(userId));
}

// Webhook: POST /webhooks/juliet/<token>. Token routes + authenticates; when a
// whsec_ secret is saved the HMAC signature + timestamp must also verify.
export function verifySignature(secretValue, timestamp, rawBody, signature) {
  if (!secretValue || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;   // freshness: 5 min
  const expected = 'sha256=' + crypto.createHmac('sha256', secretValue)
    .update(String(timestamp) + '.' + String(rawBody ?? '')).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export function handleWebhook(token, body, { rawBody = '', headers = {} } = {}) {
  const hash = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  const row = get('SELECT id, juliet_agent_id, juliet_chat_id, juliet_disabled FROM users WHERE juliet_webhook_token_hash=?', hash);
  if (!row || !hasSecret(SEC_KEY(row.id))) {
    audit('system', 'juliet.webhook_refused', 'webhook URL token did not match any connected Juliet account — refused');
    throw bad('Unknown webhook address.', 401);
  }
  const k = Number(row.id);
  if (!enabled() || row.juliet_disabled) {
    audit('system', 'juliet.webhook_refused', `#${k}: Juliet ${!enabled() ? 'turned off by admin' : 'disabled for this person'} — webhook refused (polling also stopped)`);
    throw bad('Juliet is turned off here.', 403);
  }
  const whsec = hookSecretOf(k);
  const signed = !!whsec;
  if (signed && !verifySignature(whsec, headers['x-juliet-timestamp'], rawBody, headers['x-juliet-signature'])) {
    audit('system', 'juliet.webhook_bad_signature', `#${k}: webhook signature/timestamp did not verify — refused, nothing processed`);
    throw bad('Bad webhook signature.', 401);
  }
  const keys = body && typeof body === 'object' ? Object.keys(body).slice(0, 10) : [];
  const msg = parseMessage(body?.message);
  audit('system', 'juliet.webhook_received',
    `#${k}: keys [${keys.join(',')}], event ${String(body?.event || '?').slice(0, 30)}, parsed ${msg ? 1 : 0} message(s), signed ${signed ? 'yes' : 'no (URL token only)'}, cursor ${(userById(k) || {}).juliet_cursor ?? '(none)'}`);
  if (body?.event && body.event !== 'message') return { ok: true, ignored: String(body.event).slice(0, 30) };
  if (!msg) {
    audit('system', 'juliet.unknown_shape', `#${k}: webhook message could not be read (message keys [${body?.message && typeof body.message === 'object' ? Object.keys(body.message).slice(0, 10).join(',') : 'none'}]); answered 200 so Juliet does not retry garbage, polling cursor untouched`);
    return { ok: true, unparsed: true };
  }
  // The key belongs to ONE chat: a webhook naming another agent/chat is refused.
  const agentId = body.agent_id ?? headers['x-juliet-agent'];
  if (row.juliet_agent_id && agentId !== undefined && agentId !== null && String(agentId) !== String(row.juliet_agent_id)) {
    audit('system', 'juliet.webhook_refused', `#${k}: webhook named a different agent id — refused`);
    throw bad('Wrong agent.', 403);
  }
  if (row.juliet_chat_id && body.chat_id !== undefined && body.chat_id !== null && String(body.chat_id) !== String(row.juliet_chat_id)) {
    audit('system', 'juliet.webhook_refused', `#${k}: webhook named a different chat id — refused`);
    throw bad('Wrong chat.', 403);
  }
  if (msg.from === 'agent' || msg.empty) { advanceCursor(k, msg.id); return { ok: true, skipped: msg.from }; }
  // Answer 200 fast (Juliet retries 3x); the brain works async, reply via API.
  setImmediate(() => {
    handleMessage(k, msg, 'webhook')
      .then(() => advanceCursor(k, msg.id))
      .catch(e => audit('system', 'juliet.handle_failed', `#${k}: webhook message ${msg.id} failed (${redact(e.message).slice(0, 180)}); cursor held so polling retries it`));
  });
  return { ok: true };
}

// Polling fallback: one long-poll loop per key.
const loops = new Map();   // userId -> { stop, wake, waiters, seq, done, backoffMs }
let managerOn = false;
async function pollOnce(userId, waitSec, diagnose = false, entry = 'loop') {
  const k = Number(userId);
  const u = userById(k);
  if (!u || !hasSecret(SEC_KEY(k))) throw Object.assign(new Error('Juliet is not connected'), { stopped: true });
  if (u.juliet_cursor === null || u.juliet_cursor === undefined) await primeCursor(k);
  const cursor = Number((userById(k) || {}).juliet_cursor) || 0;
  const q = new URLSearchParams({ after: String(cursor), wait: String(waitSec), limit: '100' });
  let json, keys;
  try { ({ json, keys } = await api(k, 'GET', '/messages?' + q.toString(), null, (waitSec + 15) * 1000)); }
  catch (e) {
    if (e.status === 401 || e.status === 403) {
      run("UPDATE users SET juliet_status='error', juliet_error=? WHERE id=?", plainReason(e), k);
      audit('system', 'juliet.key_refused', `#${k}: Juliet said ${e.status} on poll; polling stopped until a fresh key is pasted`);
      e.fatal = true;
    } else {
      run('UPDATE users SET juliet_error=? WHERE id=?',
        'Juliet could not be reached just now (' + redact(e.message).slice(0, 140) + '); trying again.', k);
      audit('system', 'juliet.poll_failed', `#${k}: ${redact(e.message).slice(0, 180)} (cursor ${cursor} held)`);
    }
    if (diagnose) audit('system', 'juliet.poll_result', `#${k}: poll failed (${redact(e.message).slice(0, 140)}), cursor ${cursor} -> ${cursor}, entry ${entry}`);
    throw e;
  }
  run('UPDATE users SET juliet_last_poll_at=? WHERE id=?', now(), k);
  const list = Array.isArray(json?.messages) ? json.messages : null;
  const lastId = Number(json?.last_id);
  if (!list || !Number.isFinite(lastId)) {
    audit('system', 'juliet.unknown_shape', `#${k}: GET /messages keys [${keys.join(',')}] without messages[]/last_id — cursor held at ${cursor}, nothing skipped`);
    if (diagnose) audit('system', 'juliet.poll_result', `#${k}: keys [${keys.join(',')}], parsed 0, cursor ${cursor} -> ${cursor} (HELD, unreadable answer), entry ${entry}`);
    const e = new Error('Juliet sent an answer shape we cannot read yet'); e.unparsed = true; throw e;
  }
  let handled = 0, duplicates = 0, skipped = 0, held = false;
  for (const raw of list) {
    const msg = parseMessage(raw);
    if (!msg) {
      held = true;
      audit('system', 'juliet.unparsed_message', `#${k}: a polled item could not be read (keys ${raw && typeof raw === 'object' ? Object.keys(raw).slice(0, 8).join(',') : typeof raw}); cursor held so it is not lost`);
      break;
    }
    if (msg.from === 'agent' || msg.empty) { skipped++; advanceCursor(k, msg.id); continue; }
    try {
      const r = await handleMessage(k, msg, 'poll');
      if (r && r.action === 'duplicate') duplicates++; else handled++;
      advanceCursor(k, msg.id);
    } catch (e) {
      held = true;
      audit('system', 'juliet.handle_failed', `#${k}: message ${msg.id} failed (${redact(e.message).slice(0, 180)}); cursor held so it can be retried`);
      break;
    }
  }
  if (!held && lastId > cursor) advanceCursor(k, lastId);
  const after = Number((userById(k) || {}).juliet_cursor) || 0;
  run("UPDATE users SET juliet_status=CASE WHEN juliet_disabled THEN juliet_status ELSE 'connected' END, juliet_error=NULL WHERE id=? AND juliet_status IN ('connected','waiting','error')", k);
  if (diagnose || handled || duplicates)
    audit('system', 'juliet.poll_result',
      `#${k}: keys [${keys.join(',')}], ${list.length} message(s), handled ${handled}${duplicates ? ', duplicates ' + duplicates : ''}${skipped ? ', own/empty skipped ' + skipped : ''}${held ? ', cursor HELD (unread content)' : ''}, cursor ${cursor} -> ${after}, entry ${entry}`);
  return { ok: true, messages: list.length, handled, duplicates, skipped, held, cursor_before: cursor, cursor_after: after };
}
function loopSleep(loop, ms) {
  if (ms <= 0 || loop.stop) return Promise.resolve();
  return new Promise(resolve => {
    const t = setTimeout(() => { loop.wake = null; resolve(); }, ms);
    t.unref?.();
    loop.wake = () => { clearTimeout(t); loop.wake = null; resolve(); };
  });
}
async function pollLoop(userId, loop) {
  while (!loop.stop && enabled() && hasSecret(SEC_KEY(userId))) {
    const u = userById(userId);
    if (!u || u.juliet_disabled || u.juliet_status === 'error') return;
    const t0 = Date.now();
    const seq = ++loop.seq;
    let failure = null, result = null;
    try { result = await pollOnce(userId, loop.waiters.length ? 0 : Math.min(25, Math.max(0, cfg.julietPollWait)), loop.waiters.some(w => w.diagnose), loop.waiters.length ? 'check' : 'loop'); }
    catch (e) { failure = e; }
    for (let i = loop.waiters.length - 1; i >= 0; i--) {
      const w = loop.waiters[i];
      if (w.afterSeq < seq) { loop.waiters.splice(i, 1); failure ? w.reject(failure) : w.resolve(result || { ok: true }); }
    }
    if (loop.stop) return;
    if (failure) {
      if (failure.fatal || failure.stopped) return;
      loop.backoffMs = Math.min(300000, Math.max(cfg.testMode ? 30 : cfg.julietBackoffMs, (loop.backoffMs || 0) * 2 || 0));
      await loopSleep(loop, cfg.testMode ? 30 : loop.backoffMs);   // 429/5xx/network: back off, retry by itself
      continue;
    }
    loop.backoffMs = 0;
    const gap = (cfg.testMode ? 20 : cfg.julietPollGapMs) - (Date.now() - t0);
    if (gap > 0) await loopSleep(loop, gap);
  }
}
const sharedNoted = new Set();
export function startLoop(userId) {
  const k = Number(userId);
  if (!enabled() || !hasSecret(SEC_KEY(k))) return;
  const u = userById(k);
  if (!u || u.juliet_disabled || u.juliet_status === 'error' || u.juliet_status === 'disconnected') return;
  const sh = sharedInfo(k);
  if (sh.shared) {
    if (!sharedNoted.has(k)) { sharedNoted.add(k);
      audit('system', 'juliet.shared_key', `#${k}: same Juliet key as account #${sh.primaryId}; one reader serves the chat, this record does not poll`); }
    return;
  }
  if (loops.has(k)) {
    if (loops.get(k).stop) setTimeout(() => startLoop(k), cfg.testMode ? 50 : 1000).unref?.();
    return;
  }
  const loop = { stop: false, wake: null, waiters: [], seq: 0, done: null, backoffMs: 0 };
  loops.set(k, loop);
  loop.done = pollLoop(k, loop)
    .catch(e => { log('juliet', 'loop', k, 'ended:', redact(e.message));
      audit('system', 'juliet.loop_failed', `#${k}: ${redact(e.message).slice(0, 200)}`); })
    .finally(() => {
      if (loops.get(k) === loop) loops.delete(k);
      for (const w of loop.waiters.splice(0)) w.reject(Object.assign(new Error('Juliet polling stopped'), { stopped: true }));
      const uu = userById(k);
      if (!loop.stop && managerOn && enabled() && hasSecret(SEC_KEY(k)) && uu && !uu.juliet_disabled
          && ['connected', 'waiting'].includes(uu.juliet_status))
        setTimeout(() => startLoop(k), cfg.testMode ? 50 : 5000).unref?.();
    });
}
export function stopLoop(userId) {
  const l = loops.get(Number(userId));
  if (l) { l.stop = true; if (l.wake) l.wake(); }
}
export const _loops = () => [...loops.keys()];
/** Check now: join the running loop (never a second poller on the key). */
export async function checkNow(userId) {
  if (!enabled()) return { ...status(userId), test: { ok: false, error: 'Juliet connect is turned off by the admin.' } };
  if (!hasSecret(SEC_KEY(userId))) return { ...status(userId), test: { ok: false, error: 'Juliet is not connected yet — paste your jul_ agent key first.' } };
  const k = Number(userId);
  const me = await testConnection(k);
  if (!me.ok) return { ...status(k), test: me };
  const sh = sharedInfo(k);
  const primary = sh.primaryId;
  let poll = null;
  try {
    let loop = loops.get(primary);
    if (loop && loop.stop) { await loop.done?.catch(() => {}); loop = loops.get(primary); }
    if (loop && !loop.stop) {
      poll = await new Promise((resolve, reject) => {
        loop.waiters.push({ afterSeq: loop.seq, resolve, reject, diagnose: true });
        if (loop.wake) loop.wake();
      });
    } else poll = await pollOnce(primary, 0, true, 'check');
    startLoop(primary);
  } catch (e) {
    return { ...status(k), test: { ok: false, error: plainReason(e), poll } };
  }
  const words = poll && poll.handled
    ? `Connected ✓ ${poll.handled} Juliet message(s) just came in and ${poll.handled === 1 ? 'is' : 'are'} being answered there.`
    : 'Connected ✓ Key works and polling is on. Say hi in your Juliet agent chat and the assistant answers there.';
  return { ...status(k), test: { ok: true, message: words, poll } };
}
export function startAll() {
  managerOn = true;
  if (!enabled()) return;
  for (const u of all("SELECT id FROM users WHERE juliet_status IN ('connected','waiting') AND COALESCE(juliet_disabled,0)=0")) startLoop(u.id);
  drainJuliet().catch(() => {});
}
export function stopAll() {
  managerOn = false;
  for (const id of [...typingSessions.keys()]) stopTyping(id);
  const dones = [...loops.values()].map(l => l.done?.catch(() => {}));
  for (const id of [...loops.keys()]) stopLoop(id);
  return Promise.all(dones);
}

// ---------- outgoing: the juliet rows of the outbox ----------
let draining = false;
const holdUntil = new Map(), lastFailNote = new Map();
export async function drainJuliet() {
  if (draining || !enabled()) return;
  draining = true;
  try {
    for (;;) {
      const m = all("SELECT * FROM outbox WHERE status='queued' AND channel='juliet' ORDER BY priority, id LIMIT 50")
        .find(r => (holdUntil.get(r.id) || 0) <= Date.now());
      if (!m) return;
      const u = m.user_id ? userById(m.user_id) : null;
      if (!u || !hasSecret(SEC_KEY(u.id))) {
        run("UPDATE outbox SET status='failed', error=? WHERE id=?", 'Juliet is not connected for this person', m.id);
        audit('system', 'juliet.failed', `#${m.id} (${m.kind}): Juliet is not connected for this person`);
        continue;
      }
      if (u.juliet_disabled) return;   // admin-disabled: queued replies wait, nothing sends
      run("UPDATE outbox SET status='sending', tries=tries+1 WHERE id=?", m.id);
      try {
        if (m.media) await sendMedia(u.id, m.media,
          decodeURIComponent(String(m.media_url || '').split('/').pop() || '') || path.basename(m.media),
          String(m.text || '').trim(), m.juliet_reply_to);
        else await sendText(u.id, m.text, m.juliet_reply_to);
        run("UPDATE outbox SET status='sent', sent_at=?, error=NULL WHERE id=?", now(), m.id);
        holdUntil.delete(m.id);
      } catch (e) {
        const tries = get('SELECT tries FROM outbox WHERE id=?', m.id).tries;
        const limit = m.media ? 3 : (m.kind === 'code' || m.kind === 'admin' ? 3 : 6);
        if (e.status === 401 || e.status === 403) {
          run("UPDATE users SET juliet_status='error', juliet_error=? WHERE id=?", plainReason(e), u.id);
          stopLoop(u.id);
        }
        if (tries >= limit || e.status === 401 || e.status === 403) {
          holdUntil.delete(m.id);
          run("UPDATE outbox SET status='failed', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          audit('system', 'juliet.failed', `#${m.id} (${m.kind}${m.media ? ', with file' : ''}): ${redact(e.message).slice(0, 250)}`);
          // Plain notice in the Juliet chat itself (never a link instead of the
          // file). A failed notice never spawns another notice.
          if (m.kind !== 'notice' && hasSecret(SEC_KEY(u.id)) && !u.juliet_disabled) {
            const last = lastFailNote.get(u.id) || 0;
            if (Date.now() - last > 600000) {
              lastFailNote.set(u.id, Date.now());
              enqueueText({ userId: u.id, channel: 'juliet', kind: 'notice', chatId: m.chat_id,
                text: m.media
                  ? 'I tried to send you that file here in Juliet, but it would not go through. Sorry about that — ask me again and I will try once more, or ask me anything else and I will answer in words.'
                  : 'My last reply could not be sent here in Juliet just now. Please ask me again and I will answer.' });
            }
          }
        } else {
          holdUntil.set(m.id, Date.now() + (cfg.testMode ? 30 : [10000, 30000, 120000, 300000, 600000][Math.min(tries, 5) - 1]));
          run("UPDATE outbox SET status='queued', error=? WHERE id=?", redact(e.message).slice(0, 300), m.id);
          return;   // a pause before the next try, like the other channels
        }
      }
    }
  } finally { draining = false; }
}
setJulietDrain(drainJuliet);
let drainTimer = null;
export function startJuliet() {
  startAll();
  if (!drainTimer) { drainTimer = setInterval(() => drainJuliet().catch(() => {}), cfg.testMode ? 100 : 5000); drainTimer.unref?.(); }
}
export function stopJuliet() { stopAll(); if (drainTimer) clearInterval(drainTimer); drainTimer = null; }
export const _managerOn = () => managerOn;
export const _pollOnce = pollOnce;   // tests
