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
export const KINDS = ['login', 'token', 'secret', 'card'];
// 1.1.44: payment card in the vault (admin switch). Number/expiry/CVC are sealed like every
// secret; only brand + last-4 + expiry month/year are ever shown — to the page, the admin, or
// the assistant's brain. Checkout fill happens server-side after the person's YES (tools).
export const cardEnabled = () => vaultEnabled() && setting('vault_card_enabled') !== '0';
export function luhnOk(digits) {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) { let d = digits.charCodeAt(i) - 48; if (alt) { d *= 2; if (d > 9) d -= 9; } sum += d; alt = !alt; }
  return digits.length >= 13 && sum % 10 === 0;
}
export function cardBrand(d) {
  if (/^4/.test(d)) return 'Visa'; if (/^(5[1-5]|2[2-7])/.test(d)) return 'Mastercard';
  if (/^3[47]/.test(d)) return 'Amex'; if (/^6/.test(d)) return 'Discover'; return 'Card';
}
export function addCard(userId, b = {}) {
  if (!cardEnabled()) throw Object.assign(new Error('Payment cards in the vault are turned off by the admin.'), { status: 403 });
  const number = String(b.number || '').replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(number) || !luhnOk(number))
    throw Object.assign(new Error('That card number does not look right — check it and try again.'), { status: 400 });
  const exp = String(b.expiry || '').trim();
  const m = exp.match(/^(0?[1-9]|1[0-2])\s*[/-]\s*(\d{2}|\d{4})$/);
  if (!m) throw Object.assign(new Error('Expiry must look like MM/YY, e.g. 08/28.'), { status: 400 });
  const mm = String(Number(m[1])).padStart(2, '0'); const yyyy = m[2].length === 2 ? '20' + m[2] : m[2];
  const end = new Date(Number(yyyy), Number(mm), 1).getTime();
  if (end <= now()) throw Object.assign(new Error('That card is expired.'), { status: 400 });
  const cvc = String(b.cvc || '').trim();
  if (!/^\d{3,4}$/.test(cvc)) throw Object.assign(new Error('The security code (CVC) is the 3–4 digits on the card.'), { status: 400 });
  const name = clean(b.name, 80); if (!name) throw Object.assign(new Error('Type the name on the card.'), { status: 400 });
  const brand = cardBrand(number), last4 = number.slice(-4);
  const label = clean(b.label, 80) || `${brand} •••• ${last4}`;
  const t = now();
  const r = run('INSERT INTO vault_entries(user_id, label, kind, site, username, created, updated, card_last4, card_brand, card_exp) VALUES(?,?,?,?,?,?,?,?,?,?)',
    Number(userId), label, 'card', null, null, t, t, last4, brand, `${mm}/${yyyy.slice(2)}`);
  const id = Number(r.lastInsertRowid);
  setSecret(SEC(id), JSON.stringify({ number, expiry: `${mm}/${yyyy.slice(2)}`, exp_month: mm, exp_year: yyyy, cvc, name }));
  audit('user#' + userId, 'vault.card_added', `${brand} card ending ${last4} saved in the vault (sealed)`);
  return listEntries(userId).find(e => e.id === id);
}
/** Server-side only, for checkout fill after YES. Never returned to page/model. */
export function cardSecretOf(id) { try { return JSON.parse(secret(SEC(Number(id))) || 'null'); } catch { return null; } }
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

export function addEntry(userId, b = {}) {
  if (b.kind === 'card') return addCard(userId, b);   // 1.1.44: cards go through validation, never the generic secret path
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
  return all('SELECT id, label, kind, site, username, created, updated, card_last4, card_brand, card_exp FROM vault_entries WHERE user_id=? ORDER BY id', Number(userId))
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
/** 1.1.49: edit an entry from the Secure Vault section. Label/site/username
 *  always; a new secret only when one is typed (blank = keep the sealed one).
 *  Cards: label only here — change a card by removing + adding (number/CVC
 *  are never re-typed into an edit form). Kind never changes. */
export function updateEntry(userId, id, b = {}) {
  const r = entryRow(id);
  if (!r || Number(r.user_id) !== Number(userId)) throw Object.assign(new Error('That entry is gone'), { status: 404 });
  const label = b.label !== undefined ? clean(b.label, 80) : r.label;
  if (!label) throw Object.assign(new Error('Give it a label, e.g. "Cloudflare" or "Chase bank"'), { status: 400 });
  if (r.kind === 'card') {
    run('UPDATE vault_entries SET label=?, updated=? WHERE id=?', label, now(), r.id);
    audit('user#' + userId, 'vault.updated', `"${label}" (card label)`);
    return listEntries(userId).find(e => e.id === r.id);
  }
  const site = b.site !== undefined ? (clean(b.site, 200) || null) : r.site;
  const username = b.username !== undefined ? (clean(b.username, 200) || null) : r.username;
  const value = String(b.secret ?? '').trim();
  if (value.length > 4000) throw Object.assign(new Error('That is too long for one vault entry'), { status: 400 });
  run('UPDATE vault_entries SET label=?, site=?, username=?, updated=? WHERE id=?', label, site, username, now(), r.id);
  if (value) setSecret(SEC(r.id), value);
  audit('user#' + userId, 'vault.updated', `"${label}" (${r.kind})${value ? ' — secret replaced (sealed)' : ''}`);
  return listEntries(userId).find(e => e.id === r.id);
}
/** 1.1.49: is this entry sealed + usable? Never returns/shows the secret.
 *  (A live sign-in test would need the site; this proves the sealed value is
 *  present and readable server-side, which is what browser_login/vault_api use.) */
export function testEntry(userId, id) {
  const r = entryRow(id);
  if (!r || Number(r.user_id) !== Number(userId)) throw Object.assign(new Error('That entry is gone'), { status: 404 });
  let ok = false, detail = '';
  if (r.kind === 'card') {
    const c = cardSecretOf(r.id);
    ok = !!(c && c.number && luhnOk(String(c.number)) && c.cvc);
    detail = ok ? `${r.card_brand || 'Card'} ending ${r.card_last4 || ''} is sealed and ready for checkout after your YES.` : 'This card is not readable any more — remove it and add it again.';
  } else {
    const v = secretOf(r.id);
    ok = !!v;
    detail = ok ? `"${r.label}" is sealed and the assistant can use it (the secret itself is never shown).` : `"${r.label}" has no sealed secret any more — edit it and paste the secret again.`;
  }
  audit('user#' + userId, 'vault.tested', `"${r.label}" (${r.kind}): ${ok ? 'sealed ✓' : 'not readable'}`);
  return { ok, message: (ok ? 'Works ✓ ' : 'Problem: ') + detail };
}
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
  const kind = KINDS.includes(b.kind) && b.kind !== 'card' ? b.kind : 'login';   // cards are added on the person's own page, never by link/chat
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
