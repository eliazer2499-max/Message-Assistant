// 1.1.26: small "Admin" word at the bottom of the home page opening the admin login.
// 1.1.28 (FLS's final word): the temporary PIN sits WITH the admin login at /admin, not
// on the user main login; /admin shows "Sign in as user" (phone + temporary PIN, a
// people's session only) or "Sign in as admin" (username+password / texted admin code).
// A people's session (even the admin number) never opens admin. Settings organized; users see only admin-allowed options; when the assistant
// needs a login it does not have, it sends a one-time secure link to enter the PIN/password
// into the vault (never by text) — or the person adds the login in their account page;
// Sign in with Google for sites only when it is set up. Live Google/WhatsApp remain untested
// live (no real key/token here) — the check that settles Google: paste the one-time key,
// connect Google, ask the assistant to sign in to a site that offers Google sign-in.
import { setupEnv, until, client } from './helpers.js';
const ADMIN = '+16465550100';
setupEnv('v139', { MSA_ADMIN_PHONE: ADMIN });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const db = await import('../src/db.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const portal = await import('../src/portal.js');
const VAULT = await import('../src/vault.js');
const INTEG = await import('../src/integrations.js');
const { declarations, execTool } = await import('../src/tools/index.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
const A = '+17185550501', B = '+17185550502';
function approved(phone, name) { return users.approve(users.arrive({ phone, name, text: 'hi' }).user.id, 'test'); }
const ua = approved(A, 'Ay'), ub = approved(B, 'Bee');
auth.setPassword('admin-pass-139', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-139' });

async function rawPost(path, body) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const cookies = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || '']).join('\n');
  return { status: r.status, data: await r.json().catch(() => null), cookies };
}

test('home page: small Admin word, no Admin tab; main sign-in has no global temp PIN; /admin shows sign in as user or admin', async () => {
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /class="adminword">.*<a class="link small" id="adminWord" href="\/admin">Admin<\/a>/);   // 1.1.28 (1.1.41: Privacy/Terms links beside it)
  assert.doesNotMatch(html, /id="loginTabs"/);
  assert.ok(html.indexOf('id="adminWord"') > html.indexOf('id="loginHelp"'), 'Admin word is at the bottom of the card');
  assert.match(html, /id="adminLogin" class="hidden"/);
  const mainPart = html.slice(html.indexOf('id="login"'), html.indexOf('id="adminLogin"'));
  assert.doesNotMatch(mainPart, /id="fUserTemp"/, 'global temporary PIN is not on main sign-in (only at /admin)');
  assert.match(mainPart, /id="tmpPinOffer" class="hidden"/, '1.1.52 per-person temporary PIN offer starts hidden, shown only for accounts that have one');
  const adminPart = html.slice(html.indexOf('id="adminLogin"'), html.indexOf('id="loginMsg"'));
  assert.match(adminPart, /Sign in as user/);
  assert.match(adminPart, /id="fUserTemp"/, 'temp PIN under Sign in as user');
  assert.match(adminPart, /Sign in as admin/);
  assert.match(adminPart, /Sign in as Admin/);
  assert.match(adminPart, /Get text message/);
  const me = await (await fetch(base + '/me')).text();
  assert.match(me, /class="adminword">.*<a class="link small" href="\/admin">Admin<\/a>/);   // 1.1.28 (1.1.41: Privacy/Terms links beside it)
  assert.match(me, /Add a login/, 'account page offers adding a login in the vault');
});

test('temporary password logs in as the user only — admin number too; admin APIs refuse', async () => {
  portal.setTempPassword('temp-code-139', 10, 'admin');
  // non-admin number: user session only, no admin cookie
  const r1 = await rawPost('/api/u/login/temp', { phone: A, password: 'temp-code-139' });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.is_admin, false);
  assert.match(r1.cookies, /msa_uid=/);
  assert.doesNotMatch(r1.cookies, /msa_sid=/, 'non-admin temp login must not open admin');
  // admin number: STILL a people's session only (1.1.28 reversal) — no admin cookie,
  // lands on their own page, and the admin APIs refuse that session
  const r2 = await rawPost('/api/u/login/temp', { phone: ADMIN, password: 'temp-code-139' });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.equal(r2.data.is_admin, false);
  assert.equal(r2.data.go, '/me');
  assert.match(r2.cookies, /msa_uid=/); assert.doesNotMatch(r2.cookies, /msa_sid=/, 'temp password never opens admin');
  const uid = /msa_uid=([^;]+)/.exec(r2.cookies)[1];
  const dash = await fetch(base + '/api/settings', { headers: { Cookie: 'msa_uid=' + uid } });
  assert.notEqual(dash.status, 200, 'admin API refuses a people session');
  const audit = db.all("SELECT action FROM audit WHERE action IN ('login.temp_admin','login.admin_number')");
  assert.equal(audit.length, 0, 'no admin-via-people-login is ever recorded');
  // wrong code: refused, no cookies of either kind that work
  const r3 = await rawPost('/api/u/login/temp', { phone: ADMIN, password: 'wrong-code' });
  assert.equal(r3.status, 401);
  assert.doesNotMatch(r3.cookies, /msa_sid=[^;]/);
  portal.cancelTempPassword('admin');
});

test('admin-number setting empty = temp password is still a plain user login', async () => {
  const saved = db.setting('admin_phones');
  db.setSetting('admin_phones', '');
  portal.setTempPassword('temp-code-139b', 10, 'admin');
  const r = await rawPost('/api/u/login/temp', { phone: ADMIN, password: 'temp-code-139b' });
  assert.equal(r.status, 200);
  assert.equal(r.data.is_admin, false, 'no admin numbers set: temp code is a plain user login');
  assert.doesNotMatch(r.cookies, /msa_sid=/);
  portal.cancelTempPassword('admin');
  db.setSetting('admin_phones', saved);
});

test('PIN login is a people session for everyone, admin number included; admin APIs refuse', async () => {
  const texts = (p) => ch.sent.filter(s => s.phone === p && s.text).map(s => s.text);
  async function pinLogin(phone) {
    db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
    const before = texts(phone).length;
    await rawPost('/api/u/login/code', { phone });
    const t = await until(() => texts(phone).slice(before).find(x => /code is \d{6}/.test(x)), 5000, 'PIN text');
    return rawPost('/api/u/login/verify', { phone, code: /(\d{6})/.exec(t)[1] });
  }
  const rAdmin = await pinLogin(ADMIN);
  assert.equal(rAdmin.data.is_admin, false); assert.doesNotMatch(rAdmin.cookies, /msa_sid=/, 'PIN never opens admin');
  const uid = /msa_uid=([^;]+)/.exec(rAdmin.cookies)[1];
  assert.notEqual((await fetch(base + '/api/settings', { headers: { Cookie: 'msa_uid=' + uid } })).status, 200);
  const rUser = await pinLogin(B);
  assert.equal(rUser.data.is_admin, false); assert.doesNotMatch(rUser.cookies, /msa_sid=/);
});

test('Settings tab organized: section chips, admin phones in People & accounts, every 1.1.25 control still there', async () => {
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /id="setMenu"/); assert.match(html, /id="setJump"/);   // 1.1.41: Settings menu + subpages (was 1.1.28 sticky drop-down over one long page)
  for (const id of ['accountsCard', 'brainCard', 'whatsappCard', 'googleCard', 'setForm', 'updCard', 'adminPwCard', 'activityCard'])
    assert.ok(html.includes(`id="${id}"`), 'settings section: ' + id);
  const accounts = html.slice(html.indexOf('id="accountsCard"'), html.indexOf('id="brainCard"'));
  assert.match(accounts, /Admin phone number\(s\)/);
  assert.match(accounts, /id="adminPhones"/);
  assert.match(accounts, /data-s="create_account_enabled"/);
  assert.match(accounts, /data-s="vault_enabled"/);
  // every data-s control from 1.1.25 is still reachable (plus the two new switches)
  const controls = [...html.matchAll(/data-s="([a-z_]+)"/g)].map(m => m[1]);
  for (const k of ['new_accounts_approval', 'login_otp_enabled', 'login_password_enabled', 'login_google_enabled',
    'brain_key_policy', 'allow_own_ai_keys', 'whatsapp_connect_enabled', 'google_connect_enabled',
    'assistant_name', 'timezone', 'waiting_text', 'welcome_text', 'busy_text', 'daily_limit', 'max_parallel',
    'max_steps', 'tool_rounds', 'fast_chat', 'reactions', 'expired_text', 'model', 'browser_enabled',
    'browser_job_seconds', 'portal_enabled', 'update_notify', 'alert_webhook', 'connection_texts',
    'vault_enabled', 'create_account_enabled'])
    assert.ok(controls.includes(k), 'control still reachable: ' + k);
  const settings = (await adm.get('/api/settings')).data.settings;
  assert.equal(settings.vault_enabled, '1'); assert.equal(settings.create_account_enabled, '1');
});

test('only admin-allowed options: create-account and vault switches hide + refuse; login methods carry the flags', async () => {
  let me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.create_account, true); assert.equal(me.login.vault, true);
  await adm.post('/api/settings', { create_account_enabled: '0', vault_enabled: '0' });
  me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.create_account, false, 'sign-in page hides Create new account');
  assert.equal(me.login.vault, false);
  const c = client(base);
  assert.equal((await c.post('/api/u/create-account', { phone: '+17185550599', name: 'Nope' })).status, 403);
  // vault tools leave the brain's tool list; exec refuses too
  const names = declarations(undefined, ua).map(t => t.name);
  for (const n of ['vault_list', 'vault_api', 'browser_login', 'vault_request_login'])
    assert.ok(!names.includes(n), n + ' not offered while vault is off');
  assert.match((await execTool('vault_list', {}, { userId: ua.id })).error, /turned off/);
  // signed-in page flags + vault API refuse
  const signed = client(base);
  portal.setTempPassword('temp-code-139c', 10, 'admin');
  await signed.post('/api/u/login/temp', { phone: A, password: 'temp-code-139c' });
  portal.cancelTempPassword('admin');
  const my = (await signed.get('/api/u/me')).data;
  assert.equal(my.vault_enabled, false, 'vault card hides on the account page');
  assert.equal((await signed.get('/api/u/vault')).status, 403);
  assert.equal((await signed.post('/api/u/vault', { kind: 'login', label: 'X', secret: 'pw-123456' })).status, 403);
  await adm.post('/api/settings', { create_account_enabled: '1', vault_enabled: '1' });
  me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.create_account, true); assert.equal(me.login.vault, true);
});

test('secure entry link: assistant sends it, secret lands sealed in the vault, link burns, never in chat/logs', async () => {
  const before = ch.sent.length;
  const r = await execTool('vault_request_login', { label: 'Chase bank', site: 'chase.com' }, { userId: ua.id, channel: 'text' });
  assert.equal(r.sent, true, JSON.stringify(r));
  const sent = await until(() => ch.sent.slice(before).find(s => s.phone === A && /vault-entry\//.test(s.text || '')), 5000, 'secure link text');
  assert.ok(sent, 'the secure link was texted to the person');
  assert.match(sent.text, /Never send your password by text/);
  const tok = /\/vault-entry\/([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  // the entry page + info endpoint show only the label/site
  const page = await fetch(base + '/vault-entry/' + tok);
  assert.equal(page.status, 200); assert.match(await page.text(), /Secure entry/);
  const info = await (await fetch(base + '/api/vault-entry/' + tok)).json();
  assert.equal(info.label, 'Chase bank'); assert.equal(info.site, 'chase.com');
  assert.ok(!JSON.stringify(info).includes(tok));
  // redeem: saved sealed, usable by browser_login's lookup, secret nowhere readable
  const secret = 'chase-pin-9876';
  const done = await rawPost('/api/vault-entry/' + tok, { username: 'ay-user', secret });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const entry = VAULT.findEntry(ua.id, 'Chase bank');
  assert.ok(entry && entry.username === 'ay-user' && entry.site === 'chase.com');
  assert.equal(VAULT.secretOf(entry.id), secret, 'browser_login can use it server-side');
  assert.ok(!JSON.stringify(VAULT.listEntries(ua.id)).includes(secret), 'list never shows the secret');
  const auditDump = JSON.stringify(db.all('SELECT actor, action, detail FROM audit'));
  assert.ok(!auditDump.includes(secret), 'secret never in Activity');
  assert.match(auditDump, /vault\.link_created/); assert.match(auditDump, /vault\.link_used/);
  const chatDump = JSON.stringify(db.all('SELECT text FROM messages WHERE user_id=?', ua.id));
  assert.ok(!chatDump.includes(secret), 'secret never in chat history');
  // single-use: second redeem + info are refused
  assert.equal((await rawPost('/api/vault-entry/' + tok, { username: 'x', secret: 'y' })).status, 410);
  assert.equal((await fetch(base + '/api/vault-entry/' + tok)).status, 410);
  // expired link refused
  const link2 = VAULT.createEntryLink(ua.id, { label: 'Old bank' });
  db.run('UPDATE vault_entry_links SET expires=? WHERE user_id=?', Date.now() - 1000, ua.id);
  assert.throws(() => VAULT.entryLinkInfo(link2.token), /old or was already used/);
  // a new link replaces the old live one (one at a time per person)
  const l3 = VAULT.createEntryLink(ub.id, { label: 'Bee bank' });
  const l4 = VAULT.createEntryLink(ub.id, { label: 'Bee bank' });
  assert.throws(() => VAULT.entryLinkInfo(l3.token), /old or was already used/);
  assert.equal(VAULT.entryLinkInfo(l4.token).label, 'Bee bank');
  // redeeming does not sign anyone in
  const done2 = await rawPost('/api/vault-entry/' + l4.token, { username: 'bee', secret: 'bee-pw-1234' });
  assert.equal(done2.status, 200);
  assert.doesNotMatch(done2.cookies, /msa_(uid|sid)=[^;]/, 'entry link never creates a session');
});

test('account page add-a-login still works (vault add), sealed and listed by label only', async () => {
  const signed = client(base);
  portal.setTempPassword('temp-code-139d', 10, 'admin');
  await signed.post('/api/u/login/temp', { phone: B, password: 'temp-code-139d' });
  portal.cancelTempPassword('admin');
  const add = await signed.post('/api/u/vault', { kind: 'login', label: 'Cloudflare', site: 'dash.cloudflare.com', username: 'bee@example.com', secret: 'cf-pw-5555' });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const list = (await signed.get('/api/u/vault')).data.entries;
  assert.ok(list.some(e => e.label === 'Cloudflare'));
  assert.ok(!JSON.stringify(list).includes('cf-pw-5555'));
});

test('Google sign-in for sites: not offered until set up for this person; offered when set up', async () => {
  const names = () => declarations(undefined, ua).map(t => t.name);
  assert.ok(!names().includes('browser_login_google'), 'not set up: not offered');
  assert.match((await execTool('browser_login_google', {}, { userId: ua.id })).error, /not set up/);
  assert.equal(INTEG.googleLoginForSites(ua), false);
  // set up: one-time key + Google sign-in switch + this person's Google linked
  INTEG.setGoogleClient({ client_id: '123456-test.apps.googleusercontent.com', client_secret: 'test-secret-139' });
  await adm.post('/api/settings', { login_google_enabled: '1' });
  assert.equal(INTEG.googleLoginForSites(users.userById(ua.id)), false, 'key alone is not enough — the person must have Google');
  db.run('UPDATE users SET google_sub=? WHERE id=?', 'sub-ay-139', ua.id);
  assert.equal(INTEG.googleLoginForSites(users.userById(ua.id)), true);
  assert.ok(declarations(undefined, users.userById(ua.id)).map(t => t.name).includes('browser_login_google'),
    'set up: offered to the brain');
  assert.ok(!declarations(undefined, ub).map(t => t.name).includes('browser_login_google'),
    'not offered to a person without Google');
  await adm.post('/api/settings', { login_google_enabled: '0' });
  assert.equal(INTEG.googleLoginForSites(users.userById(ua.id)), false, 'admin switch off: not offered again');
  db.run('UPDATE users SET google_sub=NULL WHERE id=?', ua.id);
});
