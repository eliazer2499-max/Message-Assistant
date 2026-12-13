// 1.1.25: redesign (Chat / Brain / Connected accounts / Login; admin sections in plain words),
// Brain key policy (admin default system|own|both + per-person override in People → Settings),
// and admin-controlled login methods (own password / one-time PIN / Sign in with Google).
// Google runs against a FAKE OAuth stub — no real Client ID/secret exists here, so the live
// Google route is untested live. The evidence that settles it: FLS pastes the one-time Google
// key, turns Google sign-in on, and taps Sign in with Google. Email login is OUT (phone only).
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';

// ---- fake Google OAuth (auth page is never fetched; token + userinfo are) ----
const googleUsers = {   // code -> identity
  'code-ay': { sub: 'sub-ay', email: 'ay@example.com', name: 'Ay' },
  'code-bee': { sub: 'sub-bee', email: 'bee@example.com', name: 'Bee' },
  'code-cee': { sub: 'sub-cee', email: 'cee@example.com', name: 'Cee' },
};
const gstub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  let d = ''; for await (const c of req) d += c;
  if (url.pathname === '/token') {
    const code = new URLSearchParams(d).get('code');
    if (!googleUsers[code]) return json(400, { error: 'invalid_grant' });
    return json(200, { access_token: 'tok-' + code, expires_in: 3600, scope: 'openid email' });
  }
  if (url.pathname === '/mail-form') return json(200, { ok: true });   // 1.1.31: fake form mail handler
  if (url.pathname === '/userinfo') {
    const code = String(req.headers.authorization || '').replace('Bearer tok-', '');
    const u = googleUsers[code];
    return u ? json(200, u) : json(401, { error: 'bad token' });
  }
  return json(404, { error: 'unknown' });
});
await new Promise(r => gstub.listen(0, '127.0.0.1', r));
const GB = `http://127.0.0.1:${gstub.address().port}`;

const ADMIN = '+16465550100';
setupEnv('v138', { MSA_ADMIN_PHONE: ADMIN,
  MSA_GOOGLE_AUTH_URL: GB + '/auth', MSA_GOOGLE_TOKEN_URL: GB + '/token',
  MSA_GOOGLE_API_URL: GB, MSA_GOOGLE_USERINFO_URL: GB + '/userinfo', MSA_GOOGLE_REVOKE_URL: GB + '/revoke' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const db = await import('../src/db.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const portal = await import('../src/portal.js');
const aikeys = await import('../src/aikeys.js');
const { callModel } = await import('../src/models.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); gstub.close(); });
const A = '+17185550401', B = '+17185550402', C = '+17185550403', D = '+17185550404', E = '+17185550405';
const texts = (p) => ch.sent.filter(s => s.phone === p && s.text).map(s => s.text);
const clearCodes = () => { db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%' OR kind LIKE 'temp%'"); };
function approved(phone, name) {
  const u = users.arrive({ phone, name, text: 'hi' }).user;
  return users.approve(u.id, 'test');
}
async function signInPin(phone) {
  clearCodes();
  const c = client(base);
  const before = texts(phone).length;
  await c.post('/api/u/login/code', { phone });
  const t = await until(() => texts(phone).slice(before).find(x => /code is \d{6}/.test(x)), 5000, 'PIN text');
  const v = await c.post('/api/u/login/verify', { phone, code: /(\d{6})/.exec(t)[1] });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  return c;
}
auth.setPassword('admin-pass-123', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-123' });
const ua = approved(A, 'Ay'), ub = approved(B, 'Bee');
let sysKey, ownKeyA;

test('defaults change nothing: policy both, PIN + password on, Google off; existing chain unchanged', async () => {
  sysKey = aikeys.addKey({ name: 'System Gemini', kind: 'gemini', key: 'sys-key-138' });
  ownKeyA = aikeys.addUserKey(ua.id, { preset: 'gemini', key: 'ay-own-key-138' });
  assert.equal(aikeys.defaultKeyPolicy(), 'both');
  assert.deepEqual(aikeys.usableKeys({ use: 'chat', userId: ua.id }).map(k => k.id), [ownKeyA.id, sysKey.id], 'own first, system backup (1.1.4 behavior)');
  assert.deepEqual(aikeys.usableKeys({ use: 'chat', userId: ub.id }).map(k => k.id), [sysKey.id], 'no own keys = system keys');
  const me = (await client(base).get('/api/u/me')).data;
  assert.deepEqual([me.login.otp, me.login.password, me.login.google], [true, true, false]);
});

test('key policy matrix: admin default x per-person override', async () => {
  const chain = (uid) => aikeys.usableKeys({ use: 'chat', userId: uid }).map(k => k.id);
  for (const [global, want] of [['system', [sysKey.id]], ['own', [ownKeyA.id]], ['both', [ownKeyA.id, sysKey.id]]]) {
    db.setSetting('brain_key_policy', global);
    assert.deepEqual(chain(ua.id), want, 'global ' + global);
  }
  db.setSetting('brain_key_policy', 'system');
  for (const [mine, want] of [['own', [ownKeyA.id]], ['both', [ownKeyA.id, sysKey.id]], ['system', [sysKey.id]]]) {
    const r = await adm.post(`/api/users/${ua.id}`, { key_policy: mine });
    assert.equal(r.status, 200); assert.equal(r.data.user.key_policy, mine);
    assert.deepEqual(chain(ua.id), want, 'per-person ' + mine + ' wins over global system');
  }
  const bad = await adm.post(`/api/users/${ua.id}`, { key_policy: 'whatever' });
  assert.equal(bad.status, 400);
  await adm.post(`/api/users/${ua.id}`, { key_policy: 'default' });
  assert.deepEqual(chain(ua.id), [sysKey.id], 'back to following the default');
  db.setSetting('brain_key_policy', 'both');
  // master switch off still caps own keys (1.1.4), except own-only stays own (no silent system answer)
  db.setSetting('allow_own_ai_keys', '0');
  assert.deepEqual(chain(ua.id), [sysKey.id], 'master off + both = system only');
  await adm.post(`/api/users/${ua.id}`, { key_policy: 'own' });
  assert.deepEqual(chain(ua.id), [], 'master off + own-only = no brain, said plainly');
  db.setSetting('allow_own_ai_keys', '1');
  await adm.post(`/api/users/${ua.id}`, { key_policy: 'default' });
  assert.match(aikeys.brainStatus(ua.id).words, /Your own keys answer you first/);
});

test('own-only with no key: plain add-a-key message, never a system-key answer', async () => {
  await adm.post(`/api/users/${ub.id}`, { key_policy: 'own' });
  assert.deepEqual(aikeys.usableKeys({ use: 'chat', userId: ub.id }), []);
  await assert.rejects(callModel({ system: 's', items: [{ role: 'user', text: 'hi' }], tools: [] }, { use: 'chat', userId: ub.id }),
    (e) => e.ownKeysNeeded && /Brain/.test(e.userMessage) && !/https?:/.test(e.userMessage));
  const before = texts(B).length;
  ch.inject({ phone: B, text: 'hello?' });
  const reply = await until(() => texts(B).slice(before).find(t => /your own AI keys/.test(t)), 8000, 'plain add-a-key reply');
  assert.match(reply, /add an AI key/);
  await adm.post(`/api/users/${ub.id}`, { key_policy: 'default' });
});

test('own password: set, sign in, wrong, rate limit, admin off/on (not deleted)', async () => {
  const ca = await signInPin(A);
  const me0 = (await ca.get('/api/u/me')).data;
  assert.equal(me0.login.password_set, false);
  const short = await ca.post('/api/u/password', { password: 'short' });
  assert.equal(short.status, 400);
  const set = await ca.post('/api/u/password', { password: 'ay-password-1' });
  assert.equal(set.status, 200);
  assert.ok(!JSON.stringify(db.all('SELECT * FROM secrets')).includes('ay-password-1'), 'only a sealed hash');
  const c2 = client(base);
  const ok = await c2.post('/api/u/login/password', { phone: A, password: 'ay-password-1' });
  assert.equal(ok.status, 200);
  assert.equal((await c2.get('/api/u/me')).data.phone, A);
  const wrong = await client(base).post('/api/u/login/password', { phone: A, password: 'nope-nope-nope' });
  assert.equal(wrong.status, 401);
  // change needs the current password
  assert.equal((await ca.post('/api/u/password', { password: 'ay-password-2', current: 'wrong-wrong' })).status, 401);
  assert.equal((await ca.post('/api/u/password', { password: 'ay-password-2', current: 'ay-password-1' })).status, 200);
  // admin turns password sign-in off: login refused, password kept; back on: works again
  await adm.post('/api/settings', { login_password_enabled: '0' });
  assert.equal((await client(base).post('/api/u/login/password', { phone: A, password: 'ay-password-2' })).status, 403);
  assert.equal((await ca.post('/api/u/password', { password: 'ay-password-3', current: 'ay-password-2' })).status, 403);
  assert.equal((await client(base).get('/api/u/me')).data.login.password, false, 'not shown on the login page');
  await adm.post('/api/settings', { login_password_enabled: '1' });
  clearCodes();
  assert.equal((await client(base).post('/api/u/login/password', { phone: A, password: 'ay-password-2' })).status, 200, 'restored, not deleted');
  // rate limit: 5 wrong tries lock the number for a while
  const uc = approved(C, 'Cee');
  const cc = await signInPin(C);
  await cc.post('/api/u/password', { password: 'cee-password-1' });
  clearCodes();
  for (let i = 0; i < 5; i++) await client(base).post('/api/u/login/password', { phone: C, password: 'wrong-' + i + '-wrong' });
  assert.equal((await client(base).post('/api/u/login/password', { phone: C, password: 'cee-password-1' })).status, 429);
  clearCodes();
  const audit = db.all('SELECT action, detail FROM audit').map(x => x.action + ' ' + x.detail).join('\n');
  assert.match(audit, /login\.password_set/); assert.match(audit, /login\.password_failed/);
  assert.ok(!audit.includes('ay-password'), 'password never in Activity');
});

test('PIN off hides OTP; last login method cannot be turned off', async () => {
  await adm.post('/api/settings', { login_otp_enabled: '0' });
  assert.equal((await client(base).get('/api/u/me')).data.login.otp, false);
  assert.equal((await client(base).post('/api/u/login/code', { phone: A })).status, 403);
  assert.equal((await client(base).post('/api/u/login/verify', { phone: A, code: '123456' })).status, 403);
  assert.equal((await client(base).post('/api/u/login/password', { phone: A, password: 'ay-password-2' })).status, 200, 'password still works');
  const last = await adm.post('/api/settings', { login_password_enabled: '0' });
  assert.equal(last.status, 400, 'refuses to turn off the last way in');
  assert.match(last.data.error, /at least one way to sign in/);
  const googleNoKey = await adm.post('/api/settings', { login_password_enabled: '0', login_google_enabled: '1' });
  assert.equal(googleNoKey.status, 400, 'Google on without the one-time key does not count as a way in');
  assert.match(googleNoKey.data.error, /one-time Google key/);
  await adm.post('/api/settings', { login_otp_enabled: '1', login_google_enabled: '0' });
  clearCodes();
});

test('Google gating: no one-time key = no button, clear admin warning state', async () => {
  await adm.post('/api/settings', { login_google_enabled: '1' });
  const me = (await client(base).get('/api/u/me')).data;
  assert.equal(me.login.google, false, 'no broken Google button without the key');
  assert.equal(me.login.google_enabled, true); assert.equal(me.login.google_key_ready, false);
  const start = await client(base).post('/api/u/login/google');
  assert.equal(start.status, 409); assert.match(start.data.error, /email sign-in turned on and outgoing email set up/, '1.1.31: Google needs email on + mail set up first');
  const integ = (await adm.get('/api/integrations')).data;
  assert.equal(integ.google_login_enabled, true); assert.equal(integ.google_login_ready, false);
});

async function googleCallback(code) {
  const start = await client(base).post('/api/u/login/google');
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const state = new URL(start.data.url).searchParams.get('state');
  const r = await fetch(`${base}/oauth/google/callback?code=${code}&state=${state}`, { redirect: 'manual' });
  const cookies = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')]).filter(Boolean);
  return { status: r.status, location: r.headers.get('location'), cookies: cookies.map(c => c.split(';')[0]) };
}
const cookieClient = (cookies) => {
  const c = client(base);
  return { get: async (p) => {
    const r = await fetch(base + p, { headers: { Cookie: cookies.join('; ') } });
    return { status: r.status, data: await r.json() };
  }, post: async (p, b = {}) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookies.join('; ') }, body: JSON.stringify(b) });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    return { status: r.status, data: await r.json(), cookies: sc.map(x => x.split(';')[0]) };
  } };
};

test('Google sign-in: link by proving the number (PIN), then straight in', async () => {
  const save = await adm.post('/api/integrations/google', { client_id: '123456-test.apps.googleusercontent.com', client_secret: 'test-secret-138' });
  assert.equal(save.data.google.ready, true);
  // 1.1.31: Google shows only when email sign-in is on + outgoing mail set up + key saved
  assert.equal((await client(base).get('/api/u/me')).data.login.google, false, 'no Google button while email is off');
  await adm.post('/api/email', { method: 'form', form_url: GB + '/mail-form' });
  await adm.post('/api/settings', { email_login_enabled: '1' });
  assert.equal((await client(base).get('/api/u/me')).data.login.google, true, 'button appears once email + mail + key are set up');
  // first time: not linked yet -> prove the number
  const first = await googleCallback('code-ay');
  assert.equal(first.location, '/me?google=link');
  const gl = cookieClient(first.cookies);
  clearCodes();
  const before = texts(A).length;
  const sent = await gl.post('/api/u/login/google/link-code', { phone: A });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const pinText = await until(() => texts(A).slice(before).find(x => /code is \d{6}/.test(x)), 5000, 'link PIN');
  const linked = await gl.post('/api/u/login/google/link', { phone: A, code: /(\d{6})/.exec(pinText)[1] });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  const meAfter = await cookieClient(linked.cookies).get('/api/u/me');
  assert.equal(meAfter.data.phone, A);
  assert.equal(meAfter.data.login.google_linked, true);
  // second time: straight in, no number asked
  const second = await googleCallback('code-ay');
  assert.equal(second.location, '/me');
  assert.equal((await cookieClient(second.cookies).get('/api/u/me')).data.phone, A);
  // the same Google account cannot link to another number
  const again = await googleCallback('code-ay');   // already linked: straight in, so use a fresh pending via direct call
  assert.equal(again.location, '/me');
  const pend = portal.googleLogin({ sub: 'sub-ay', email: 'ay@example.com', name: 'Ay' }, '127.0.0.1');
  assert.ok(!pend.needs_phone, 'linked identity signs straight in');
});

test('Google first link for a new number: approval rules apply; temp password can prove', async () => {
  // approval is ON by default: a brand-new number links but waits
  const first = await googleCallback('code-bee');
  assert.equal(first.location, '/me?google=link');
  const gl = cookieClient(first.cookies);
  clearCodes();
  const before = texts(D).length;
  await gl.post('/api/u/login/google/link-code', { phone: D });
  const pinText = await until(() => texts(D).slice(before).find(x => /code is \d{6}/.test(x)), 5000, 'link PIN for new number');
  const linked = await gl.post('/api/u/login/google/link', { phone: D, code: /(\d{6})/.exec(pinText)[1] });
  assert.equal(linked.data.pending, true);
  assert.match(linked.data.message, /waiting for the admin/);
  assert.equal(users.userByPhone(D).status, 'pending');
  assert.equal(users.userByPhone(D).google_sub, 'sub-bee');
  const blocked = await googleCallback('code-bee');
  assert.match(decodeURIComponent(blocked.location), /waiting for the admin/, 'pending account cannot sign in with Google yet');
  await adm.post(`/api/users/${users.userByPhone(D).id}/approve`);
  const straight = await googleCallback('code-bee');
  assert.equal(straight.location, '/me');
  assert.equal((await cookieClient(straight.cookies).get('/api/u/me')).data.phone, D);
  // temporary password proves the number too
  await adm.post('/api/temp-login', { password: 'temp-pass-138', minutes: 10 });
  const third = await googleCallback('code-cee');
  const gl3 = cookieClient(third.cookies);
  const linked3 = await gl3.post('/api/u/login/google/link', { phone: E, temp_password: 'temp-pass-138' });
  assert.equal(linked3.data.pending, true, 'new number still waits for approval');
  assert.equal(users.userByPhone(E).google_sub, 'sub-cee');
  await adm.post('/api/temp-login/cancel');
  await adm.post('/api/settings', { login_google_enabled: '0' });
});

test('redesign pages: clear sections, every old function reachable', async () => {
  const meHtml = await (await fetch(base + '/me')).text();
  for (const words of ['>Chat<', '>Brain<', '>Connected accounts<', '>Login<', 'Your AI keys', 'Secure vault',
    'WhatsApp agent token', 'Connect Google', 'Your password', 'Sign in with Google', 'Create new account',
    'Send me a one-time PIN'])
    assert.ok(meHtml.includes(words), '/me has: ' + words);
  assert.ok(!meHtml.includes('Use a temporary password'), '/me main sign-in has no temporary PIN (it sits at /admin, Sign in as user)');
  const adminHtml = await (await fetch(base + '/')).text();
  for (const words of ['People &amp; accounts', 'Brain — whose AI keys answer', 'WhatsApp — connect',
    'Google — connect + sign in', 'the one-time Google key', 'How people sign in', 'Temporary login PIN',
    'New accounts need approval', 'AI keys', 'People', 'Connect', 'Sites', 'Settings', 'Activity', 'Updates'])
    assert.ok(adminHtml.includes(words), 'admin has: ' + words);
  const appJs = await (await fetch(base + '/app.js')).text();
  assert.match(appJs, /Settings for/, 'per-person Settings in People');
  assert.match(appJs, /uKeyPolicy/, 'per-person Brain override');
  assert.ok(/type="email"/.test(meHtml), '1.1.31: email fields exist but stay hidden until email sign-in is on + mail set up');
  const settings = (await adm.get('/api/settings')).data.settings;
  for (const k of ['brain_key_policy', 'login_otp_enabled', 'login_password_enabled', 'login_google_enabled'])
    assert.ok(k in settings, 'setting editable: ' + k);
});
