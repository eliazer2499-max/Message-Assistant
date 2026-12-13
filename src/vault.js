// 1.1.4: the secure vault. A person saves ANY account here — a website login, an API token, any secret —
// from their own page. The secret itself is sealed in the secrets table (same encryption as the AI keys);
// this table holds only the label and the non-secret fields. Rules, by design:
//  - a secret is NEVER shown again (not on the page, not in a chat, not to the assistant's brain);
//  - the assistant can list the NAMES (so it knows what it can use) and can have a login FILLED IN by
//    browser_login, which reads the sealed value server-side and types it straight into the page.
import { all, get, run, now, secret, setSecret, audit, setting } from './db.js';
import { token, sha256 } from './crypto.js';
import { whenRemoved } from './users.js';

// 1.1.26: the admin's switch. Off = the vault card leaves the person's page and the assistant
// is not offered the vault tools at all (people only see what the admin allows).
export const vaultEnabled = () => setting('vault_enabled') !== '0';
export function assertVaultEnabled() {
  if (!vaultEnabled()) throw Object.assign(new Error('The secure vault is turned off by the admin.'), { status: 403 });
}

const SEC = (id) => 'vault_' + id;
export const KINDS = ['login', 'token', 'secret'];
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

export function addEntry(userId, b = {}) {
  const kind = KINDS.includes(b.kind) ? b.kind : 'login';
  const label = clean(b.label, 80); if (!label) throw Object.assign(new Error('Give it a label, e.g. "Cloudflare" or "Chase bank"'), { status: 400 });
  const value = String(b.secret ?? '').trim(); if (!value) throw Object.assign(new Error('Paste the password, token or secret to store'), { status: 400 });
  if (value.length > 4000) throw Object.assign(new Error('That is too long for one vault entry'), { status: 400 });
  const t = now();
  const r = run('INSERT INTO vault_entries(user_id, label, kind, site, username, created, updated) VALUES(?,?,?,?,?,?,?)',
    Number(userId), label, kind, clean(b.site, 200) || null, clean(b.username, 200) || null, t, t);
  const id = Number(r.lastInsertRowid);
  setSecret(SEC(id), value);
  audit('user#' + userId, 'vault.added', `"${label}" (${kind})`);
  return entryRow(id);
}
export function entryRow(id) { return get('SELECT * FROM vault_entries WHERE id=?', Number(id)); }
/** What anyone (page, assistant) may see: everything EXCEPT the secret. */
export function listEntries(userId) {
  return all('SELECT id, label, kind, site, username, created, updated FROM vault_entries WHERE user_id=? ORDER BY id', Number(userId))
    .map(r => ({ ...r, has_secret: !!secret(SEC(r.id)) }));
}
/** Find one of THIS person's entries by id or by (part of) its label. Internal. */
export function findEntry(userId, idOrLabel) {
  const rows = all('SELECT * FROM vault_entries WHERE user_id=? ORDER BY id', Number(userId));
  const byId = rows.find(r => r.id === Number(idOrLabel));
  if (byId) return byId;
  const q = String(idOrLabel || '').trim().toLowerCase();
  if (!q) return null;
  return rows.find(r => r.label.toLowerCase() === q) || rows.find(r => r.label.toLowerCase().includes(q)) || null;
}
/** The sealed value. SERVER-SIDE ONLY: browser_login uses it; it is never returned to a page or the model. */
export function secretOf(id) { return secret(SEC(Number(id))); }
export function removeEntry(userId, id) {
  const r = entryRow(id); if (!r || Number(r.user_id) !== Number(userId)) throw Object.assign(new Error('That entry is gone'), { status: 404 });
  run('DELETE FROM vault_entries WHERE id=?', r.id);
  setSecret(SEC(r.id), '');
  audit('user#' + userId, 'vault.removed', `"${r.label}"`);
  return { ok: true };
}
/** A person was removed from the system: their vault goes with them. */
export function forgetUser(userId) {
  for (const r of all('SELECT id FROM vault_entries WHERE user_id=?', Number(userId))) setSecret(SEC(r.id), '');
  run('DELETE FROM vault_entries WHERE user_id=?', Number(userId));
  run('DELETE FROM vault_entry_links WHERE user_id=?', Number(userId));
}

// ---------- 1.1.26: the secure entry link ----------
// When a person asks the assistant to sign in somewhere and the login is NOT in the vault,
// the assistant must never ask for the password in chat. Instead it sends a one-time secure
// link (FLS's explicit exception to the no-links rule — it is this system's own page): the
// person opens it, types username + password/PIN there, and it is saved sealed in their
// vault. The token is single-use, expires in 30 minutes, and is bound to that person and
// that label/site; only its hash is stored. Entering a secret there signs nobody in to
// Message Assistant, and the secret never reaches the chat, the model, or the logs.
export const ENTRY_LINK_TTL = 30 * 60000;
export function createEntryLink(userId, b = {}) {
  assertVaultEnabled();
  const kind = KINDS.includes(b.kind) ? b.kind : 'login';
  const label = clean(b.label, 80);
  if (!label) throw Object.assign(new Error('Which account is it for? Give a label, e.g. "Chase bank".'), { status: 400 });
  const site = clean(b.site, 200) || null;
  run('DELETE FROM vault_entry_links WHERE expires<? OR (user_id=? AND used_at IS NULL)', now(), Number(userId));   // one live link per person
  const raw = token(32);
  run('INSERT INTO vault_entry_links(id, user_id, label, kind, site, created, expires) VALUES(?,?,?,?,?,?,?)',
    sha256(raw), Number(userId), label, kind, site, now(), now() + ENTRY_LINK_TTL);
  audit('user#' + userId, 'vault.link_created', `secure entry link for "${label}" (${kind})`);
  return { token: raw, label, kind, site, expires: now() + ENTRY_LINK_TTL };
}
function linkRow(raw) {
  if (!raw || String(raw).length < 20) return null;
  return get('SELECT * FROM vault_entry_links WHERE id=?', sha256(String(raw))) || null;
}
/** What the entry page may show before anything is typed: the label/site only. */
export function entryLinkInfo(raw) {
  const r = linkRow(raw);
  if (!r || r.used_at || r.expires < now())
    throw Object.assign(new Error('This secure link is old or was already used. Ask the assistant for a new one.'), { status: 410 });
  return { label: r.label, kind: r.kind, site: r.site, expires: r.expires };
}
/** Save what the person typed on the entry page, sealed, and burn the link. */
export function redeemEntryLink(raw, b = {}) {
  const info = entryLinkInfo(raw);                       // throws 410 when old/used
  const r = linkRow(raw);
  const entry = addEntry(r.user_id, { kind: info.kind, label: info.label, site: info.site,
    username: b.username, secret: b.secret });
  run('UPDATE vault_entry_links SET used_at=? WHERE id=?', now(), r.id);
  audit('user#' + r.user_id, 'vault.link_used', `login for "${info.label}" saved from the secure link`);
  return { ok: true, label: info.label, entry_id: entry.id };
}
whenRemoved((uid) => forgetUser(uid));
