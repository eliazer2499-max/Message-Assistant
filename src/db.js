// SQLite (Node's built-in node:sqlite). One file: <dataDir>/messageassistant.db (mode 600).
// Every per-user table carries user_id; nothing reads another user's rows (see users.js / tools).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';
import { seal, unseal } from './crypto.js';

export let db = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS secrets (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated INTEGER);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, actor TEXT, action TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, csrf TEXT, created INTEGER, expires INTEGER, ip TEXT, ua TEXT, via TEXT);
CREATE TABLE IF NOT EXISTS attempts (kind TEXT, k TEXT, ts INTEGER, ok INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS admin_codes (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, code_hash TEXT, created INTEGER, expires INTEGER, tries INTEGER DEFAULT 0, used INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT UNIQUE, conv_id TEXT, name TEXT, status TEXT NOT NULL DEFAULT 'pending',
  created INTEGER, approved_at INTEGER, last_seen INTEGER, waiting_reply_sent INTEGER DEFAULT 0, paused INTEGER DEFAULT 0,
  daily_limit INTEGER, settings TEXT DEFAULT '{}', first_text TEXT);
CREATE TABLE IF NOT EXISTS usage (user_id INTEGER, day TEXT, messages INTEGER DEFAULT 0, replies INTEGER DEFAULT 0, model_calls INTEGER DEFAULT 0,
  tokens INTEGER DEFAULT 0, browser_ms INTEGER DEFAULT 0, searches INTEGER DEFAULT 0, PRIMARY KEY(user_id, day));
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, role TEXT, text TEXT, ts INTEGER, ext_id TEXT);
CREATE TABLE IF NOT EXISTS memory (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, fact TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, text TEXT, due INTEGER, every_minutes INTEGER DEFAULT 0,
  active INTEGER DEFAULT 1, created INTEGER, last_fired INTEGER);
CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, status TEXT, text TEXT, created INTEGER, updated INTEGER,
  steps INTEGER DEFAULT 0, result TEXT, error TEXT, retry_at INTEGER DEFAULT 0, busy_sent INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, to_phone TEXT, conv_id TEXT, text TEXT, kind TEXT DEFAULT 'reply',
  priority INTEGER DEFAULT 5, status TEXT DEFAULT 'queued', tries INTEGER DEFAULT 0, created INTEGER, sent_at INTEGER, error TEXT);
CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, ts INTEGER);
CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, level TEXT, text TEXT, cleared INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sites (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, name TEXT, public_name TEXT UNIQUE, project TEXT, bytes INTEGER DEFAULT 0,
  created INTEGER, updated INTEGER, request_id INTEGER);
CREATE TABLE IF NOT EXISTS site_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, site TEXT, public_name TEXT, project TEXT, folder TEXT,
  status TEXT, created INTEGER, updated INTEGER, preview_token TEXT, shot_token TEXT, decided_by TEXT);
CREATE TABLE IF NOT EXISTS media (token TEXT PRIMARY KEY, file TEXT, name TEXT, user_id INTEGER, created INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS user_codes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, phone TEXT, code_hash TEXT, created INTEGER, expires INTEGER, tries INTEGER DEFAULT 0, used INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS user_sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, csrf TEXT, created INTEGER, expires INTEGER, ip TEXT, ua TEXT);
CREATE INDEX IF NOT EXISTS idx_usess_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_msg_user ON messages(user_id, id);
CREATE INDEX IF NOT EXISTS idx_mem_user ON memory(user_id);
CREATE INDEX IF NOT EXISTS idx_rem_due ON reminders(active, due);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, priority, id);
CREATE INDEX IF NOT EXISTS idx_attempts ON attempts(kind, k, ts);
`;

export function openDb(file) {
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const f = file || path.join(cfg.dataDir, 'messageassistant.db');
  db = new DatabaseSync(f);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  try { if (f !== ':memory:') fs.chmodSync(f, 0o600); } catch {}
  if (get('PRAGMA user_version').user_version < 1) db.exec('PRAGMA user_version=1');
  // 1.0.2: sites (per-person address part, "chosen people" flag) and pictures/files on outgoing texts
  const cols = (t) => all(`PRAGMA table_info(${t})`).map(c => c.name);
  const add = (t, c, type) => { if (!cols(t).includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`); };
  add('users', 'site_slug', 'TEXT'); add('users', 'sites_allowed', 'INTEGER');
  add('outbox', 'media', 'TEXT'); add('outbox', 'media_url', 'TEXT');
  // 1.0.7: a text that left the typing box but is not shown as sent yet is checked again later (never typed twice)
  // 1.0.8: access until a date (admin: 1 month / a date / no end); one polite "access ended" text
  add('users', 'access_until', 'INTEGER'); add('users', 'expired_notice_sent', 'INTEGER DEFAULT 0');
  // 1.0.8: speed — where each reply's time went
  add('jobs', 'timing', 'TEXT');
  // 1.1.11: media the person sent WITH their message (voice note / picture / file): JSON [{token, kind, name, mime}] into the media store
  add('jobs', 'media', 'TEXT');
  // 1.0.8: connected accounts (Google…), per person; tokens are sealed in secrets (like the AI keys)
  db.exec(`CREATE TABLE IF NOT EXISTS connections (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, provider TEXT NOT NULL, account TEXT, scopes TEXT,
    status TEXT DEFAULT 'connected', created INTEGER, updated INTEGER, last_used INTEGER, error TEXT, UNIQUE(user_id, provider, account))`);
  db.exec('CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, user_id INTEGER, provider TEXT, created INTEGER, back TEXT)');
  // 1.1.3: a connection remembers whose Google client made it (the system's, or the person's own keys); the OAuth try remembers it too
  add('connections', 'client', "TEXT DEFAULT 'system'"); add('oauth_states', 'via', "TEXT DEFAULT 'system'");
  // 1.1.4: the secure vault — a person's own logins / tokens / secrets for any account; the secret itself is
  // sealed in the secrets table (like the AI keys), this table only holds the label and non-secret fields
  db.exec(`CREATE TABLE IF NOT EXISTS vault_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, label TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'login', site TEXT, username TEXT, created INTEGER, updated INTEGER)`);
  add('outbox', 'parts_done', 'INTEGER DEFAULT 0'); add('outbox', 'check_at', 'INTEGER'); add('outbox', 'checks', 'INTEGER DEFAULT 0'); add('outbox', 'check_text', 'TEXT');
  // 1.1.24: user accounts + WhatsApp agent connect. The person's row is the account (same history,
  // notes, reminders, vault, own keys — nothing is wiped or moved). The WhatsApp token itself is
  // sealed in secrets ('whatsapp_token_<id>'); these columns hold only status + poll offset.
  add('users', 'account', 'INTEGER DEFAULT 0');
  add('users', 'whatsapp_status', 'TEXT'); add('users', 'whatsapp_offset', 'TEXT');
  add('users', 'whatsapp_connected_at', 'INTEGER'); add('users', 'whatsapp_error', 'TEXT');
  // 1.1.30: WhatsApp live state people can see (recipient id from Meta, last poll/message/send)
  add('users', 'whatsapp_recipient', 'TEXT'); add('users', 'whatsapp_last_poll_at', 'INTEGER');
  add('users', 'whatsapp_last_message_at', 'INTEGER'); add('users', 'whatsapp_last_sent_at', 'INTEGER');
  add('users', 'whatsapp_agent_id', 'TEXT');   // 1.1.35: agent_id from updates envelope (shown masked; proves which agent a token is)
  add('users', 'whatsapp_hi_sent_at', 'INTEGER');   // 1.1.37: Connected hi sent once per connect/pairing, deduped across test/pair/replay
  add('users', 'whatsapp_icon_sent_at', 'INTEGER');   // 1.1.40: contact-icon offer sent once per connect
  // 1.1.48: Juliet connector (each person pastes their own jul_ agent key for ONE
  // private Juliet chat; key + whsec_ webhook secret + webhook URL token are sealed
  // in secrets — these columns hold only status, names from GET /me, and the poll cursor).
  add('users', 'juliet_status', 'TEXT'); add('users', 'juliet_cursor', 'INTEGER');
  add('users', 'juliet_agent_name', 'TEXT'); add('users', 'juliet_person_name', 'TEXT');
  add('users', 'juliet_chat_id', 'TEXT'); add('users', 'juliet_agent_id', 'TEXT');
  add('users', 'juliet_connected_at', 'INTEGER'); add('users', 'juliet_error', 'TEXT');
  add('users', 'juliet_last_poll_at', 'INTEGER'); add('users', 'juliet_last_message_at', 'INTEGER');
  add('users', 'juliet_last_sent_at', 'INTEGER'); add('users', 'juliet_disabled', 'INTEGER DEFAULT 0');
  add('users', 'juliet_webhook_token_hash', 'TEXT'); add('users', 'juliet_hi_sent_at', 'INTEGER');
  // 1.1.50: guest browser per-person override (NULL = follow admin switch)
  add('users', 'guest_browser_allowed', 'INTEGER');
  add('jobs', 'juliet_reply_to', 'TEXT'); add('outbox', 'juliet_reply_to', 'TEXT');   // reply_to message id, where apt
  add('jobs', 'channel', "TEXT DEFAULT 'text'");       // where the answer goes: text | whatsapp | web
  add('outbox', 'channel', "TEXT DEFAULT 'text'");     // whatsapp rows are sent by whatsapp.js, never gmweb
  // 1.1.25: brain key policy per person (NULL/'default' = follow the admin default), Google sign-in
  // linked to the phone-number account (google_sub is Google's stable id for that person; the
  // person's own login password hash is sealed in secrets as 'user_password_hash_<id>').
  add('users', 'key_policy', 'TEXT');
  add('users', 'google_sub', 'TEXT'); add('users', 'google_email', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL');
  // a Google sign-in that is not linked to a number yet waits here (hashed token, 15 minutes)
  // until the person proves their phone number with a PIN or the temporary password
  db.exec(`CREATE TABLE IF NOT EXISTS google_pending_links (id TEXT PRIMARY KEY, sub TEXT NOT NULL, email TEXT, name TEXT, created INTEGER, expires INTEGER)`);
  // 1.1.26: a one-time secure link the assistant sends when it needs a login it does not have:
  // the person opens it, types username/password/PIN there (never in chat), and it lands sealed
  // in their vault. Only the token's hash is stored; single-use, short expiry, bound to one
  // person + one site/label. Opening it never signs anyone in to Message Assistant.
  db.exec(`CREATE TABLE IF NOT EXISTS vault_entry_links (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, label TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'login', site TEXT, created INTEGER, expires INTEGER, used_at INTEGER)`);
  // 1.1.26 (continued): terms agreement per person; admin bulk messages with per-person
  // delivery rows; orders that wait for the person's explicit YES before anything is placed.
  add('users', 'terms_version_agreed', 'INTEGER'); add('users', 'terms_agreed_at', 'INTEGER');
  db.exec(`CREATE TABLE IF NOT EXISTS bulk_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'connected', created INTEGER, created_by TEXT, total INTEGER DEFAULT 0)`);
  db.exec(`CREATE TABLE IF NOT EXISTS bulk_recipients (id INTEGER PRIMARY KEY AUTOINCREMENT, bulk_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL, channel TEXT NOT NULL, outbox_id INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    summary TEXT NOT NULL, store TEXT, price_text TEXT, delivery_text TEXT, total_text TEXT,
    status TEXT NOT NULL DEFAULT 'pending_confirmation', created INTEGER, expires INTEGER,
    confirmed_at INTEGER, placed_at INTEGER, confirmation_detail TEXT)`);
  // 1.1.42: Google full management — every change (create/edit/delete/upload) waits
  // for the person's explicit YES, exactly like an order. The action payload is
  // stored server-side and executed by the server on YES; the brain cannot run it.
  db.exec(`CREATE TABLE IF NOT EXISTS google_actions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    summary TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending_confirmation',
    channel TEXT, chat_id INTEGER, created INTEGER, expires INTEGER, decided_at INTEGER, result TEXT)`);
  // 1.1.27: multiple chats per person. The DEFAULT chat is the one text & WhatsApp use.
  // Existing history becomes the first/default chat ("Main chat") — rows only gain a
  // chat_id, nothing is moved, copied or deleted. Media gains kind/direction so the
  // person's "My stuff" page can list images/audio/files (files still expire in 7 days;
  // the metadata row is kept and labeled when the file itself is gone — see sites.js).
  db.exec(`CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT 'Main chat', is_default INTEGER DEFAULT 0, archived INTEGER DEFAULT 0,
    created INTEGER, updated INTEGER)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_chats_user ON chats(user_id, archived, is_default)');
  add('messages', 'chat_id', 'INTEGER'); add('jobs', 'chat_id', 'INTEGER'); add('outbox', 'chat_id', 'INTEGER');
  add('media', 'kind', 'TEXT'); add('media', 'mime', 'TEXT'); add('media', 'direction', "TEXT DEFAULT 'out'");
  add('media', 'message_id', 'INTEGER');   // 1.1.41: incoming media belongs to its chat message (playable in chat, not My stuff)
  db.exec('CREATE INDEX IF NOT EXISTS idx_msg_chat ON messages(chat_id, id)');
  for (const u of all('SELECT id, created FROM users')) {
    let c = get('SELECT id FROM chats WHERE user_id=? AND is_default=1 ORDER BY id LIMIT 1', u.id)
      || get('SELECT id FROM chats WHERE user_id=? ORDER BY id LIMIT 1', u.id);
    if (!c) {
      const r = run("INSERT INTO chats(user_id, title, is_default, created, updated) VALUES(?, 'Main chat', 1, ?, ?)",
        u.id, u.created || now(), now());
      c = { id: Number(r.lastInsertRowid) };
    } else run('UPDATE chats SET is_default=1 WHERE id=? AND NOT EXISTS (SELECT 1 FROM chats WHERE user_id=? AND is_default=1)', c.id, u.id);
    run('UPDATE messages SET chat_id=? WHERE user_id=? AND chat_id IS NULL', c.id, u.id);
    run('UPDATE jobs SET chat_id=? WHERE user_id=? AND chat_id IS NULL', c.id, u.id);
    run('UPDATE outbox SET chat_id=? WHERE user_id=? AND chat_id IS NULL', c.id, u.id);
  }
  // 1.1.31: SimpleSender texting + per-person credits + email sign-in (linked to the phone).
  add('users', 'email', 'TEXT'); add('users', 'email_verified_at', 'INTEGER');
  add('users', 'phone_verified_at', 'INTEGER');
  add('users', 'credits', 'REAL');   // NULL = starting credits not granted yet (granted once, lazily)
  add('users', 'last_channel', 'TEXT');   // where they last talked (welcome/reminders follow it)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL');
  db.exec(`CREATE TABLE IF NOT EXISTS credit_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    delta REAL NOT NULL, balance_after REAL NOT NULL, kind TEXT NOT NULL, channel TEXT, segments INTEGER,
    detail TEXT, actor TEXT, outbox_id INTEGER, ts INTEGER)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_credit_user ON credit_ledger(user_id, id)');
  add('vault_entries', 'card_last4', 'TEXT'); add('vault_entries', 'card_brand', 'TEXT'); add('vault_entries', 'card_exp', 'TEXT');   // 1.1.44: payment card display fields only (number/CVC stay sealed)
  add('usage', 'tokens_in', 'INTEGER DEFAULT 0'); add('usage', 'tokens_out', 'INTEGER DEFAULT 0');   // 1.1.44: real provider token counts (monitor: Brain = AI tokens)
  add('messages', 'channel', 'TEXT'); add('messages', 'credit_cost', 'REAL');
  add('outbox', 'credit_cost', 'REAL'); add('outbox', 'credit_charged', 'INTEGER DEFAULT 0');
  add('outbox', 'credit_free', 'INTEGER DEFAULT 0');
  // 1.1.46: SimpleSender system + private per-user. Every SimpleSender job/reply
  // carries its exact route (0 = system/general account, >0 = private owner id),
  // the texter's real phone, and the dedicated number it must come from. This is
  // what stops a private reply leaking onto the system number (or the reverse),
  // and lets an allowlisted guest (synthetic user row) still be texted back.
  for (const t of ['jobs', 'outbox']) {
    add(t, 'ss_account_id', 'INTEGER'); add(t, 'ss_to_phone', 'TEXT'); add(t, 'ss_from_number', 'TEXT');
  }
  add('messages', 'ss_account_id', 'INTEGER');
  add('users', 'last_ss_account_id', 'INTEGER'); add('users', 'last_ss_to_phone', 'TEXT'); add('users', 'last_ss_from_number', 'TEXT');
  add('orders', 'ss_account_id', 'INTEGER'); add('orders', 'ss_to_phone', 'TEXT'); add('orders', 'ss_from_number', 'TEXT');
  add('google_actions', 'ss_account_id', 'INTEGER'); add('google_actions', 'ss_to_phone', 'TEXT'); add('google_actions', 'ss_from_number', 'TEXT');
  add('site_requests', 'ss_account_id', 'INTEGER'); add('site_requests', 'ss_to_phone', 'TEXT'); add('site_requests', 'ss_from_number', 'TEXT');
  // Private SimpleSender account per owner. The API key + webhook secret are
  // sealed in secrets ('simplesender_private_key_<id>' /
  // 'simplesender_private_webhook_secret_<id>'); this row holds only status,
  // cached balance/numbers, the chosen dedicated number and notice state.
  db.exec(`CREATE TABLE IF NOT EXISTS ss_private_accounts (user_id INTEGER PRIMARY KEY,
    enabled INTEGER DEFAULT 1, admin_disabled INTEGER DEFAULT 0,
    number TEXT, numbers_json TEXT DEFAULT '[]', credits_json TEXT,
    status TEXT DEFAULT 'not_connected', last_error TEXT DEFAULT '',
    last_test INTEGER DEFAULT 0, last_in INTEGER DEFAULT 0, last_out INTEGER DEFAULT 0,
    last_poll INTEGER DEFAULT 0, last_credit_check INTEGER DEFAULT 0,
    low_threshold REAL DEFAULT 100, low_armed INTEGER DEFAULT 1,
    low_notice_at INTEGER DEFAULT 0, low_notice_text TEXT DEFAULT '',
    unknown_mode TEXT DEFAULT 'reply_once', webhook_token_hash TEXT,
    created INTEGER, updated INTEGER)`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_ss_private_number ON ss_private_accounts(number) WHERE number IS NOT NULL AND number<>\'\'');
  // Owner allowlist: these phone numbers may text the owner's private number.
  // An existing account keeps its own history; otherwise a scoped guest user
  // row (guest_user_id) is created on first text — separate history per phone,
  // never the owner's history and never a general account.
  db.exec(`CREATE TABLE IF NOT EXISTS ss_private_allowlist (id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL, phone TEXT NOT NULL, label TEXT DEFAULT '',
    guest_user_id INTEGER, created INTEGER, updated INTEGER, UNIQUE(owner_id, phone))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_ss_allow_owner ON ss_private_allowlist(owner_id, id)');
  db.exec(`CREATE TABLE IF NOT EXISTS ss_unknown_notices (owner_id INTEGER NOT NULL, phone TEXT NOT NULL,
    last_notice_at INTEGER DEFAULT 0, notices INTEGER DEFAULT 0, PRIMARY KEY(owner_id, phone))`);
  add('ss_private_accounts', 'who_can_text', "TEXT DEFAULT 'list'");   // 1.1.49: owner choice anyone | list (default list = as before)
  // 1.1.52: admin-set temporary sign-in PIN per person (regular sign-in without
  // a sent OTP). Only a scrypt hash is stored — never the PIN itself. expires
  // NULL = until the admin removes it; locked = too many wrong tries.
  db.exec(`CREATE TABLE IF NOT EXISTS user_temp_pins (user_id INTEGER PRIMARY KEY,
    pin_hash TEXT NOT NULL, expires INTEGER, one_time INTEGER DEFAULT 0,
    created INTEGER, updated INTEGER, last_used_at INTEGER,
    failed_tries INTEGER DEFAULT 0, locked INTEGER DEFAULT 0)`);
  add('user_codes', 'purpose', "TEXT DEFAULT 'login'"); add('user_codes', 'email', 'TEXT');
  if (get('PRAGMA user_version').user_version < 8) db.exec('PRAGMA user_version=8');
  return db;
}

export const now = () => Date.now();
export function all(sql, ...a) { return db.prepare(sql).all(...a); }
export function get(sql, ...a) { return db.prepare(sql).get(...a); }
export function run(sql, ...a) { return db.prepare(sql).run(...a); }
export function tx(fn) { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

// ---- settings (plain, non-secret) ----
export const DEFAULTS = {
  assistant_name: 'Message Assistant',
  model: 'gemini-3.6-flash',                   // default Gemini model (aikeys.js reads it)
  openai_base_url: 'https://api.openai.com/v1',
  provider: 'gemini',
  timezone: 'America/New_York',
  admin_phones: '',                             // E.164, comma separated
  admin_username: 'admin',
  waiting_text: 'Hi! Thanks for your message. This assistant is invite-only, and your number is waiting for approval. You will get a message here as soon as you are approved.',
  welcome_text: 'You are approved! I am {name}. Text me any question, or ask me to look something up or do a task on the web. Text HELP for tips.',
  blocked_silent: '1',
  daily_limit: '60',                            // messages per user per day (0 = no limit); protects the free keys
  max_steps: '12',                              // model steps for one message
  job_minutes: '6',                             // longest one message may take
  history_messages: '14',
  max_parallel: '2',                            // messages thinking at the same time
  browser_enabled: '1',
  browser_job_seconds: '180',                   // per browser job (one user's turn holding the browser)
  browser_parallel: '3',
  security_enabled: '1',                        // 1.1.44: WAF / hacker protection
  security_fail_limit: '10',                    // 1.1.44: wrong login/PIN tries from one IP before block (FLS: 10)
  security_block_minutes: '60',                 // 1.1.44: IP block length (FLS: 1 hour)
  security_rate_per_min: '300',                 // 1.1.44: request flood limit per IP per minute
  vault_card_enabled: '1',                      // 1.1.44: payment card in the secure vault                    // 1.1.44: people browsing at the same time (admin can change, cap 5)
  alert_webhook: '',                            // optional free alert: e.g. https://ntfy.sh/<your-topic>
  gm_state: 'not_started',
  gm_state_since: '0',
  gm_baseline_done: '0',
  busy_text: 'Busy right now, one moment. I will answer as soon as I can.',
  expired_text: 'Your access to {name} has ended. Please contact the admin if you would like to keep using it. Thank you!',   // 1.0.8
  tool_rounds: '3',                             // 1.0.8: at most this many rounds of tools (search, browser…) per message, then it answers
  fast_chat: '1',                               // 1.0.8: plain chat ("hi", "thanks") is answered in ONE AI call, no tools
  reactions: '1',                               // 1.1.4: react to a person's message with the emoji that fits what they asked
  google_connect_enabled: '1',                  // 1.1.4: Google connect (each person connects their own Google account) is an admin option
  allow_own_ai_keys: '1',                       // 1.1.4: people may add their OWN AI keys (the brain) and run on them instead of the system's
  google_client_id: '',                         // 1.0.8: the admin's own Google OAuth client (Connect accounts); the secret is sealed
  google_verify_file_name: '', google_verify_file_content: '', google_verify_meta: '',   // 1.1.43: Google domain verification (HTML file / meta tag), admin-pasted
  sites_mode: 'all',                            // 1.0.2: who can build sites: all | chosen | off
  sites_approval: '0',                          // 1.0.2: 1 = the admin approves every publish too
  sites_quota_mb: '50',                         // per person: workspace + published sites
  sites_max: '5',                               // published sites per person
 portal_enabled: '1',                          // 1.0.2: people can sign in to their own web chat
  new_accounts_approval: '1',                   // 1.1.24: 1 = a new account (or first text) waits for admin approval; 0 = in right away
  whatsapp_connect_enabled: '1',
  juliet_enabled: '1',                          // 1.1.48: people may connect Juliet (their own jul_ agent key) — admin switch
  juliet_otp_enabled: '1',                      // 1.1.49: sign-in PIN may go to a connected Juliet chat (admin switch, default on)
  guest_browser_enabled: '1',                   // 1.1.50: users may use their own guest browser (admin switch, default on — FLS asked for it)
  guest_browser_assistant_help: '1',            // 1.1.50: assistant may see/help in the guest browser when asked
  guest_browser_max: '3',                       // 1.1.50: guest browsers open at the same time (1-10)
  guest_browser_idle_minutes: '15',             // 1.1.50: idle guest browser closes after this many minutes
  simplesender_show_main_number: '1',           // 1.1.49: admin may hide the general SimpleSender number from users (default show = as before)
  whatsapp_contact_icon: '1',                  // 1.1.40: offer contact icon on first WhatsApp message (default on)                // 1.1.24: people may connect WhatsApp (their own agent token) — admin switch, like Google connect
  brain_key_policy: 'both',                     // 1.1.25: whose AI keys answer by default: system | own | both (own first, system backup = today's behavior)
  login_otp_enabled: '1',                       // 1.1.25: people may sign in with a one-time PIN (text / WhatsApp) — today's way
  login_password_enabled: '1',                  // 1.1.25: people may create their own password and sign in with phone + password
  login_google_enabled: '0',                    // 1.1.25: "Sign in with Google" (needs the one-time Google key below before it can work)
  vault_enabled: '1',                           // 1.1.26: people may keep logins/tokens in the secure vault — admin switch; off = the card and the tools leave
  create_account_enabled: '1',
  admin_code_enabled: '1',                      // 1.1.30: admin may sign in with a 6-digit PIN texted to the admin number (default on = as before)                  // 1.1.26: the sign-in page offers Create new account — admin switch; off = only existing people sign in
  terms_version: '1',                           // 1.1.26: published Terms/Privacy version; admin edits + republishes in Settings
  terms_reagree_required: '1',                  // 1.1.26: 1 = everyone must agree to the current version; 0 = only new accounts
  terms_text: '',                               // blank = the built-in draft in terms.js (admin-editable)
  privacy_text: '',
  terms_updated_at: '',                         // 1.1.41: when Terms/Privacy were last published (public pages show it)
  update_notify: '1',                           // 1.0.2: text the admin once when a new version is out
  simplesender_enabled: '0',                    // 1.1.31: SimpleSender texting (admin API key sealed in secrets)
  simplesender_mode: 'system',                  // 1.1.46: system (general/default account+number) | private (each user's own) | both
  simplesender_unknown_default: 'reply_once',   // 1.1.46: unknown number to a private number: reply_once | silence | owner_choice
  simplesender_low_threshold: '100',            // 1.1.46: warn admin when SYSTEM SimpleSender credits/balance reach this (0 = off)
  simplesender_low_armed: '1', simplesender_low_notice_at: '0', simplesender_low_notice_text: '',
  simplesender_private_default_low_threshold: '100',  // 1.1.46: starting low-credit threshold for a new private account (owner can change; 0 = off)
  simplesender_number: '',                      // dedicated number people text (chosen from their list or typed)
  simplesender_numbers: '[]',                   // cached dedicated-numbers from the last good test
  simplesender_credits: '',                     // cached credits answer from the last good test (JSON)
  simplesender_last_in: '0', simplesender_last_out: '0', simplesender_last_error: '', simplesender_last_test: '0',
  credits_default_start: '100',                 // 1.1.31: starting credits, granted once per person
  credits_per_segment: '1',                     // credits per SMS segment, in and out (SimpleSender only)
  credits_mms_cost: '3',                        // flat credits per MMS picture, in and out (SimpleSender only)
  otp_source: 'google',                         // 1.1.31: login PINs go by google (Messages) | simplesender
  email_login_enabled: '0',                     // 1.1.31: sign in / create account with email (linked to a phone)
  email_phone_verify_required: '1',             // creating with email must prove the phone by PIN
  mail_method: '',                              // '' | smtp | form (Google form-submit handler)
  smtp_host: '', smtp_port: '587', smtp_secure: 'starttls', smtp_user: '', smtp_from: '',
  mail_form_url: '', mail_last_error: '', mail_last_test: '0',
  // 1.1.45: image + video generator (own canvas). Provider order is tried left to right.
  gen_image_enabled: '1', gen_video_enabled: '1',
  gen_provider_order: 'cloudflare,gemini,openai,pollinations',
  gen_pollinations: '1',                       // free no-key fallback picture route
  gen_image_model: 'gemini-2.5-flash-image',   // Gemini picture model (needs a billed key today)
  gen_video_seconds: '20', gen_video_aspect: '16:9',
  gen_voiceover: '1', gen_music: '1',          // canvas video: narration + generated background music
  gen_tts_voice: 'Kore',                       // Gemini TTS voice name
  gen_tts_order: 'elevenlabs,openai,gemini,cloudflare,local',
  gen_yiddish_voice: '1',                      // 1.1.53: Avremi Yiddish voice, local/free (63 MB model downloads once on first use)
  gen_yiddish_speed: '1', gen_yiddish_error: '',
  // 1.1.54: small local brain on the server for simple tasks (FLS "cell brain", confirmed).
  // llama.cpp + Qwen GGUF, downloads once into the data dir (never in the package), CPU,
  // low priority, concurrency 1; simple/basic only, everything else escalates to the big chain.
  local_brain_enabled: '1',                    // switch (default on; inactive until admin downloads the model)
  local_brain_routing: 'simple',               // simple (default) | more | fallback | off
  local_brain_model: '',                       // '' = auto by RAM (Feather <2.5GB, Mini <4GB, else Tiny) | feather | mini | qwen15 | qwen3
  local_brain_threads: '0',                    // 0 = auto (half the cores, max 4, leaving CPU for app/browser/WhatsApp)
  local_brain_context: '4096', local_brain_max_tokens: '350', local_brain_timeout_seconds: '60',
  local_brain_concurrency: '1',                // 1-2; a busy local queue escalates instead of blocking other users
  local_brain_exclude_own_keys: '0',           // 1 = people with their own AI keys never use the local (system) brain
  local_brain_error: '', local_brain_paused_until: '0', local_brain_pause_reason: '',
  gen_elevenlabs_voice: '', gen_elevenlabs_model: 'eleven_multilingual_v2',
  gen_openai_tts_model: 'gpt-4o-mini-tts', gen_openai_tts_voice: 'alloy',
  gen_video_provider_url: '', gen_video_provider_model: '',   // optional real AI-video provider slot (key sealed)
  // 1.1.46: REAL motion scenes (FLS: "the videos I want pls real scenes"). No free real-motion
  // API exists on regular tokens (checked Dec 2026) — every route below is paid per clip, so
  // cost is estimated, capped, and confirmed by YES before anything is spent.
  gen_video_scenes: 'real_first',              // real_first | real_only | canvas_only
  gen_canvas_fallback: '1',                    // real provider failed -> canvas (said plainly, never passed off as real)
  gen_real_video_order: 'fal,gemini,replicate,custom',
  gen_real_max_clips: '4',                     // cost guard: most real clips in one video
  gen_real_confirm: '1',                       // ask YES with approx cost before spending
  gen_real_clip_seconds: '5', gen_real_resolution: '720p',
  gen_real_scene_image: '1',                   // draw a scene picture first, animate it (image-to-video) where supported
  gen_fal_model: 'fal-ai/wan/v2.2-a14b/text-to-video/turbo',
  gen_replicate_model: 'wan-video/wan-2.2-t2v-fast',
  gen_gemini_video_model: 'gemini-omni-1.2-flash',   // Veo preview ids retired 2026-10-22; veo-* still accepted here
  gen_custom_clip_cost: '',                    // approx $ per clip for the custom slot (blank = unknown, said so)
  // 1.1.47: FREE real scenes (FLS: "I need it free"). Free-only DEFAULT ON: paid routes
  // above are never offered/spent until admin turns free-only off.
  gen_video_free_only: '1',
  gen_free_video_order: 'agnes,bigmodel,hfspace,hfwan,flow,kling,pixverse,local',
  gen_free_hfwan: '1',                         // public Wan ZeroGPU Space (shared quota)
  gen_hf_space_url: '', gen_hf_space_api: 'generate_video', gen_hf_space_mode: 'prompt_duration_aspect_image',
  gen_agnes_model: 'agnes-video-2.5-flash', gen_bigmodel_model: 'cogvideox-flash',
  gen_free_browser_flow: '0', gen_free_browser_kling: '0', gen_free_browser_pixverse: '0', // optional, off (terms/fragile)
  gen_free_canvas_fallback: '0',               // free routes failed: offer canvas (0) vs auto-make labelled canvas (1)
  gen_local_video_enabled: '0', gen_local_video_cmd: '', // admin-installed local model; never auto-download
  gen_last_test: '0', gen_last_error: '',
};
export function setting(k) {
  const r = get('SELECT v FROM settings WHERE k=?', k);
  return r ? r.v : (DEFAULTS[k] ?? '');
}
export function setSetting(k, v) {
  run('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v ?? ''));
}
export function allSettings() {
  const o = { ...DEFAULTS };
  for (const r of all('SELECT k,v FROM settings')) o[r.k] = r.v;
  return o;
}

// ---- secrets (AES-256-GCM sealed with master.key) ----
export function setSecret(k, v) {
  if (v === null || v === undefined || v === '') { run('DELETE FROM secrets WHERE k=?', k); return; }
  run('INSERT INTO secrets(k,v,updated) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated=excluded.updated', k, seal(v), now());
  rememberSecret(String(v));
}
export function secret(k) {
  const r = get('SELECT v FROM secrets WHERE k=?', k);
  if (!r) return '';
  const v = unseal(r.v); rememberSecret(v); return v;
}
export function hasSecret(k) { return !!get('SELECT 1 AS x FROM secrets WHERE k=?', k); }

// Every secret value decrypted in this process; redact() hides them from logs and the activity list.
const KNOWN = new Set();
export function rememberSecret(v) { if (v && String(v).length >= 8) KNOWN.add(String(v)); }
export function redact(text) {
  let s = String(text ?? '');
  for (const v of KNOWN) if (s.includes(v)) s = s.split(v).join('[hidden]');
  return s
    .replace(/AIza[0-9A-Za-z_\-]{20,}/g, '[hidden]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[hidden]')
    .replace(/\bya29\.[0-9A-Za-z_\-]+/g, '[hidden]')
    .replace(/\bsk-[A-Za-z0-9_\-]{20,}\b/g, '[hidden]')
    .replace(/\b(gsk|xai|sk-or-v1)[_-][A-Za-z0-9_\-]{20,}\b/g, '[hidden]')
    .replace(/\b(nvapi|csk)-[A-Za-z0-9_\-]{20,}\b/g, '[hidden]')                      // NVIDIA / Cerebras keys
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/g, '[hidden]')                                    // Hugging Face tokens
    .replace(/\b(jul|whsec)_[A-Za-z0-9_\-]{8,}\b/g, '[hidden]')                          // 1.1.48 Juliet agent key / webhook secret
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[hidden private key]');
}
/** A key shown back to the admin: never the whole value. */
export function mask(v) {
  const s = String(v || '');
  if (!s) return '';
  return s.length <= 8 ? '••••' : '••••' + s.slice(-4);
}

export function audit(actor, action, detail) {
  run('INSERT INTO audit(ts,actor,action,detail) VALUES(?,?,?,?)', now(), actor, action, redact(typeof detail === 'string' ? detail : JSON.stringify(detail ?? '')).slice(0, 4000));
}
export function log(...a) {
  if (cfg.testMode && !process.env.SHOW_LOGS) return;
  console.log(new Date().toISOString(), redact(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')));
}
export function seenOnce(id) {
  try { run('INSERT INTO seen(id,ts) VALUES(?,?)', String(id), now()); return true; } catch { return false; }
}
export function isSeen(id) { return !!get('SELECT 1 AS x FROM seen WHERE id=?', String(id)); }
