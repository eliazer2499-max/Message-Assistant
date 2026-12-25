// 1.0.8: Connect accounts (Abish, Nov 11 2026: "Allow to connect Google accounts and other integrations to his account").
// Each person connects his OWN accounts from his web page (/me); the assistant then uses them for him only.
// Free: the admin makes his own Google OAuth client (Google Cloud console, no cost) and pastes its Client ID and
// secret in Settings. The secret and every person's tokens are sealed in the database like the AI keys.
// 1.1.42 (FLS 2026-12-15): Google FULL management, no Gmail. "I need a system to be
// able to handle everything" — Calendar, Drive, Contacts, Tasks, YouTube, Sheets and
// Docs are managed (create/edit/delete/upload), not read-only. Gmail is left out on
// purpose (restricted scope / CASA). Every CHANGE waits for the person's explicit
// YES (google_actions, like orders); reads answer right away. The brain can only
// ASK for a change — the server executes it after YES, so a change can never run
// silently. Other integrations: a provider is one entry in PROVIDERS.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { all, get, run, now, setting, setSetting, setSecret, secret, hasSecret, audit, log, redact, rememberSecret } from './db.js';
import { cfg } from './config.js';
import { whenRemoved, addMessage } from './users.js';
import { enqueueText } from './outbox.js';

const G = {
  auth: () => process.env.MSA_GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  token: () => process.env.MSA_GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  api: () => (process.env.MSA_GOOGLE_API_URL || 'https://www.googleapis.com').replace(/\/+$/, ''),
  userinfo: () => process.env.MSA_GOOGLE_USERINFO_URL || 'https://openidconnect.googleapis.com/v1/userinfo',
  revoke: () => process.env.MSA_GOOGLE_REVOKE_URL || 'https://oauth2.googleapis.com/revoke',
};
export const CONNECT_SCOPES = ['openid', 'email', 'profile',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/contacts',
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/documents'];
export const GOOGLE_APIS = ['Google Calendar API', 'Google Drive API', 'People API', 'Google Tasks API',
  'YouTube Data API v3', 'Google Sheets API', 'Google Docs API'];
export const PROVIDERS = {
  google: {
    name: 'Google', what: 'Calendar, Drive, Contacts, Tasks, YouTube, Sheets and Docs — managed for you, changes only after your YES',
    scopes: CONNECT_SCOPES,
  },
};
export const REDIRECT_PATH = '/oauth/google/callback';
export const redirectUri = () => cfg.publicUrl + REDIRECT_PATH;
const SEC_CLIENT = 'google_client_secret';
const SEC_TOK = (id) => 'conn_token_' + id;

// ---------- the admin's Google client ----------
export function googleSetup() {
  const id = String(setting('google_client_id') || '').trim();
  // 1.1.41: every exact value Google Cloud Console asks for, computed from the site's
  // public address, so the admin copies them instead of guessing. ONE redirect URI
  // serves both Sign in with Google and Connect Google (state tells them apart).
  let origin = cfg.publicUrl; try { origin = new URL(cfg.publicUrl).origin; } catch {}
  return { client_id: id, has_secret: hasSecret(SEC_CLIENT), ready: !!(id && hasSecret(SEC_CLIENT)), redirect_uri: redirectUri(), https: cfg.publicUrl.startsWith('https://'),
    public_url: cfg.publicUrl, homepage_url: cfg.publicUrl + '/', privacy_url: cfg.publicUrl + '/privacy',
    terms_url: cfg.publicUrl + '/terms', javascript_origin: origin,
    signin_scopes: ['openid', 'email', 'profile'], connect_scopes: CONNECT_SCOPES, apis: GOOGLE_APIS,
    domain_verification: googleDomainVerification(),
    connected: get("SELECT COUNT(*) AS n FROM connections WHERE provider='google' AND status='connected'").n };
}
export function setGoogleClient({ client_id, client_secret }, actor = 'admin') {
  if (client_id !== undefined) {
    const v = String(client_id || '').trim();
    if (v && !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(v)) throw Object.assign(new Error('The Client ID ends with .apps.googleusercontent.com — copy it from Google Cloud → Credentials.'), { status: 400 });
    if (v === '1234-abc.apps.googleusercontent.com') throw Object.assign(new Error('That is the example text from the empty box — paste your REAL Client ID from Google Cloud → Credentials (it starts with your project number).'), { status: 400 });
    run('INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', 'google_client_id', v);
  }
  if (client_secret) { const v = String(client_secret).trim(); if (v.length < 10) throw Object.assign(new Error('That secret looks too short.'), { status: 400 }); setSecret(SEC_CLIENT, v); rememberSecret(v); }
  audit(actor, 'google.client', client_secret ? 'Client ID and secret saved' : 'Client ID saved');
  return googleSetup();
}

// ---------- 1.1.43: Google domain verification (HTML file / meta tag) ----------
// FLS: "How do I add the html for Google verification?" Google (Search Console /
// Auth Platform authorized domain) proves domain ownership one of three ways:
// an HTML file google<hash>.html at the site root with exact content, a
// <meta name="google-site-verification"> tag on the homepage, or a DNS TXT
// record (that one lives in Cloudflare, not here). The admin pastes what
// Google gave him in Settings -> Google; the server serves it. These values
// are public by design (Google fetches them without login), so plain settings.
export const GOOGLE_VERIFY_FILE_RE = /^google[0-9A-Za-z_-]+\.html$/;
export function googleDomainVerification() {
  const file_name = String(setting('google_verify_file_name') || '').trim();
  const file_content = String(setting('google_verify_file_content') || '');
  const meta_code = String(setting('google_verify_meta') || '').trim();
  return { file_name, file_content,
    file_url: file_name ? cfg.publicUrl + '/' + file_name : '',
    meta_code,
    meta_tag: meta_code ? `<meta name="google-site-verification" content="${meta_code}">` : '' };
}
const verifyError = (m) => Object.assign(new Error(m), { status: 400 });
export function setGoogleDomainVerification({ file_name, file_content, meta } = {}, actor = 'admin') {
  // Validate EVERYTHING before saving anything, so a bad paste changes nothing.
  let name, content, code;
  if (file_name !== undefined || file_content !== undefined) {
    name = String(file_name ?? '').trim();
    content = String(file_content ?? '').trim();
    // Accept a pasted full address/path and keep just the file name.
    if (name.includes('/')) name = name.split('/').filter(Boolean).pop() || '';
    // Content alone ("google-site-verification: googleHASH.html") names the file.
    if (!name && content) { const m = content.match(/google[0-9A-Za-z_-]+\.html/); if (m) name = m[0]; }
    if (name && !GOOGLE_VERIFY_FILE_RE.test(name))
      throw verifyError('The verification file name must look like google123abc.html — copy it exactly from Google (it starts with "google" and ends with ".html"). Nothing was saved.');
    if (name && !content) content = 'google-site-verification: ' + name;   // the standard content Google puts in the file
    if (content && !name)
      throw verifyError('Paste the verification file name too (it looks like google123abc.html). Nothing was saved.');
    if (name && content && !new RegExp('^google-site-verification:\\s*' + name.replace('.', '\\.') + '$').test(content))
      throw verifyError('The verification file content must be the one line Google shows for this file: google-site-verification: ' + name + ' — paste it exactly, or leave the content box empty and it is filled in for you. Nothing was saved.');
  }
  if (meta !== undefined) {
    code = String(meta ?? '').trim();
    const m = code.match(/content\s*=\s*["']([^"']+)["']/i);   // whole meta tag pasted: keep the code
    if (m) code = m[1].trim();
    if (code && !/^[0-9A-Za-z_-]{10,200}$/.test(code))
      throw verifyError('That does not look like a google-site-verification code. Paste the whole meta tag Google shows, or just its content code. Nothing was saved.');
  }
  const saved = [];
  if (name !== undefined) {
    setSetting('google_verify_file_name', name);
    setSetting('google_verify_file_content', name ? content : '');
    saved.push(name ? 'HTML file ' + name : 'HTML file removed');
  }
  if (code !== undefined) {
    setSetting('google_verify_meta', code);
    saved.push(code ? 'meta tag saved' : 'meta tag removed');
  }
  if (saved.length) audit(actor, 'google.domain_verification', saved.join('; '));
  return googleDomainVerification();
}

// 1.1.4 (corrected): Google connect is per person — everyone connects their OWN Google account — and the
// ADMIN decides whether it is available at all (Settings → Connect accounts). Whose OAuth client is used is
// the admin's system client; per-person Google *client* keys (1.1.3) were a misunderstanding and are gone —
// the "own keys" Abish asked for are the AI brain keys (see aikeys.js: allow_own_ai_keys).
export const googleEnabled = () => setting('google_connect_enabled') !== '0';
// 1.1.25: "Sign in with Google" is its own admin switch. It uses the same one-time Google key
// (the app's ID card, not an account); without that key it cannot work and no button is shown.
export const googleLoginEnabled = () => setting('login_google_enabled') === '1';
export const googleLoginReady = () => googleLoginEnabled() && googleSetup().ready;
// 1.1.26: may the assistant use "Sign in with Google" when signing this person into a site?
// Only when Google sign-in is set up (admin switch on + the one-time key saved) AND this
// person actually has Google connected or linked. Otherwise it is not offered at all.
export function googleLoginForSites(user) {
  if (!user || !googleLoginReady()) return false;
  return hasGoogle(user.id) || !!user.google_sub;
}

/** Start a Google sign-in (identity only: who is this?). The account itself is a phone number —
 *  portal.js links this Google identity to a number only after the number is proven. */
export function startGoogleLogin() {
  if (!googleLoginEnabled()) throw Object.assign(new Error('Google sign-in is turned off by the admin.'), { status: 409 });
  const st = googleSetup();
  if (!st.ready) throw Object.assign(new Error('Google sign-in is not set up yet. The admin adds the one-time Google key in Settings → Google.'), { status: 409 });
  run('DELETE FROM oauth_states WHERE created<?', now() - 60 * 60000);
  const state = crypto.randomBytes(24).toString('base64url');
  run('INSERT INTO oauth_states(state, user_id, provider, created, back) VALUES(?,?,?,?,?)', state, 0, 'google_login', now(), '/me');
  const q = new URLSearchParams({ client_id: st.client_id, redirect_uri: st.redirect_uri, response_type: 'code',
    scope: 'openid email profile', access_type: 'online', prompt: 'select_account', state });
  return { url: G.auth() + '?' + q.toString() };
}

// ---------- a person connects ----------
export function list(userId) {
  return all('SELECT id, provider, account, status, created, last_used, error, scopes FROM connections WHERE user_id=? ORDER BY id', Number(userId))
    .map(c => { const missing = c.provider === 'google' && c.status === 'connected' ? missingScopes(c) : [];
      return { ...c, name: PROVIDERS[c.provider]?.name || c.provider, what: PROVIDERS[c.provider]?.what || '',
        missing_scopes: missing, needs_reconnect: missing.length > 0 }; });
}
export function hasGoogle(userId) { return !!get("SELECT 1 AS x FROM connections WHERE user_id=? AND provider='google' AND status='connected'", Number(userId)); }
// 1.1.42: a connection made before full management (read-only scopes, or with Gmail)
// is missing the manage scopes. Google reports email/profile in long form sometimes.
const SCOPE_ALIAS = { email: 'https://www.googleapis.com/auth/userinfo.email', profile: 'https://www.googleapis.com/auth/userinfo.profile' };
export function missingScopes(conn) {
  const granted = new Set(String(conn?.scopes || '').split(/\s+/).filter(Boolean));
  return CONNECT_SCOPES.filter(s => !granted.has(s) && !(SCOPE_ALIAS[s] && granted.has(SCOPE_ALIAS[s])));
}
export function googleNeedsReconnect(userId) {
  const rows = all("SELECT * FROM connections WHERE user_id=? AND provider='google' AND status='connected'", Number(userId));
  return rows.length > 0 && rows.every(c => missingScopes(c).length > 0);
}
export const RECONNECT_TEXT = 'Your Google account was connected with the old read-only permissions, so I cannot manage Calendar, Drive, Contacts, Tasks, YouTube, Sheets and Docs yet. Please reconnect Google on your page (Connected accounts → Connect Google) and approve the new permissions — then I can handle everything for you. Gmail is not included.';
export function startGoogle(userId, back = '/me') {
  if (!googleEnabled()) throw Object.assign(new Error('Google connect is turned off by the admin.'), { status: 409 });
  const st = googleSetup();
  if (!st.ready) throw Object.assign(new Error('Google connect is not set up yet. The admin adds a Google Client ID and secret in Settings → Connect accounts.'), { status: 409 });
  run('DELETE FROM oauth_states WHERE created<?', now() - 60 * 60000);   // 1.1.1: a connect try lives an hour (Google's consent + "unverified app" screens can take a while; 15 min ran out and the connect "didn't work")
  const state = crypto.randomBytes(24).toString('base64url');
  run('INSERT INTO oauth_states(state, user_id, provider, created, back) VALUES(?,?,?,?,?)', state, Number(userId), 'google', now(), back === '/' ? '/' : '/me');
  const q = new URLSearchParams({ client_id: st.client_id, redirect_uri: st.redirect_uri, response_type: 'code', scope: PROVIDERS.google.scopes.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state });
  return { url: G.auth() + '?' + q.toString() };
}
async function postForm(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString(), signal: AbortSignal.timeout(20000) });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {}
  if (!r.ok) { const e = new Error(`Google said ${r.status}${j.error ? ': ' + j.error + (j.error_description ? ' (' + j.error_description + ')' : '') : ''}`); e.status = r.status; e.gerr = j.error; throw e; }
  return j;
}
/** Google sends the person back here with ?code&state. Returns { back, account }. */
export async function finishGoogle({ code, state, error }) {
  const row = state ? get('SELECT * FROM oauth_states WHERE state=?', String(state)) : null;
  if (row) run('DELETE FROM oauth_states WHERE state=?', row.state);
  if (!row || now() - row.created > 60 * 60000) throw Object.assign(new Error('This connect link is old. Go back and tap Connect Google again.'), { status: 400 });
  if (error) throw Object.assign(new Error(error === 'access_denied' ? 'You said no on the Google page, so nothing was connected.' : 'Google said: ' + String(error).slice(0, 80)), { status: 400, back: row.back });
  const tok = await postForm(G.token(), { code: String(code || ''), client_id: setting('google_client_id'), client_secret: secret(SEC_CLIENT) || '', redirect_uri: redirectUri(), grant_type: 'authorization_code' });
  let account = '', sub = '', gname = '';
  try { const r = await fetch(G.userinfo(), { headers: { Authorization: 'Bearer ' + tok.access_token }, signal: AbortSignal.timeout(15000) }); const j = await r.json();
    if (r.ok) { account = String(j.email || '').slice(0, 200); sub = String(j.sub || '').slice(0, 255); gname = String(j.name || '').slice(0, 80);
      if (!account && sub) account = 'google:' + sub.slice(0, 24); } } catch {}
  // 1.1.25: a sign-in, not a connect — hand the identity to portal.js, which links it to a
  // phone-number account (after the number is proven) or signs that account straight in.
  if (row.provider === 'google_login') {
    if (!sub) throw Object.assign(new Error('Google did not tell us who that was, so nobody was signed in. Tap Sign in with Google and try again.'), { status: 502, back: '/me' });
    return { back: '/me', login: true, sub, email: account.startsWith('google:') ? '' : account, name: gname };
  }
  // 1.1.1: never save a connection with an empty account: the UNIQUE(user, provider, account) row then collided on
  // the NEXT connect and the whole connect failed with "Something went wrong". Say so plainly instead.
  if (!account) throw Object.assign(new Error('Google did not tell us which account that was, so nothing was saved. Tap Connect Google and try again.'), { status: 502, back: row.back });
  const t = now();
  const ex = get("SELECT * FROM connections WHERE user_id=? AND provider='google' AND account=?", row.user_id, account);
  const old = ex ? JSON.parse(secret(SEC_TOK(ex.id)) || '{}') : {};
  const id = ex ? ex.id : Number(run('INSERT INTO connections(user_id, provider, account, scopes, status, created, updated) VALUES(?,?,?,?,?,?,?)', row.user_id, 'google', account, tok.scope || '', 'connected', t, t).lastInsertRowid);
  setSecret(SEC_TOK(id), JSON.stringify({ access_token: tok.access_token, refresh_token: tok.refresh_token || old.refresh_token || '', expires_at: t + (Number(tok.expires_in) || 3600) * 1000 - 60000 }));
  rememberSecret(tok.access_token); if (tok.refresh_token) rememberSecret(tok.refresh_token);
  run("UPDATE connections SET status='connected', scopes=?, updated=?, error=NULL WHERE id=?", tok.scope || '', t, id);
  audit('user#' + row.user_id, 'connect.google', account ? account.replace(/^(.).*(@.*)$/, '$1…$2') : 'connected');
  // 1.1.25: connecting Google while signed in also proves this Google identity belongs to this
  // number, so "Sign in with Google" can find the account later (only if not linked elsewhere).
  if (sub) { try { run('UPDATE users SET google_sub=?, google_email=? WHERE id=? AND google_sub IS NULL', sub, account.startsWith('google:') ? '' : account, row.user_id); } catch {} }
  return { back: row.back, account };
}
export async function disconnect(userId, connId) {
  const c = get('SELECT * FROM connections WHERE id=? AND user_id=?', Number(connId), Number(userId));
  if (!c) throw Object.assign(new Error('Not found'), { status: 404 });
  const tok = JSON.parse(secret(SEC_TOK(c.id)) || '{}');
  if (c.provider === 'google' && (tok.refresh_token || tok.access_token)) await fetch(G.revoke() + '?token=' + encodeURIComponent(tok.refresh_token || tok.access_token), { method: 'POST', signal: AbortSignal.timeout(10000) }).catch(() => {});
  run('DELETE FROM secrets WHERE k=?', SEC_TOK(c.id)); run('DELETE FROM connections WHERE id=?', c.id);
  audit('user#' + userId, 'connect.removed', c.provider);
  return { ok: true };
}
whenRemoved((uid) => { for (const c of all('SELECT id FROM connections WHERE user_id=?', uid)) run('DELETE FROM secrets WHERE k=?', SEC_TOK(c.id)); run('DELETE FROM connections WHERE user_id=?', uid); });

// ---------- using it (1.1.42: full management, no Gmail) ----------
async function accessToken(c) {
  const tok = JSON.parse(secret(SEC_TOK(c.id)) || '{}');
  if (tok.access_token && tok.expires_at > now()) return tok.access_token;
  if (!tok.refresh_token) throw Object.assign(new Error(RECONNECT_TEXT), { reconnect: true });
  try {
    const j = await postForm(G.token(), { client_id: setting('google_client_id'), client_secret: secret(SEC_CLIENT) || '', refresh_token: tok.refresh_token, grant_type: 'refresh_token' });
    setSecret(SEC_TOK(c.id), JSON.stringify({ ...tok, access_token: j.access_token, expires_at: now() + (Number(j.expires_in) || 3600) * 1000 - 60000 }));
    rememberSecret(j.access_token);
    return j.access_token;
  } catch (e) {
    if (e.gerr === 'invalid_grant') { run("UPDATE connections SET status='expired', error=? WHERE id=?", 'Google ended this connection; connect again', c.id); throw Object.assign(new Error('Google ended this connection (it happens after 7 days while the Google app is in Testing). Connect again on your page.'), { reconnect: true }); }
    throw e;
  }
}
// Real Google service hosts differ per API; tests point MSA_GOOGLE_API_URL at one
// fake and every canonical path below lands there unchanged.
function resolveUrl(path) {
  const override = process.env.MSA_GOOGLE_API_URL;
  if (override) return override.replace(/\/+$/, '') + path;
  if (path.startsWith('/people/')) return 'https://people.googleapis.com' + path.slice('/people'.length);
  if (path.startsWith('/tasks/')) return 'https://tasks.googleapis.com' + path;
  if (path.startsWith('/sheets/')) return 'https://sheets.googleapis.com' + path.slice('/sheets'.length);
  if (path.startsWith('/docs/')) return 'https://docs.googleapis.com' + path.slice('/docs'.length);
  return 'https://www.googleapis.com' + path;   // calendar, drive, youtube, upload/*
}
async function gapi(c, method, path, { body, raw = false, contentType, timeout = 30000 } = {}) {
  const tokn = await accessToken(c);
  const headers = { Authorization: 'Bearer ' + tokn };
  let payload;
  if (body !== undefined) {
    if (Buffer.isBuffer(body) || typeof body === 'string') { payload = body; if (contentType) headers['Content-Type'] = contentType; }
    else { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  }
  const r = await fetch(resolveUrl(path), { method, headers, body: payload, signal: AbortSignal.timeout(timeout) });
  run('UPDATE connections SET last_used=? WHERE id=?', now(), c.id);
  if (raw) {
    const buf = Buffer.from(await r.arrayBuffer());
    if (!r.ok) throw new Error(googleErr(r.status, buf.toString('utf8')));
    return { buf, mime: r.headers.get('content-type') || '' };
  }
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {}
  if (!r.ok) throw new Error(googleErr(r.status, j.error?.message || t));
  return j;
}
function googleErr(status, msg) {
  const m = redact(String(msg || '')).slice(0, 200);
  if (status === 403 && /scope|permission|insufficient/i.test(m)) return `Google refused (${status}): ${m}. ${RECONNECT_TEXT}`;
  if (status === 403 && /quota|rateLimit|dailyLimit/i.test(m)) return `Google quota reached (${status}): ${m}. Try again later.`;
  return `Google ${status}: ${m}`;
}
const gget = (c, path) => gapi(c, 'GET', path);
const allConns = (userId) => all("SELECT * FROM connections WHERE user_id=? AND provider='google' AND status='connected' ORDER BY id", Number(userId));
const conns = (userId) => allConns(userId).filter(c => missingScopes(c).length === 0);
function conn(userId) {
  const rows = conns(userId);
  if (rows.length) return rows[0];
  if (allConns(userId).length) throw Object.assign(new Error(RECONNECT_TEXT), { reconnect: true });
  throw new Error('No Google account is connected for this person. They can connect one on their web page (Connected accounts).');
}
const enc = encodeURIComponent;
const clip = (s, n) => String(s ?? '').slice(0, n);

// ---------- reads (answer right away) ----------
export async function calendarUpcoming(userId, { days = 7, max = 15 } = {}) {
  const out = [];
  for (const c of conns(userId)) {
    const q = new URLSearchParams({ timeMin: new Date().toISOString(), timeMax: new Date(now() + Math.min(60, Math.max(1, days)) * 86400000).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: String(Math.min(50, max)) });
    const j = await gget(c, '/calendar/v3/calendars/primary/events?' + q);
    for (const e of j.items || []) out.push({ account: c.account, id: e.id, title: e.summary || '(no title)', start: e.start?.dateTime || e.start?.date, end: e.end?.dateTime || e.end?.date, where: e.location || '' });
  }
  if (!conns(userId).length) conn(userId);   // throws the plain reconnect / not-connected text
  return out.sort((a, b) => String(a.start).localeCompare(String(b.start))).slice(0, max);
}
export async function driveFind(userId, { name = '', max = 10 } = {}) {
  const c = conn(userId);
  const q = name ? `name contains '${String(name).replace(/['\\]/g, ' ').slice(0, 100)}' and trashed = false` : 'trashed = false';
  const j = await gget(c, '/drive/v3/files?' + new URLSearchParams({ q, pageSize: String(Math.min(25, max)), orderBy: 'modifiedTime desc', fields: 'files(id,name,mimeType,modifiedTime,size)' }));
  return (j.files || []).map(f => ({ account: c.account, id: f.id, name: f.name, type: f.mimeType, modified: f.modifiedTime, size: f.size ? Number(f.size) : null }));
}
const EXPORT_AS = { 'application/vnd.google-apps.document': 'text/plain', 'application/vnd.google-apps.spreadsheet': 'text/csv', 'application/vnd.google-apps.presentation': 'text/plain' };
export async function driveDownload(userId, fileId) {
  const c = conn(userId);
  const meta = await gget(c, `/drive/v3/files/${enc(fileId)}?fields=id,name,mimeType,size`);
  const exp = EXPORT_AS[meta.mimeType];
  const path = exp ? `/drive/v3/files/${enc(fileId)}/export?mimeType=${enc(exp)}` : `/drive/v3/files/${enc(fileId)}?alt=media`;
  const { buf, mime } = await gapi(c, 'GET', path, { raw: true, timeout: 120000 });
  if (buf.length > 25 * 1024 * 1024) throw new Error(`"${meta.name}" is ${Math.round(buf.length / 1048576)} MB — too big to send here (25 MB limit).`);
  return { name: meta.name || 'file', mime: exp || meta.mimeType || mime || 'application/octet-stream', buf };
}
export async function contactsSearch(userId, { query = '', max = 10 } = {}) {
  const c = conn(userId);
  const fields = 'names,emailAddresses,phoneNumbers';
  let people = [];
  if (String(query).trim()) {
    const j = await gget(c, '/people/v1/people:searchContacts?' + new URLSearchParams({ query: clip(query, 100), readMask: fields, pageSize: String(Math.min(25, max)) }));
    people = (j.results || []).map(r => r.person).filter(Boolean);
  } else {
    const j = await gget(c, '/people/v1/people/me/connections?' + new URLSearchParams({ personFields: fields, pageSize: String(Math.min(25, max)), sortOrder: 'LAST_MODIFIED_DESCENDING' }));
    people = j.connections || [];
  }
  return people.map(p => ({ resource_name: p.resourceName, name: p.names?.[0]?.displayName || '',
    phones: (p.phoneNumbers || []).map(x => x.value), emails: (p.emailAddresses || []).map(x => x.value) }));
}
export async function tasksLists(userId) {
  const c = conn(userId);
  const j = await gget(c, '/tasks/v1/users/@me/lists?maxResults=50');
  return (j.items || []).map(l => ({ id: l.id, title: l.title }));
}
export async function tasksList(userId, { list_id = '', max = 30 } = {}) {
  const c = conn(userId);
  let listId = list_id;
  if (!listId) { const lists = await tasksLists(userId); listId = lists[0]?.id; if (!listId) return { list_id: '', tasks: [] }; }
  const j = await gget(c, `/tasks/v1/lists/${enc(listId)}/tasks?` + new URLSearchParams({ maxResults: String(Math.min(100, max)), showCompleted: 'true' }));
  return { list_id: listId, tasks: (j.items || []).map(t => ({ id: t.id, title: t.title, status: t.status, due: t.due || null, notes: clip(t.notes, 200) })) };
}
export async function youtubeSearch(userId, { query, max = 8 } = {}) {
  const c = conn(userId);
  const j = await gget(c, '/youtube/v3/search?' + new URLSearchParams({ part: 'snippet', type: 'video', q: clip(query, 200), maxResults: String(Math.min(25, max)) }));
  return (j.items || []).map(v => ({ id: v.id?.videoId, title: v.snippet?.title, channel: v.snippet?.channelTitle, published: v.snippet?.publishedAt }));
}
export async function youtubeChannel(userId) {
  const c = conn(userId);
  const j = await gget(c, '/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true');
  const ch = (j.items || [])[0];
  if (!ch) return { channel: null, note: 'This Google account has no YouTube channel yet.' };
  return { channel: { id: ch.id, title: ch.snippet?.title, subscribers: ch.statistics?.subscriberCount, videos: ch.statistics?.videoCount, views: ch.statistics?.viewCount } };
}
export async function youtubeMyVideos(userId, { max = 15 } = {}) {
  const c = conn(userId);
  const ch = await gget(c, '/youtube/v3/channels?part=contentDetails&mine=true');
  const up = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!up) return { videos: [], note: 'This Google account has no YouTube channel yet.' };
  const j = await gget(c, '/youtube/v3/playlistItems?' + new URLSearchParams({ part: 'snippet,contentDetails', playlistId: up, maxResults: String(Math.min(50, max)) }));
  return { videos: (j.items || []).map(v => ({ id: v.contentDetails?.videoId, title: v.snippet?.title, published: v.contentDetails?.videoPublishedAt || v.snippet?.publishedAt })) };
}
export async function sheetsRead(userId, { spreadsheet_id, range = '' } = {}) {
  const c = conn(userId);
  const r = range ? `/values/${enc(range)}` : '';
  const j = range
    ? await gget(c, `/sheets/v4/spreadsheets/${enc(spreadsheet_id)}${r}`)
    : await gget(c, `/sheets/v4/spreadsheets/${enc(spreadsheet_id)}?includeGridData=false`);
  if (range) return { range: j.range, values: (j.values || []).slice(0, 100) };
  return { title: j.properties?.title, sheets: (j.sheets || []).map(s => s.properties?.title) };
}
export async function docsRead(userId, { document_id } = {}) {
  const c = conn(userId);
  const j = await gget(c, `/docs/v1/documents/${enc(document_id)}`);
  let text = '';
  for (const el of j.body?.content || []) for (const pe of el.paragraph?.elements || []) text += pe.textRun?.content || '';
  return { title: j.title, text: clip(text, 8000) };
}

// ---------- changes: YES first, then the server does it ----------
export const GOOGLE_ACTION_TTL_MS = 30 * 60000;
function expireGoogleActions() { run("UPDATE google_actions SET status='expired' WHERE status='pending_confirmation' AND expires<?", now()); }
export function pendingGoogleFor(userId) {
  expireGoogleActions();
  return get("SELECT * FROM google_actions WHERE user_id=? AND status='pending_confirmation' ORDER BY id DESC LIMIT 1", Number(userId)) || null;
}
/** A file this person has here (sent by them or made by the assistant), by token or name. */
export function findUserMedia(userId, ref) {
  const r = String(ref || '').trim();
  if (!r) return null;
  let row = get('SELECT * FROM media WHERE user_id=? AND token=?', Number(userId), r);
  if (!row) row = get("SELECT * FROM media WHERE user_id=? AND name LIKE ? AND file<>'' ORDER BY created DESC, rowid DESC LIMIT 1", Number(userId), '%' + r.replace(/[%_]/g, ' ') + '%');
  if (!row || !row.file || !fs.existsSync(row.file)) return null;
  return row;
}
/** The brain asks; the person confirms; only then does anything change. */
export function requestGoogleConfirmation(user, { summary, action, channel = 'text', chatId = null, ss = null } = {}) {
  const s = clip(summary, 500).trim();
  if (!s) throw Object.assign(new Error('Say exactly what would change.'), { status: 400 });
  run("UPDATE google_actions SET status='cancelled' WHERE user_id=? AND status='pending_confirmation'", user.id);
  const r = run(`INSERT INTO google_actions(user_id, summary, action, status, channel, chat_id, created, expires, ss_account_id, ss_to_phone, ss_from_number)
    VALUES(?,?,?,'pending_confirmation',?,?,?,?,?,?,?)`,
    user.id, s, JSON.stringify(action || {}), ['whatsapp', 'simplesender', 'web', 'juliet'].includes(channel) ? channel : 'text', chatId, now(), now() + GOOGLE_ACTION_TTL_MS,
    ss ? Number(ss.accountId ?? ss.ownerId ?? 0) : null, ss?.toPhone || null, ss?.fromNumber || null);
  const a = get('SELECT * FROM google_actions WHERE id=?', Number(r.lastInsertRowid));
  const text = `Please confirm:\n• ${s}\n\nReply YES and I will do it in your Google account, or NO to cancel. Nothing changes until you reply YES.`;
  enqueueText({ userId: user.id, text, kind: 'reply', channel: a.channel, chatId, ss });
  addMessage(user.id, 'assistant', text, null, chatId);
  audit('assistant', 'google.confirmation_asked', `#${a.id} for user ${user.id}: ${s.slice(0, 120)}`);
  return a;
}
/** The person's YES/NO (router). On YES the server executes and returns the result text. */
export async function decideGoogle(user, yes) {
  const a = pendingGoogleFor(user.id);
  if (!a) return null;
  if (!yes) {
    run("UPDATE google_actions SET status='cancelled', decided_at=? WHERE id=?", now(), a.id);
    audit('user#' + user.id, 'google.cancelled', `#${a.id}: ${a.summary.slice(0, 120)}`);
    return { action: a, yes: false, resultText: 'Okay, cancelled — nothing was changed in your Google account.' };
  }
  run("UPDATE google_actions SET status='confirmed', decided_at=? WHERE id=?", now(), a.id);
  audit('user#' + user.id, 'google.confirmed', `#${a.id}: ${a.summary.slice(0, 120)}`);
  try {
    const resultText = await executeGoogleAction(user.id, JSON.parse(a.action || '{}'));
    run("UPDATE google_actions SET status='done', result=? WHERE id=?", clip(resultText, 1000), a.id);
    audit('assistant', 'google.done', `#${a.id} for user ${user.id}: ${a.summary.slice(0, 120)}`);
    return { action: a, yes: true, resultText };
  } catch (e) {
    const resultText = `I tried, but Google did not do it: ${clip(e.message || e, 300)}`;
    run("UPDATE google_actions SET status='failed', result=? WHERE id=?", clip(resultText, 1000), a.id);
    audit('assistant', 'google.failed', `#${a.id} for user ${user.id}: ${clip(e.message || e, 160)}`);
    return { action: a, yes: true, resultText };
  }
}
function multipart(meta, buf, mime) {
  const b = 'msa-' + crypto.randomBytes(12).toString('hex');
  const head = Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${mime || 'application/octet-stream'}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${b}--\r\n`);
  return { body: Buffer.concat([head, buf, tail]), contentType: `multipart/related; boundary=${b}` };
}
const eventBody = (a) => ({ ...(a.title ? { summary: clip(a.title, 300) } : {}),
  ...(a.start ? { start: { dateTime: a.start } } : {}), ...(a.end ? { end: { dateTime: a.end } } : {}),
  ...(a.where ? { location: clip(a.where, 300) } : {}), ...(a.description ? { description: clip(a.description, 2000) } : {}) });
export async function executeGoogleAction(userId, a) {
  const c = conn(userId);
  switch (a.kind) {
    case 'calendar_create': {
      const j = await gapi(c, 'POST', '/calendar/v3/calendars/primary/events', { body: eventBody(a) });
      return `Done ✓ Event added to your calendar: "${j.summary || a.title}"${j.start?.dateTime ? ' at ' + j.start.dateTime : ''}.`;
    }
    case 'calendar_update': {
      const j = await gapi(c, 'PATCH', `/calendar/v3/calendars/primary/events/${enc(a.event_id)}`, { body: eventBody(a) });
      return `Done ✓ Event updated: "${j.summary || a.title || a.event_id}".`;
    }
    case 'calendar_delete': {
      await gapi(c, 'DELETE', `/calendar/v3/calendars/primary/events/${enc(a.event_id)}`);
      return `Done ✓ Event deleted from your calendar${a.title ? `: "${a.title}"` : ''}.`;
    }
    case 'drive_upload': {
      const m = findUserMedia(userId, a.media_token || a.file_name);
      if (!m) throw new Error('that file is no longer here — send it again and ask me to upload it');
      const buf = fs.readFileSync(m.file);
      const meta = { name: clip(a.name || m.name || 'file', 200), ...(a.folder_id ? { parents: [a.folder_id] } : {}) };
      const mp = multipart(meta, buf, a.mime || m.mime || 'application/octet-stream');
      const j = await gapi(c, 'POST', '/upload/drive/v3/files?uploadType=multipart&fields=id,name', { body: mp.body, contentType: mp.contentType, timeout: 180000 });
      return `Done ✓ Uploaded to your Google Drive: "${j.name || meta.name}".`;
    }
    case 'drive_create_folder': {
      const j = await gapi(c, 'POST', '/drive/v3/files?fields=id,name', { body: { name: clip(a.name, 200), mimeType: 'application/vnd.google-apps.folder', ...(a.parent_id ? { parents: [a.parent_id] } : {}) } });
      return `Done ✓ Folder created in your Drive: "${j.name || a.name}".`;
    }
    case 'drive_delete': {
      await gapi(c, 'PATCH', `/drive/v3/files/${enc(a.file_id)}`, { body: { trashed: true } });
      return `Done ✓ Moved to Drive trash${a.name ? `: "${a.name}"` : ''} (you can restore it from Drive trash).`;
    }
    case 'contacts_add': {
      const body = { names: [{ givenName: clip(a.name, 200) }],
        ...(a.phone ? { phoneNumbers: [{ value: clip(a.phone, 50) }] } : {}),
        ...(a.email ? { emailAddresses: [{ value: clip(a.email, 200) }] } : {}) };
      const j = await gapi(c, 'POST', '/people/v1/people:createContact', { body });
      return `Done ✓ Contact added: ${j.names?.[0]?.displayName || a.name}.`;
    }
    case 'contacts_update': {
      const cur = await gget(c, `/people/v1/${a.resource_name}?personFields=names,emailAddresses,phoneNumbers`);
      const fields = [];
      const body = { resourceName: a.resource_name, etag: cur.etag };
      if (a.name) { body.names = [{ givenName: clip(a.name, 200) }]; fields.push('names'); }
      if (a.phone) { body.phoneNumbers = [{ value: clip(a.phone, 50) }]; fields.push('phoneNumbers'); }
      if (a.email) { body.emailAddresses = [{ value: clip(a.email, 200) }]; fields.push('emailAddresses'); }
      if (!fields.length) throw new Error('nothing to change was given');
      const j = await gapi(c, 'PATCH', `/people/v1/${a.resource_name}:updateContact?updatePersonFields=${fields.join(',')}`, { body });
      return `Done ✓ Contact updated: ${j.names?.[0]?.displayName || a.name || a.resource_name}.`;
    }
    case 'tasks_add': {
      let listId = a.list_id;
      if (!listId) listId = (await tasksLists(userId))[0]?.id;
      if (!listId) throw new Error('no task list found in your Google account');
      const j = await gapi(c, 'POST', `/tasks/v1/lists/${enc(listId)}/tasks`, { body: { title: clip(a.title, 300), ...(a.notes ? { notes: clip(a.notes, 1000) } : {}), ...(a.due ? { due: a.due } : {}) } });
      return `Done ✓ Task added: "${j.title || a.title}".`;
    }
    case 'tasks_complete': {
      const j = await gapi(c, 'PATCH', `/tasks/v1/lists/${enc(a.list_id)}/tasks/${enc(a.task_id)}`, { body: { status: 'completed' } });
      return `Done ✓ Task completed: "${j.title || a.title || a.task_id}".`;
    }
    case 'tasks_delete': {
      await gapi(c, 'DELETE', `/tasks/v1/lists/${enc(a.list_id)}/tasks/${enc(a.task_id)}`);
      return `Done ✓ Task deleted${a.title ? `: "${a.title}"` : ''}.`;
    }
    case 'youtube_upload': {
      const m = findUserMedia(userId, a.media_token || a.file_name);
      if (!m) throw new Error('that video file is no longer here — send it again and ask me to upload it');
      const buf = fs.readFileSync(m.file);
      const privacy = ['private', 'unlisted', 'public'].includes(a.privacy) ? a.privacy : 'private';
      const meta = { snippet: { title: clip(a.title || m.name || 'Video', 100), description: clip(a.description, 5000) },
        status: { privacyStatus: privacy, selfDeclaredMadeForKids: false } };
      const mp = multipart(meta, buf, a.mime || m.mime || 'video/mp4');
      const j = await gapi(c, 'POST', '/upload/youtube/v3/videos?part=snippet,status', { body: mp.body, contentType: mp.contentType, timeout: 600000 });
      return `Done ✓ Video uploaded to your YouTube channel: "${j.snippet?.title || meta.snippet.title}" (${privacy}). YouTube may take a while to process it.`;
    }
    case 'sheets_append': {
      const j = await gapi(c, 'POST', `/sheets/v4/spreadsheets/${enc(a.spreadsheet_id)}/values/${enc(a.range || 'A1')}:append?valueInputOption=USER_ENTERED`,
        { body: { values: a.values || [] } });
      return `Done ✓ Added ${j.updates?.updatedRows ?? (a.values || []).length} row(s) to your sheet.`;
    }
    case 'sheets_update': {
      const j = await gapi(c, 'PUT', `/sheets/v4/spreadsheets/${enc(a.spreadsheet_id)}/values/${enc(a.range)}?valueInputOption=USER_ENTERED`,
        { body: { range: a.range, values: a.values || [] } });
      return `Done ✓ Sheet updated (${j.updatedCells ?? ''} cells).`.replace(' ()', '');
    }
    case 'docs_create': {
      const j = await gapi(c, 'POST', '/docs/v1/documents', { body: { title: clip(a.title || 'Untitled', 200) } });
      if (a.text) await gapi(c, 'POST', `/docs/v1/documents/${enc(j.documentId)}:batchUpdate`,
        { body: { requests: [{ insertText: { location: { index: 1 }, text: clip(a.text, 20000) } }] } });
      return `Done ✓ Google Doc created: "${j.title || a.title}".`;
    }
    case 'docs_append': {
      await gapi(c, 'POST', `/docs/v1/documents/${enc(a.document_id)}:batchUpdate`,
        { body: { requests: [{ insertText: { endOfSegmentLocation: {}, text: clip(a.text, 20000) } }] } });
      return `Done ✓ Text added to your Google Doc${a.title ? ` "${a.title}"` : ''}.`;
    }
    default: throw new Error('unknown Google action');
  }
}
