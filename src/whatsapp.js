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
//   - 1.1.34 INBOUND (FLS live on 1.1.33: token works, hi never arrives): WhatsApp loops
//     started only after the Google Messages channel finished starting, so a slow/hung
//     browser launch left WhatsApp with no poller at all. Fixed (pollers start first);
//     Test/Check write a whatsapp.poll_result Activity line. But 1.1.34 ALSO changed the
//     first poll to OMIT offset — that was wrong (see 1.1.35).
//   - 1.1.35 LIVE EVIDENCE (FLS Activity, 2026-12-14 03:13 IST, on 1.1.34):
//     "whatsapp.poll_result #7: HTTP 204, 0 message(s), ..., offset (none) -> (none),
//     recipient not known yet" — same after reread. Token authenticates; Meta returns no
//     updates for an omit-offset poll. whagent docs (receiving): offset omitted resolves
//     to the HEAD at request time (new traffic only; a loop of offset-less polls can miss
//     whatever arrived between polls, and a 204 carries no next_offset to advance with),
//     while offset=0 replays everything retained (30 days). nanobot + mistermorph also
//     start at offset=0. So: first/re-read polls send offset=0 explicitly, then only
//     Meta-issued next_offset cursors. Pairing check holds a long-poll while the person
//     says hi; updates envelopes carry agent_id (shown masked — which agent a token is).
//     No identity endpoint exists in the manual/SDKs (only /updates, /messages,
//     /statuses, /media) — agent_id on a 200 updates answer is the only identity signal.
//   - 1.1.36 LIVE EVIDENCE (FLS Activity, 2026-12-14 03:35 IST, on 1.1.35):
//     "HTTP 200, 0 message(s), keys [object,entry,next_offset], offset 0 -> 12" — the
//     REAL /updates envelope is webhook-style {object, entry:[{id, changes:[{field,
//     value:{messaging_product, metadata, contacts, messages, statuses}}]}],
//     next_offset} (whagent models docs show raw entry[0].changes[0].value.messages).
//     Our parser only looked for top-level messages, parsed 0, and advanced the
//     offset past his retained hi's. Fixed: walk entry/changes/value (plus defensive
//     variants), and NEVER advance offset past unparsed/failed content.
//   - 1.1.37 LIVE EVIDENCE (FLS screenshot, 2026-12-14 12:11 IST, on 1.1.36): card
//     "Stopped: another program is already reading this agent" — polling hit HTTP 409
//     and the loop died permanently (409 was fatal, supervisor/boot never restarted a
//     conflict row). Races found by audit: (a) update/restart overlap — the old
//     process's held long-poll still holds the token when the new process polls;
//     (b) a direct pair/test poll after a loop exit racing a scheduled startLoop
//     retry; (c) the same token saved on two user records = two poll loops. Fixed:
//     one in-flight /updates per token guaranteed by a token-hash mutex across every
//     entry point, same-token records share one primary poller, and 409 self-heals
//     with backoff (30s doubling to 5min) + automatic retry — never a permanent stop,
//     never blaming the person (he has no other program).
import fs from 'node:fs';
import crypto from 'node:crypto';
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
// 1.1.37: one poller per TOKEN, not per user record. The same token can be saved on
// two records (FLS testing, a re-created account); two loops on it 409 each other.
// The lowest user id holding a token is its primary poller; other records share it.
const tokenHash = (tok) => tok ? crypto.createHash('sha256').update(String(tok)).digest('hex') : null;
function tokenOwners() {   // hash -> [userIds] for everyone with a saved token
  const byHash = new Map();
  for (const u of all("SELECT id FROM users WHERE whatsapp_status IN ('connected','waiting','conflict') ORDER BY id")) {
    const h = tokenHash(secret(SEC(u.id)));
    if (!h) continue;
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(Number(u.id));
  }
  return byHash;
}
function sharedInfo(userId) {
  const k = Number(userId);
  const h = tokenHash(secret(SEC(k)));
  if (!h) return { primaryId: k, shared: false, owners: [k] };
  const owners = tokenOwners().get(h) || [k];
  return { primaryId: owners[0], shared: owners.length > 1 && owners[0] !== k, owners };
}
/** Copy what the primary poller learned onto a same-token record, so its card and
 *  sends tell the same truth without it ever polling itself. */
function syncFromPrimary(userId) {
  const { primaryId, shared } = sharedInfo(userId);
  if (!shared) return false;
  const p = userById(primaryId), u = userById(userId);
  if (!p || !u) return false;
  run(`UPDATE users SET whatsapp_recipient=?, whatsapp_agent_id=?, whatsapp_offset=?,
       whatsapp_last_poll_at=?, whatsapp_last_message_at=?,
       whatsapp_status=CASE WHEN whatsapp_status IN ('waiting','connected','conflict') THEN ? ELSE whatsapp_status END
       WHERE id=?`,
    p.whatsapp_recipient, p.whatsapp_agent_id, p.whatsapp_offset,
    p.whatsapp_last_poll_at, p.whatsapp_last_message_at,
    p.whatsapp_status === 'conflict' ? 'conflict' : (validRecipient(p.whatsapp_recipient) ? 'connected' : 'waiting'),
    Number(userId));
  return true;
}
// 1.1.37: 409 backoff state per user (in memory; a restart simply retries sooner).
const conflictState = new Map();   // userId -> { count, retryAt, backoffMs }
const busyWords = (retrySec) => 'WhatsApp is busy — another reader is finishing (WhatsApp allows only one reader). '
  + (retrySec > 0 ? `Retrying automatically in ${retrySec}s.` : 'Retrying automatically.');
function conflictRetrySec(userId) {
  const c = conflictState.get(Number(userId));
  return c ? Math.max(0, Math.ceil((c.retryAt - Date.now()) / 1000)) : 0;
}
/** What a page may see: status only, never the token (and never the recipient id). */
export function status(userId) {
  const u = userById(userId);
  const connected = !!(u && hasSecret(SEC(userId)));
  const shared = connected ? sharedInfo(userId) : { shared: false };
  return { enabled: enabled(), connected,
    state: !enabled() ? 'off' : !connected ? 'disconnected' : stateOf(u),
    waiting: connected && stateOf(u) === 'waiting',
    busy: connected && stateOf(u) === 'conflict',
    retry_in_seconds: connected && stateOf(u) === 'conflict' ? conflictRetrySec(userId) : 0,
    shared_token: !!shared.shared,
    error: (u && u.whatsapp_error) || '', connected_at: (u && u.whatsapp_connected_at) || null,
    agent_label: u && u.whatsapp_agent_id ? 'agent …' + String(u.whatsapp_agent_id).slice(-4) : null,   // 1.1.35 masked identity
    pair_seconds: cfg.whatsappPairSeconds,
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
  const oldOwners = sharedInfo(userId).owners;   // replacing a token can free another record to become primary
  setSecret(SEC(userId), tok); rememberSecret(tok);
  stopLoop(Number(userId));   // a replaced token must not leave the old poller racing the test poll
  // 1.1.35: first poll sends offset=0 — replays everything WhatsApp retained (30 days).
  // Omitting offset means "head/new only" and a 204 gives no cursor to advance with
  // (whagent receiving docs; FLS live 204-forever on 1.1.34 proved it).
  // 1.1.33: state starts 'waiting' — no recipient is known until an inbound message teaches it.
  run("UPDATE users SET whatsapp_status='waiting', whatsapp_offset='0', whatsapp_recipient=NULL, whatsapp_agent_id=NULL, whatsapp_hi_sent_at=NULL, whatsapp_icon_sent_at=NULL, whatsapp_last_message_at=NULL, whatsapp_connected_at=?, whatsapp_error=NULL WHERE id=?", now(), Number(userId));
  audit('user#' + userId, 'whatsapp.connected', 'WhatsApp agent token saved (sealed); waiting for the first message in the agent chat');
  // 1.1.30 (FLS): test it right away so a token that does not work says so here instead
  // of silently never answering. 1.1.33: the test POLLS first (validates the token and
  // processes retained messages, learning the recipient); the confirmation message is
  // sent only when a recipient is actually known — never a doomed guess.
  const test = await testConnection(Number(userId));
  startLoop(Number(userId));
  for (const id of oldOwners) if (id !== Number(userId)) startLoop(id);
  drainWhatsapp().catch(() => {});
  return { ...status(userId), test };
}
/** Start polling again with the token already saved (e.g. after a 409 conflict is cleared). */
export async function resume(userId) { return checkNow(userId, 'resume'); }
/** 1.1.34 Check now: poll immediately (coordinated, never a second poller), report
 *  counts in plain words, and write the whatsapp.poll_result diagnosis line. */
export async function checkNow(userId, entry = 'check') {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  if (!hasSecret(SEC(userId))) throw Object.assign(new Error('WhatsApp is not connected yet — paste your agent token first.'), { status: 409 });
  const k = Number(userId);
  run("UPDATE users SET whatsapp_error=NULL WHERE id=? AND whatsapp_status='error'", k);
  try {
    const r = await pollNow(k, true, null, entry);
    startLoop(k);
    const n = r ? (r.received || 0) : 0;
    const message = n ? `Checked \u2713 ${n} new WhatsApp message${n === 1 ? '' : 's'} received.`
      : 'Checked \u2713 0 new messages. Say hi in your WhatsApp agent chat, then press Check now again.';
    return { ...status(k), test: { ok: true, waiting: !recipientOf(k), message, poll: r } };
  } catch (e) {
    startLoop(k);   // 1.1.37: even on 409 the loop keeps retrying by itself
    if (e.conflict) return { ...status(k), test: { ok: true, busy: true, waiting: !recipientOf(k), message: busyWords(conflictRetrySec(k)) } };
    return { ...status(k), test: { ok: false, error: plainReason(e, k) } };
  }
}
/** 1.1.35 Pairing check: hold a long-poll open (coordinated single poller) while the
 *  person says hi in the agent chat. A message landing in the window is handled by the
 *  normal pipeline (recipient learned + answered) and pairing reports Connected ✓.
 *  A whole window of 204 means this token's stream has no message from that chat —
 *  most likely the token belongs to a different agent than the chat being messaged. */
export const PAIR_EMPTY_WORDS = 'WhatsApp returned no messages for this token. Most likely the token is from a different agent than the chat you are messaging — in WhatsApp open the SAME agent chat, tap Chat info, then View API key, copy it fresh and paste it here.';
export async function pairNow(userId) {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  if (!hasSecret(SEC(userId))) throw Object.assign(new Error('WhatsApp is not connected yet — paste your agent token first.'), { status: 409 });
  const k = Number(userId);
  if (recipientOf(k)) return { ...status(k), test: await testConnection(k) };
  run("UPDATE users SET whatsapp_error=NULL WHERE id=? AND whatsapp_status='error'", k);
  audit('user#' + k, 'whatsapp.pair_start', `pairing window open (${cfg.whatsappPairSeconds}s held long-poll); waiting for a hi in the agent chat`);
  const deadline = Date.now() + cfg.whatsappPairSeconds * 1000;
  let poll = null;
  try {
    for (;;) {
      const remain = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      poll = await pollNow(k, true, remain, 'pair');
      startLoop(k);
      if (recipientOf(k)) break;
      if (Date.now() >= deadline) break;
      // a 204 returned early (instant empty): keep holding until the window ends
      if (poll && poll.status !== 204 && (poll.received || 0) > 0) break;
    }
  } catch (e) {
    startLoop(k);
    if (e.conflict) return { ...status(k), test: { ok: true, busy: true, waiting: true, paired: false, message: busyWords(conflictRetrySec(k)) } };
    return { ...status(k), test: { ok: false, error: plainReason(e, k) } };
  }
  if (recipientOf(k)) {
    audit('system', 'whatsapp.pair_ok', `#${k}: message received during pairing; connected`);
    return { ...status(k), test: { ok: true, paired: true, message: 'Connected ✓ Your message arrived and the assistant answered in your WhatsApp agent chat.', poll } };
  }
  audit('system', 'whatsapp.pair_empty', `#${k}: pairing window ended with no WhatsApp message for this token (204); token/chat mismatch is the likely cause`);
  return { ...status(k), test: { ok: true, waiting: true, paired: false, message: PAIR_EMPTY_WORDS, poll } };
}
/** 1.1.34 Re-read retained: reset cursor to offset=0 (replays the 30-day buffer;
 *  1.1.35 — omit-offset meant new-only, so re-read never saw retained messages).
 *  Router dedupe prevents double answers. */
export async function reread(userId) {
  if (!enabled()) throw Object.assign(new Error('WhatsApp connect is turned off by the admin.'), { status: 403 });
  if (!hasSecret(SEC(userId))) throw Object.assign(new Error('WhatsApp is not connected yet — paste your agent token first.'), { status: 409 });
  const k = Number(userId);
  const known = validRecipient((userById(k) || {}).whatsapp_recipient);
  run("UPDATE users SET whatsapp_status=?, whatsapp_offset='0', whatsapp_error=NULL WHERE id=?",
    known ? 'connected' : 'waiting', k);
  audit('user#' + k, 'whatsapp.reread', 're-reading retained WhatsApp messages from the start (offset=0 replay; duplicates de-duped)');
  return checkNow(k, 'reread');
}
export function disconnect(userId, actor = null) {
  const owners = sharedInfo(userId).owners;
  stopTyping(Number(userId));
  stopLoop(Number(userId));
  setSecret(SEC(userId), '');
  run("UPDATE users SET whatsapp_status='disconnected', whatsapp_offset=NULL, whatsapp_recipient=NULL, whatsapp_agent_id=NULL, whatsapp_hi_sent_at=NULL, whatsapp_icon_sent_at=NULL, whatsapp_error=NULL WHERE id=?", Number(userId));
  audit(actor || ('user#' + userId), 'whatsapp.disconnected', 'WhatsApp agent token removed from this server');
  for (const id of owners) if (id !== Number(userId)) startLoop(id);   // next same-token record becomes primary
  return status(userId);
}
whenRemoved((uid) => { stopLoop(Number(uid)); setSecret(SEC(uid), ''); });
const WAITING_WORDS = 'Token works \u2713 \u2014 now say hi in your WhatsApp agent chat and the assistant will answer there.';
const plainReason = (e, userId = 0) => e.status === 401 || e.status === 403
  ? 'WhatsApp refused the token (' + e.status + '). Create a new agent token in WhatsApp and paste it here again.'
  : e.conflict ? busyWords(conflictRetrySec(userId))
  : 'WhatsApp could not be reached: ' + redact(e.message);   // full plain reason on the card, never truncated
/** 1.1.40 (FLS): on first WhatsApp contact, offer the site icon to save in contacts.
 *  Research: Agent Platform documented sends are text/media only (image/video/audio/
 *  document/sticker) — no contacts/vCard send type in the manual/SDKs — so the icon
 *  goes as an image FILE (never a link) with a plain offer caption. Once per connect,
 *  admin switch whatsapp_contact_icon (default on). Failure never blocks the hi/answer. */
export async function offerContactIcon(userId) {
  const k = Number(userId);
  try {
    if (setting('whatsapp_contact_icon') === '0') return false;
    const u = userById(k);
    if (!u || u.whatsapp_icon_sent_at || !recipientOf(k) || sharedInfo(k).shared) return false;
    const name = setting('assistant_name') || 'Message Assistant';
    const icon = new URL('../public/icon-512.png', import.meta.url).pathname;
    await sendMedia(k, icon, 'message-assistant-icon.png',
      `Save me in your contacts \u{1F4C7} This is my picture — tap it and save it as the contact picture for ${name}, so you recognize me here. Talk to me in this chat any time.`);
    run('UPDATE users SET whatsapp_icon_sent_at=? WHERE id=?', now(), k);
    audit('system', 'whatsapp.contact_icon_sent', `#${k}: contact-icon offer sent (image file, once per connect)`);
    return true;
  } catch (e) {
    audit('system', 'whatsapp.contact_icon_failed', `#${k}: ${redact(e.message).slice(0, 160)}`);
    return false;
  }
}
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
  let poll = null;
  try {
    poll = await pollNow(k, true, null, 'test');   // joins the loop / token mutex — never a second poller
    startLoop(k);   // a test after an error/conflict restarts polling too (1.1.34: even if boot order delayed the manager)
  } catch (e) {
    startLoop(k);
    if (e.conflict) {   // 1.1.37: busy is not failure — the loop retries by itself
      audit('system', 'whatsapp.test_busy', `#${k}: WhatsApp busy (409); automatic retry in ${conflictRetrySec(k)}s`);
      return { ok: true, busy: true, waiting: !recipientOf(k), message: busyWords(conflictRetrySec(k)) };
    }
    const reason = plainReason(e, k);
    run("UPDATE users SET whatsapp_status='error', whatsapp_error=? WHERE id=? AND whatsapp_status<>'conflict'", reason, k);
    audit('system', 'whatsapp.test_failed', `#${k}: ${redact(e.message).slice(0, 200)}`);
    return { ok: false, error: reason };
  }
  if (!validRecipient((userById(k) || {}).whatsapp_recipient)) {
    run("UPDATE users SET whatsapp_status='waiting', whatsapp_error=NULL WHERE id=? AND whatsapp_status<>'conflict'", k);
    audit('system', 'whatsapp.test_waiting', `#${k}: token works; no WhatsApp message received yet — waiting for the first hi in the agent chat`);
    return { ok: true, waiting: true, message: WAITING_WORDS, poll };
  }
  if (sharedInfo(k).shared) {   // same token as another record: primary already greeted; don't double-send
    run("UPDATE users SET whatsapp_status='connected', whatsapp_error=NULL WHERE id=? AND whatsapp_status<>'conflict'", k);
    return { ok: true, shared: true, message: 'Connected \u2713 This token is shared with another account here; one reader serves both.', poll };
  }
  if ((userById(k) || {}).whatsapp_hi_sent_at) {   // 1.1.37: hi already sent for this connect — never twice
    await offerContactIcon(k);   // 1.1.40: icon offer once, even if hi went in an earlier version
    run("UPDATE users SET whatsapp_status='connected', whatsapp_error=NULL WHERE id=? AND whatsapp_status<>'conflict'", k);
    return { ok: true, message: 'Connected \u2713 Talk in your WhatsApp agent chat — the assistant answers there.', poll };
  }
  try {
    await sendText(k, 'Hi! Connected \u2713 This is your Message-Assistant. Talk to me here and I will answer on WhatsApp.');
    run('UPDATE users SET whatsapp_hi_sent_at=? WHERE id=?', now(), k);
    await offerContactIcon(k);   // 1.1.40: first message offers the contact icon
    run("UPDATE users SET whatsapp_status='connected', whatsapp_error=NULL WHERE id=? AND whatsapp_status<>'conflict'", k);
    audit('system', 'whatsapp.test_ok', `#${k}: confirmation message accepted by WhatsApp`);
    return { ok: true, message: 'Connected \u2713 Hi sent to your WhatsApp agent chat.', poll };
  } catch (e) {
    if (e.noRecipient) {   // recipient was cleared under us (id changed) — waiting, not error
      audit('system', 'whatsapp.test_waiting', `#${k}: token works; recipient not known yet — waiting for the first hi`);
      return { ok: true, waiting: true, message: WAITING_WORDS };
    }
    const reason = plainReason(e, k);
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
function learnRecipientFromPayload(userId, json, list, extra = []) {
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
                     ...(Array.isArray(extra) ? extra : []),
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
      stopTyping(k);   // 1.1.37: reply landed — typing indicator ends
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
  stopTyping(userId);
  run('UPDATE users SET whatsapp_last_sent_at=? WHERE id=?', now(), Number(userId));
}
async function markRead(userId, messageId) {
  if (!messageId) return;
  try { await pace(statusTimes, Number(userId));
    await api(userId, 'POST', '/statuses', { messaging_product: 'whatsapp', status: 'read', message_id: messageId }, 15000);   // 1.1.31: Cloud-API style, defensively aligned
  } catch (e) { audit('system', 'whatsapp.status_failed', `#${userId}: ${redact(e.message).slice(0, 160)}`); }
}
// 1.1.37 (FLS): show "typing…" in the agent chat while the brain/media works, so he
// knows it is working. Documented shape (manual/SDK): POST /statuses
// {messaging_product, message_id, status:'read', typing_indicator:{type:'text'}};
// typing dies after ~25s, so refresh while still working (paced under 12/min).
// Stops when the reply is sent. A typing failure NEVER blocks the reply.
const typingSessions = new Map();   // userId -> { messageId, timer, startedAt, failed }
async function sendTyping(userId, messageId) {
  await pace(statusTimes, Number(userId));
  await api(userId, 'POST', '/statuses',
    { messaging_product: 'whatsapp', message_id: messageId, status: 'read', typing_indicator: { type: 'text' } }, 15000);
}
export function startTyping(userId, messageId) {
  const k = Number(userId);
  if (!messageId || !hasSecret(SEC(k))) return;
  stopTyping(k);
  const sess = { messageId, timer: null, startedAt: Date.now(), failed: false };
  typingSessions.set(k, sess);
  const tick = async () => {
    if (typingSessions.get(k) !== sess) return;
    if (Date.now() - sess.startedAt > cfg.whatsappTypingMaxMs) { stopTyping(k); return; }
    try { await sendTyping(k, sess.messageId); }
    catch (e) {
      if (!sess.failed) { sess.failed = true;
        audit('system', 'whatsapp.typing_failed', `#${k}: ${redact(e.message).slice(0, 160)} (reply unaffected)`); }
    }
    if (typingSessions.get(k) === sess) {
      sess.timer = setTimeout(tick, cfg.whatsappTypingRefreshMs);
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
  // 1.1.35: 1.1.34's omit-offset polls meant "new only" and a 204 gives no cursor, so
  // waiting rows can sit at offset NULL polling empty forever (FLS live). Reset them
  // to offset=0 once so the retained buffer (his hi) is actually replayed.
  if (setting('whatsapp_offset_fix_1135') !== '1') {
    setSetting('whatsapp_offset_fix_1135', '1');
    const n = run("UPDATE users SET whatsapp_offset='0' WHERE whatsapp_offset IS NULL AND whatsapp_status IN ('connected','waiting')").changes;
    if (n) audit('system', 'whatsapp.replay', `reset ${n} person(s) to offset=0; re-reading retained WhatsApp messages (1.1.35)`);
  }
  // 1.1.36: pre-fix polls advanced offset past entry-envelope messages they never
  // parsed (FLS live offset 0 -> 12 with 0 handled). Reset once so retained updates
  // are re-read with the real parser; router dedupe prevents double answers.
  if (setting('whatsapp_envelope_fix_1136') !== '1') {
    setSetting('whatsapp_envelope_fix_1136', '1');
    const n = run("UPDATE users SET whatsapp_offset='0' WHERE whatsapp_status IN ('connected','waiting')").changes;
    if (n) audit('system', 'whatsapp.replay', `reset ${n} person(s) to offset=0; re-reading retained WhatsApp messages with the entry-envelope parser (1.1.36)`);
  }
  // 1.1.37: rows left 'conflict' by the old fatal-409 behaviour self-heal on boot:
  // back to waiting/connected, offset re-read once (dedupe protects), loop restarted.
  if (setting('whatsapp_conflict_fix_1137') !== '1') {
    setSetting('whatsapp_conflict_fix_1137', '1');
    const n = run(`UPDATE users SET whatsapp_offset='0', whatsapp_error=NULL,
      whatsapp_status=CASE WHEN whatsapp_recipient LIKE 'user:%' THEN 'connected' ELSE 'waiting' END
      WHERE whatsapp_status='conflict'`).changes;
    if (n) audit('system', 'whatsapp.replay', `revived ${n} person(s) stuck on WhatsApp conflict; polling retries automatically now (1.1.37)`);
  }
  for (const u of all("SELECT id FROM users WHERE whatsapp_status IN ('connected','waiting','conflict')")) startLoop(u.id);
  drainWhatsapp().catch(() => {});
}
export function stopAll() { managerOn = false; for (const id of [...typingSessions.keys()]) stopTyping(id);
  const dones = [...loops.values()].map(l => l.done?.catch(() => {}));
  for (const id of [...loops.keys()]) stopLoop(id);
  return Promise.all(dones);   // callers may await a clean handover; the token mutex + 409 backoff cover overlap regardless
}
const sharedNoted = new Set();
export function startLoop(userId) {
  const k = Number(userId);
  if (!enabled() || !hasSecret(SEC(k))) return;
  const sh = sharedInfo(k);
  if (sh.shared) {   // 1.1.37: same token on another record — primary polls, this one shares
    syncFromPrimary(k);
    if (!sharedNoted.has(k)) { sharedNoted.add(k);
      audit('system', 'whatsapp.shared_token', `#${k}: same WhatsApp token as account #${sh.primaryId}; one reader serves both, this record does not poll`); }
    return;
  }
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
      // supervisor: a loop that ended by itself starts again (never after a deliberate stop
      // or a refused token; 1.1.37 a 409 conflict also restarts — it backs off inside)
      const u = userById(k);
      if (!loop.stop && managerOn && enabled() && hasSecret(SEC(k)) && u && ['connected', 'waiting', 'conflict'].includes(u.whatsapp_status))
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
/** 1.1.37 token mutex: ONE in-flight GET /updates per token across every entry
 *  point (loop, pair, test, check, reread, resume) and every user record sharing
 *  the token. Callers queue FIFO behind the current poll instead of racing it —
 *  Meta 409s a second concurrent reader, and our own races were a real source. */
const tokenLocks = new Map();   // hash -> { tail, inFlight, queued }
function lockOf(userId) {
  const h = tokenHash(secret(SEC(userId)));
  if (!h) return null;
  if (!tokenLocks.has(h)) tokenLocks.set(h, { tail: Promise.resolve(), inFlight: 0, queued: 0 });
  return tokenLocks.get(h);
}
async function withTokenLock(userId, fn) {
  const lock = lockOf(userId);
  if (!lock) return fn({ inFlight: 1, queued: 0 });
  lock.queued++;
  let release;
  const mine = new Promise(r => { release = r; });
  const prev = lock.tail;
  lock.tail = prev.then(() => mine);
  await prev.catch(() => {});
  lock.queued--; lock.inFlight++;
  try { return await fn(lock); }
  finally { lock.inFlight--; release(); }
}
export const _tokenLockStats = (userId) => { const l = lockOf(userId); return l ? { inFlight: l.inFlight, queued: l.queued } : { inFlight: 0, queued: 0 }; };
/** Poll /updates NOW (Test connection / token save / pairing), coordinated with the
 *  loop so we never become a second poller on the token (Meta 409s that). Resolves
 *  after a poll that started after this call, retained messages processed normally.
 *  A same-token secondary record joins the primary's poll and syncs from it. */
async function pollNow(userId, diagnose = false, timeoutSec = null, entry = 'check') {
  const k = Number(userId);
  const sh = sharedInfo(k);
  if (sh.shared) {
    const r = await pollNow(sh.primaryId, diagnose, timeoutSec, entry);
    syncFromPrimary(k);
    return r;
  }
  let loop = loops.get(k);
  if (loop && loop.stop) { await loop.done?.catch(() => {}); loop = loops.get(k); }
  if (loop && !loop.stop)
    return new Promise((resolve, reject) => {
      loop.waiters.push({ afterSeq: loop.seq, resolve, reject, diagnose, timeoutSec, entry });
      if (timeoutSec === null) loop.quick = true;   // instant check; pairing asks for a held poll instead
      if (loop.wake) loop.wake();
    });
  return pollOnce(k, timeoutSec === null ? 0 : timeoutSec, diagnose, entry);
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
    : typeof u.message === 'string' ? u.message
    // webhook-style non-text types, rendered as plain words for the brain
    : (m.location && typeof m.location === 'object')
      ? ['[location]', m.location.name, m.location.address,
         (m.location.latitude !== undefined && m.location.longitude !== undefined)
           ? m.location.latitude + ',' + m.location.longitude : ''].filter(Boolean).join(' ')
    : (m.interactive && typeof m.interactive === 'object')
      ? String(m.interactive.button_reply?.title || m.interactive.list_reply?.title || m.interactive.nfm_reply?.body || '')
    : (m.button && typeof m.button === 'object') ? String(m.button.text || m.button.payload || '')
    : Array.isArray(m.contacts) && m.contacts.length
      ? '[contact] ' + m.contacts.map(c => c?.name?.formatted_name || c?.name?.first_name || '').filter(Boolean).join(', ')
    : (m.order && typeof m.order === 'object') ? '[order] ' + String(m.order.text || '')
    : '';
  const caption = String((mediaObj && mediaObj.caption) || '');
  const mediaId = (mediaObj && mediaObj.id) || u.media_id || m.media_id || u.mediaId || m.mediaId || u.attachment?.id || null;
  if (!text && !caption && !mediaId) return null;            // a receipt / status / typing note
  return { id: String(m.id || u.id || m.message_id || u.message_id || ''),
    from: String(m.from || u.from || m.sender || u.sender || ''), type,
    text: String(text || caption || ''),
    mediaId: mediaId ? String(mediaId) : null,
    mime: String((mediaObj && (mediaObj.mime_type || mediaObj.mime)) || u.mime_type || m.mime_type || ''),
    name: String((mediaObj && (mediaObj.filename || mediaObj.name)) || u.filename || m.filename || ''),
    timestamp: m.timestamp || u.timestamp || null };
}
/** Items we knowingly skip (offset may advance past them): reactions (receive-only),
 *  the agent's own messages echoed back, and pure status/receipt objects. Anything
 *  else parseUpdate cannot read is UNPARSED and must hold the offset (1.1.36). */
export function isKnownSkip(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const m = (raw.message && typeof raw.message === 'object') ? raw.message : raw;
  const type = String(m.type || raw.type || '').toLowerCase();
  if (type === 'reaction' || m.reaction || raw.reaction) return true;
  const from = String(m.from || raw.from || m.sender || raw.sender || '');
  if (/^agent:\d+$/.test(from)) return true;               // our own message, never answer ourselves
  if (!type && (m.status || raw.status) && (m.recipient_id || raw.recipient_id)) return true;   // a receipt
  return false;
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
  // 1.1.37: job is persisted by handleIncoming; now show read + typing while the
  // brain/media works (typing status carries the read tick). Duplicate/known-skip
  // actions get a plain read tick, no typing.
  if (upd.id) {
    if (r && r.action === 'run') startTyping(userId, upd.id);
    else await markRead(userId, upd.id);
  }
  return r;
}
const lastPollError = new Map();
/** One /updates poll: process the batch through the normal pipeline (learning the
 *  recipient, answering retained messages), advance the offset only after handling.
 *  Throws on refusal; conflict/token-refused also set their honest states. */
const maskOffset = (v) => v === null || v === undefined || v === '' ? '(none)'
  : String(v).length > 12 ? String(v).slice(0, 4) + '…' + String(v).slice(-4) : String(v);
/** REAL envelope (FLS live 2026-12-14 + whagent models docs): webhook-style
 *  {object, entry:[{id, changes:[{field, value:{messaging_product, metadata,
 *  contacts, messages, statuses, errors}}]}], next_offset}. Defensive variants also
 *  parse: entry[].value, entry[].messages/statuses/contacts, and the older top-level
 *  {messages,statuses,next_offset} / data|result|value nesting / updates|events lists.
 *  Returns {list, statuses, contacts, next, keys, shape, recognized, agentId,
 *  entries, changes, unparsedStructure} — unparsedStructure > 0 means content was
 *  present that we could not read, and the offset must NOT advance past it. */
export function parseEnvelope(json) {
  const blank = { list: [], statuses: [], contacts: [], next: undefined, keys: [],
    shape: '', recognized: false, agentId: null, entries: 0, changes: 0, unparsedStructure: 0 };
  if (Array.isArray(json)) return { ...blank, list: json, keys: ['(array)'], recognized: true };
  if (!json || typeof json !== 'object') return blank;
  const keys = Object.keys(json).slice(0, 10);
  let agentId = json.agent_id ?? json.agentId ?? json.data?.agent_id ?? json.data?.agentId ?? null;
  const next = json.next_offset ?? json.nextOffset;
  const collect = (o, out) => {   // one value/root object -> messages/statuses/contacts
    let found = false;
    for (const k of ['messages', 'updates', 'events'])
      if (Array.isArray(o[k])) { out.list.push(...o[k]); found = true; }
    if (Array.isArray(o.statuses)) { out.statuses.push(...o.statuses); found = true; }
    if (Array.isArray(o.contacts)) { out.contacts.push(...o.contacts); found = true; }
    if (Array.isArray(o.errors) && o.errors.length) out.errors += o.errors.length;
    return found;
  };
  if (Array.isArray(json.entry)) {
    const out = { ...blank, keys, next, recognized: true, entries: json.entry.length, errors: 0 };
    const shapeParts = [];
    for (const entry of json.entry) {
      if (!entry || typeof entry !== 'object') { out.unparsedStructure++; continue; }
      if (agentId === null && entry.id !== undefined && entry.id !== null) agentId = entry.id;
      shapeParts.push('entry[' + Object.keys(entry).slice(0, 8).join(',') + ']');
      let touched = collect(entry, out);   // entry[].messages variant
      const changes = Array.isArray(entry.changes) ? entry.changes : null;
      if (changes) {
        out.changes += changes.length;
        for (const change of changes) {
          if (!change || typeof change !== 'object') { out.unparsedStructure++; continue; }
          shapeParts.push('change[' + Object.keys(change).slice(0, 8).join(',') + ']');
          const value = (change.value && typeof change.value === 'object') ? change.value : change;
          shapeParts.push('value[' + Object.keys(value).slice(0, 10).join(',') + ']');
          if (collect(value, out)) touched = true;
          else {
            // a change carrying only metadata/messaging_product is knowingly empty;
            // anything else unreadable holds the offset
            const meaningful = Object.keys(value).filter(k =>
              !['messaging_product', 'metadata', 'field', 'errors'].includes(k));
            if (meaningful.length) out.unparsedStructure++;
          }
        }
      } else if (entry.value && typeof entry.value === 'object') {
        out.changes++;
        shapeParts.push('value[' + Object.keys(entry.value).slice(0, 10).join(',') + ']');
        if (collect(entry.value, out)) touched = true;
      }
      if (!changes && !touched && Object.keys(entry).some(k => k !== 'id')) out.unparsedStructure++;
    }
    out.agentId = agentId;
    out.shape = [...new Set(shapeParts)].slice(0, 6).join(' ');
    if (out.errors) out.shape += ' errors:' + out.errors;
    return out;
  }
  const roots = [json, json.data, json.result, json.value].filter(o => o && typeof o === 'object' && !Array.isArray(o));
  for (const root of roots) {
    const out = { ...blank, keys, agentId, errors: 0 };
    if (collect(root, out)) {
      out.next = root.next_offset ?? root.nextOffset ?? root.offset ?? next;
      out.recognized = true;
      return out;
    }
  }
  if (next !== undefined && keys.every(k => ['object', 'next_offset', 'nextOffset', 'agent_id', 'agentId'].includes(k)))
    return { ...blank, keys, next, recognized: true, agentId };
  return { ...blank, keys, next, agentId,
    shape: 'top[' + keys.join(',') + ']', unparsedStructure: keys.length ? 1 : 0 };
}
async function pollOnce(userId, timeoutSec = cfg.whatsappPollSeconds, diagnose = false, entry = 'loop') {
  return withTokenLock(userId, (lock) => pollOnceInner(userId, timeoutSec, diagnose, entry, lock));
}
async function pollOnceInner(userId, timeoutSec = cfg.whatsappPollSeconds, diagnose = false, entry = 'loop', lock = { inFlight: 1, queued: 0 }) {
  const u = userById(userId);
  if (!u) throw Object.assign(new Error('WhatsApp is not connected'), { stopped: true });
  // 1.1.35: offset=0 replays retained; omitted offset = head/new-only and 204 gives no
  // cursor (whagent docs; FLS 204-forever live). Always send an offset: 0 first, then
  // only next_offset cursors Meta issued.
  const offset = (u.whatsapp_offset === null || u.whatsapp_offset === undefined || u.whatsapp_offset === '') ? '0' : String(u.whatsapp_offset);
  const q = new URLSearchParams({ offset, timeout: String(timeoutSec), limit: '50' });
  const diag = { status: 0, messages: 0, statuses: 0, contacts: 0, entries: 0, changes: 0,
    received: 0, handled: 0, duplicates: 0, skippedOld: 0, skippedKnown: 0, unparsed: 0, failed: 0,
    offsetHeld: false, keys: [], offsetBefore: maskOffset(offset), offsetAfter: maskOffset(offset),
    recipientKnown: !!recipientOf(userId), params: `offset=${offset} limit=50 timeout=${timeoutSec}` };
  const finish = () => {
    diag.recipientKnown = !!recipientOf(userId);
    if (diagnose) audit('system', 'whatsapp.poll_result',
      `#${userId}: HTTP ${diag.status}, ${diag.messages} message(s), ${diag.statuses} status(es)` +
      `${diag.entries ? `, ${diag.entries} entr${diag.entries === 1 ? 'y' : 'ies'}/${diag.changes} change(s)` : ''}` +
      `${diag.contacts ? ', ' + diag.contacts + ' contact(s)' : ''}, received ${diag.received}, handled ${diag.handled}` +
      `${diag.duplicates ? ', duplicates ' + diag.duplicates : ''}${diag.skippedOld ? ', old-skipped ' + diag.skippedOld : ''}` +
      `${diag.skippedKnown ? ', known-skipped ' + diag.skippedKnown : ''}${diag.unparsed ? ', unparsed ' + diag.unparsed : ''}` +
      `${diag.failed ? ', failed ' + diag.failed : ''}${diag.offsetHeld ? ', offset HELD (unread content)' : ''}` +
      `, keys [${diag.keys.join(',')}], offset ${diag.offsetBefore} -> ${diag.offsetAfter}, recipient ${diag.recipientKnown ? 'known' : 'not known yet'}, params ${diag.params}`);
    return { ok: true, ...diag };
  };
  let code, json;
  try {
    ({ status: code, json } = await api(userId, 'GET', '/updates?' + q.toString(), null, (timeoutSec + 15) * 1000));
  } catch (e) {
    diag.status = e.status || 0; diag.keys = ['(error)'];
    if (diagnose) audit('system', 'whatsapp.poll_result',
      `#${userId}: HTTP ${diag.status || 'network'}, poll failed (${redact(e.message).slice(0, 140)}), offset ${diag.offsetBefore}, recipient ${diag.recipientKnown ? 'known' : 'not known yet'}, params ${diag.params}`);
    if (e.conflict) {
      // 1.1.37: 409 self-heals. Another reader holds the token right now (often our
      // own previous process during an update, its long-poll still held). Back off
      // and retry automatically — never stop permanently, never blame the person.
      const prev = conflictState.get(Number(userId));
      const count = (prev ? prev.count : 0) + 1;
      const backoffMs = Math.min(cfg.whatsappConflictBackoffCapMs,
        cfg.whatsappConflictBackoffMs * 2 ** (count - 1));
      conflictState.set(Number(userId), { count, retryAt: Date.now() + backoffMs, backoffMs });
      e.retryMs = backoffMs;
      run("UPDATE users SET whatsapp_status='conflict', whatsapp_error=? WHERE id=?",
        busyWords(Math.ceil(backoffMs / 1000)), userId);
      audit('system', 'whatsapp.conflict',
        `#${userId}: WhatsApp answered 409 (another reader holds this agent); entry=${entry}, in-flight=${lock.inFlight}, queued=${lock.queued}; retrying automatically in ${Math.ceil(backoffMs / 1000)}s (try ${count}) — polling continues`);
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
  diag.status = code;
  run('UPDATE users SET whatsapp_last_poll_at=? WHERE id=?', now(), userId);
  if (code !== 204 && json) {
    const env = parseEnvelope(json);
    diag.messages = env.list.length; diag.statuses = env.statuses.length;
    diag.contacts = env.contacts.length; diag.entries = env.entries; diag.changes = env.changes;
    diag.keys = env.keys;
    if (!env.recognized || env.unparsedStructure)
      audit('system', 'whatsapp.unknown_shape',
        `#${userId}: updates answer keys [${env.keys.join(',')}]${env.shape ? ' shape ' + env.shape : ''}` +
        `${env.unparsedStructure ? `; ${env.unparsedStructure} unreadable part(s) — offset held, nothing skipped` : ''}`);
    if (env.agentId !== null && env.agentId !== undefined && String(env.agentId) !== String(u.whatsapp_agent_id || ''))
      run('UPDATE users SET whatsapp_agent_id=? WHERE id=?', String(env.agentId), userId);   // masked on card; proves which agent this token is
    learnRecipientFromPayload(userId, json, env.list, [...env.contacts, ...env.statuses]);
    for (const raw of env.list) {
      const upd = parseUpdate(raw);
      if (!upd) {
        if (isKnownSkip(raw)) { diag.skippedKnown++; continue; }
        diag.unparsed++;
        audit('system', 'whatsapp.unparsed_message', `#${userId}: an update item could not be read (keys ${raw && typeof raw === 'object' ? Object.keys(raw).slice(0, 8).join(',') : typeof raw}); offset held so it is not lost`);
        continue; }
      if (/^agent:\d+$/.test(upd.from)) { diag.skippedKnown++; continue; }   // our own echo
      rememberRecipient(userId, upd.from);
      const ts = Number(upd.timestamp);
      if (ts && ts * (ts < 1e12 ? 1000 : 1) < Date.now() - 7 * 86400000) { diag.skippedOld++; continue; }
      diag.received++;
      run('UPDATE users SET whatsapp_last_message_at=? WHERE id=?', now(), userId);
      audit('system', 'whatsapp.message_received', `#${userId}: ${upd.type || 'message'}${upd.mediaId ? ' with file' : ''} (${String(upd.text || '').length} chars)`);
      try { const r = await handleUpdate(userId, upd);
        if (r && r.action === 'duplicate') diag.duplicates++; else diag.handled++; }
      catch (e) { diag.failed++;
        audit('system', 'whatsapp.handle_failed', `#${userId}: ${redact(e.message).slice(0, 200)}; offset held so it can be retried`); }
    }
    if (diag.handled > 0) await offerContactIcon(userId);   // 1.1.40: first WhatsApp message -> icon offer (once)
    // 1.1.36: NEVER advance past unread content. Offset moves only when every item
    // was handled or knowingly skipped (duplicate / old / reaction / own echo).
    const blocked = !env.recognized || env.unparsedStructure > 0 || diag.unparsed > 0 || diag.failed > 0;
    const next = env.next;
    if (blocked) diag.offsetHeld = true;
    else if (next !== undefined && next !== null && String(next) !== String(offset ?? '')) {
      run('UPDATE users SET whatsapp_offset=? WHERE id=?', String(next), userId);
      diag.offsetAfter = maskOffset(next);
    }
  } else diag.keys = ['(empty)'];
  lastPollError.delete(userId);
  if (conflictState.delete(Number(userId)))
    audit('system', 'whatsapp.conflict_cleared', `#${userId}: WhatsApp polling recovered after 409 backoff`);
  run("UPDATE users SET whatsapp_status=?, whatsapp_error=NULL WHERE id=? AND whatsapp_status IN ('waiting','connected','error','conflict')",
    recipientOf(userId) ? 'connected' : 'waiting', userId);
  return finish();
}
async function pollLoop(userId, loop) {
  while (!loop.stop && enabled() && hasSecret(SEC(userId))) {
    const t0 = Date.now();
    const seq = ++loop.seq;
    const quick = loop.quick; loop.quick = false;
    let failure = null, result = null;
    const held = loop.waiters.reduce((m, w) => Math.max(m, w.timeoutSec ?? -1), -1);
    try { result = await pollOnce(userId, held >= 0 ? held : quick ? 0 : cfg.whatsappPollSeconds, loop.waiters.some(w => w.diagnose), loop.waiters.length ? [...new Set(loop.waiters.map(w => w.entry || 'check'))].join('+') : 'loop'); }
    catch (e) { failure = e; }
    for (let i = loop.waiters.length - 1; i >= 0; i--) {
      const w = loop.waiters[i];
      if (w.afterSeq < seq) { loop.waiters.splice(i, 1); failure ? w.reject(failure) : w.resolve(result || { ok: true }); }
    }
    if (loop.stop) return;
    if (failure) {
      if (failure.fatal || failure.stopped) return;
      // 1.1.37: 409 backs off (30s doubling to 5min) and retries by itself;
      // a manual Pair/Check wakes the sleep and joins this loop safely.
      await loopSleep(loop, failure.conflict ? (failure.retryMs || cfg.whatsappConflictBackoffMs) : cfg.whatsappBackoffMs);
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
