// Message Assistant admin dashboard (no framework; works on a phone and on a desktop).
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
// 1.0.3: the version this page was served as (the server fills it in). When the server runs a newer one (after
// Update now), the page reloads once by itself, so a phone never keeps an old page, style or logo.
const PAGE_V = '__V__';
function reloadIfNewVersion(v) {
  if (!v || PAGE_V.startsWith('__') || v === PAGE_V) return false;
  try { const k = 'msa-reloaded-' + v; if (sessionStorage.getItem(k)) return false; sessionStorage.setItem(k, '1'); } catch {}
  location.reload(); return true;
}
let CSRF = '', VIEW = 'home', screenTimer = null, overviewTimer = null, monitorTimer = null, peopleStatus = '', KEYS = [], PRESETS = [], editingKey = null;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = (t) => { if (!t) return 'never'; const s = Math.round((Date.now() - t) / 1000); if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago'; if (s < 86400) return Math.round(s / 3600) + ' h ago'; return new Date(t).toLocaleDateString(); };
const when = (t) => t ? new Date(t).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '';
function el(html) { const d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; }
function msg(node, text, ok = false) { node.textContent = text || ''; node.className = 'msg ' + (text ? (ok ? 'ok' : 'err') : ''); }

async function api(method, path, body, ms = 0) {
  // 1.0.3: an optional time limit, so a slow answer can never leave the page waiting forever
  const ac = ms ? new AbortController() : null, tm = ms ? setTimeout(() => ac.abort(), ms) : null;
  let r;
  try { r = await fetch(path, { method, signal: ac ? ac.signal : undefined, headers: { 'Content-Type': 'application/json', ...(CSRF ? { 'X-CSRF-Token': CSRF } : {}) }, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' }); }
  catch (e) { if (e.name === 'AbortError') { const t = new Error('No answer in ' + Math.round(ms / 1000) + ' seconds'); t.timeout = true; throw t; } throw e; }
  finally { clearTimeout(tm); }
  if (r.status === 401 && !/^\/api\/(u\/)?login/.test(path)) { showLogin(); throw new Error('Please sign in'); }
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : null;
  if (!r.ok) throw new Error((data && data.error) || ('Error ' + r.status));
  if (data && data.csrf) CSRF = data.csrf;
  return data;
}
const GET = (p) => api('GET', p), POST = (p, b = {}) => api('POST', p, b);

// ---------------- sign-in ----------------
function showLogin() { $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); stopTimers(); }
function showApp() { $('#login').classList.add('hidden'); $('#app').classList.remove('hidden'); go(location.hash === '#settings' ? 'settings' : VIEW); overviewTimer = setInterval(refreshOverview, 10000); }
function stopTimers() { clearInterval(overviewTimer); clearInterval(screenTimer); clearInterval(monitorTimer); overviewTimer = screenTimer = monitorTimer = null; }
let LOGIN = { otp: true, password: true, google: false, create_account: true, admin_code: true };
// 1.1.26: no Admin tab. The home page is the people's sign-in; a small "Admin" word at the
// bottom opens the admin login. 1.1.28 (FLS's final word): /admin shows "Sign in as user"
// (phone + temporary PIN — a people's session only, never admin) or "Sign in as admin"
// (username + password, or the 6-digit admin code texted to the admin number). The
// temporary PIN is NOT on the people's main sign-in.
const IS_ADMIN_PAGE = location.pathname === '/admin';
let ADMIN_VIEW = false;
function showAdminLogin(on) {
  ADMIN_VIEW = on;
  $('#adminLogin').classList.toggle('hidden', !on);
  $('#loginHelp').classList.toggle('hidden', on);
  $('#adminWord').classList.toggle('hidden', on);
  $('#loginTitle').textContent = on ? 'Admin sign in' : 'Sign in';
  if (on) { for (const f of LOGIN_FORMS) $(f).classList.add('hidden'); $('#loginAlt').classList.add('hidden');
    adminChoice(null); msg($('#loginMsg'), ''); }
  else loginForm(mainLoginForm());
}

// 1.1.30 (FLS): /admin asks first — Admin OR User — then shows only that one form.
function adminChoice(which) {
  $('#adminChoice').classList.toggle('hidden', !!which);
  $('#adminAsAdmin').classList.toggle('hidden', which !== 'admin');
  $('#adminAsUser').classList.toggle('hidden', which !== 'user');
  $('#loginTitle').textContent = which === 'admin' ? 'Sign in as Admin' : which === 'user' ? 'Sign in as User' : 'Admin sign in';
  if (which === 'admin') { $('#fAdminCode').classList.add('hidden'); $('#fAdminCodeReq').classList.remove('hidden'); $('#lPass').focus(); }
  if (which === 'user') $('#tPhone').focus();
  msg($('#loginMsg'), '');
}
$('#chooseAdmin').onclick = () => adminChoice('admin');
$('#chooseUser').onclick = () => adminChoice('user');
for (const b of $$('[data-admin-choice-back]')) b.onclick = () => adminChoice(null);

// 1.1.28: incorrect credentials must POP UP. Before, the error was small red text at the
// bottom of the card — on /admin it sat below the fold, so people saw nothing at all.
function loginError(er, clearSel) {
  const text = (er && er.message) || 'Something went wrong. Try again.';
  msg($('#loginMsg'), text);
  if (clearSel) { const n = $(clearSel); if (n) n.value = ''; }
  // 1.1.30: designed error popup — plain heading for what was wrong, one calm line under it
  const title = /already used by another account|already has a different email/i.test(text) ? 'Email already in use'
    : /temporary pin/i.test(text) ? 'Incorrect temporary PIN'
    : /\bpin\b|\bcode\b/i.test(text) ? 'Incorrect PIN'
    : /password/i.test(text) ? 'Incorrect password'
    : /too many/i.test(text) ? 'Too many tries'
    : 'Could not sign in';
  const t = $('#loginAlertTitle'); if (t) t.textContent = title;
  $('#loginAlertText').textContent = text;
  $('#loginAlert').classList.remove('hidden');
  $('#loginAlertOk').focus();
}
$('#loginAlertOk').onclick = () => $('#loginAlert').classList.add('hidden');
// 1.1.31: BUTTON FEEDBACK, one pattern everywhere (FLS: "when I press test connection
// nothing happened"). busy() disables the button, shows a spinner + working words the
// moment it is pressed; showResult() pops the outcome up where it cannot be missed —
// success or the full plain refusal, never truncated, never silent.
async function busy(btn, label, fn) {
  if (!btn || btn.disabled) return;
  const was = btn.textContent;
  btn.disabled = true; btn.classList.add('busy'); btn.textContent = label;
  try { return await fn(); }
  finally { btn.disabled = false; btn.classList.remove('busy'); if (btn.textContent === label) btn.textContent = was; }
}
function showResult(title, text, ok) {
  const t = $('#loginAlertTitle'); if (t) t.textContent = title;
  $('#loginAlertText').textContent = text || '';
  const icon = document.querySelector('#loginAlert .loginalerticon');
  if (icon) { icon.textContent = ok ? '\u2713' : '!'; icon.classList.toggle('ok', !!ok); }
  $('#loginAlertOk').textContent = 'OK';
  $('#loginAlert').classList.remove('hidden');
  $('#loginAlertOk').focus();
}
$('#adminBack').onclick = () => { location.href = '/'; };   // 1.1.28: back to the people's sign-in
const OTP_LABELS = { text: 'Text', whatsapp: 'WhatsApp', juliet: 'Juliet', email: 'Email' };
function showPinChoose(boxId, wordsId, btnsId, channels, message, onPick) {
  $(wordsId).textContent = message || 'Receive one-time PIN where?';
  $(btnsId).innerHTML = '';
  for (const c of channels || []) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = OTP_LABELS[c] || c; b.dataset.otpChannel = c;
    b.onclick = async () => { try { await onPick(c); } catch (er) { loginError(er); } };
    $(btnsId).appendChild(b);
  }
  $(boxId).classList.remove('hidden');
}
async function askPin(via) {
  const r = await POST('/api/u/login/code', { phone: $('#lPhone').value, ...(via ? { via } : {}) });
  showTmpPinOffer(!!r.tmp_pin);   // 1.1.52: alongside the OTP channels, only when active for this account
  if (r.choose) { showPinChoose('#pinChoose', '#pinChooseWords', '#pinChooseBtns', r.choose, r.message, askPin); msg($('#loginMsg'), r.message, true); return; }
  $('#pinChoose').classList.add('hidden');
  msg($('#loginMsg'), r.hint || r.message, !r.hint && !r.no_channel);
  if (r.no_channel) return;
  $('#fPhone').classList.add('hidden'); $('#loginAlt').classList.add('hidden'); $('#fCode').classList.remove('hidden'); $('#lCode').focus();
}
// 1.1.52: admin-set temporary PIN for one person — regular sign-in, no OTP sent.
// The option appears ONLY when that account has one active (checked when the
// number is typed, and again from the PIN request answer). Unknown numbers and
// accounts without one see exactly the sign-in page as before.
function showTmpPinOffer(on) {
  for (const id of ['#tmpPinOffer', '#showUserTempPinPw', '#showUserTempPinCode']) {
    const n = $(id); if (n) n.classList.toggle('hidden', !on);
  }
}
let tmpPinCheckTimer = null;
function checkTmpPin(phone) {
  clearTimeout(tmpPinCheckTimer);
  if (String(phone || '').replace(/\D/g, '').length < 7) { showTmpPinOffer(false); return; }
  tmpPinCheckTimer = setTimeout(async () => {
    try { const r = await POST('/api/u/login/code', { phone, via: 'tmp-check' }); showTmpPinOffer(!!r.tmp_pin); }
    catch { showTmpPinOffer(false); }
  }, 400);
}
for (const id of ['#lPhone', '#pPhone']) {
  const n = $(id); if (!n) continue;
  n.addEventListener('input', () => checkTmpPin(n.value));
  n.addEventListener('change', () => checkTmpPin(n.value));
}
function openUserTempPin(fromSel) {
  $('#utPhone').value = $(fromSel).value || $('#lPhone').value;
  loginForm('#fUserTempPin'); $('#utPin').focus();
}
$('#showUserTempPin').onclick = () => openUserTempPin('#lPhone');
$('#showUserTempPinPw').onclick = () => openUserTempPin('#pPhone');
$('#showUserTempPinCode').onclick = () => openUserTempPin('#lPhone');
$('#userTempPinBack').onclick = () => loginForm(mainLoginForm());
$('#fUserTempPin').onsubmit = async (e) => {
  e.preventDefault();
  try { await POST('/api/u/login/user-temp-pin', { phone: $('#utPhone').value, pin: $('#utPin').value }); $('#utPin').value = ''; location.href = '/me'; }
  catch (er) { loginError(er, '#utPin'); }
};
$('#fPhone').onsubmit = async (e) => { e.preventDefault(); try { await askPin(); } catch (er) { loginError(er); } };
// 1.1.25: only the sign-in ways the admin allows are shown (PIN / own password / Google).
// 1.1.28: the GLOBAL temporary PIN is not here — it sits with the admin login at /admin ("Sign in as user").
// 1.1.52: a per-person admin-set temporary PIN IS offered here, only when active for that account.
const LOGIN_FORMS = ['#fPhone', '#fCode', '#fCreate', '#fCreateVerify', '#fUserPassword', '#fGoogleLink', '#fEmail', '#fEmailCode', '#fUserTempPin'];   // 1.1.31 email forms; 1.1.52 temporary PIN
const loginForm = (id) => { for (const f of LOGIN_FORMS) $(f).classList.toggle('hidden', f !== id);
  $('#loginAlt').classList.toggle('hidden', !(id === '#fPhone' || id === '#fUserPassword' || id === '#fEmail'));
  if ($('#showEmail')) $('#showEmail').classList.toggle('hidden', !(LOGIN && LOGIN.email) || id === '#fEmail');
  msg($('#loginMsg'), ''); };
const mainLoginForm = () => LOGIN.otp ? '#fPhone' : '#fUserPassword';
function applyLoginMethods(m, enabled = true) {
  if (m) LOGIN = m;
  // 1.1.26: only the options the admin allows are shown
  $('#showUserPassword').classList.toggle('hidden', !LOGIN.password);
  $('#showEmail').classList.toggle('hidden', !LOGIN.email);
  $('#googleLogin').classList.toggle('hidden', !LOGIN.google);
  // 1.1.31: email fields only when email sign-in is on + mail set up
  $('#cEmailWrap').classList.toggle('hidden', !LOGIN.email);
  $('#cPassWrap').classList.toggle('hidden', !LOGIN.email_password);
  $('#ePassWrap').classList.toggle('hidden', !LOGIN.email_password);
  $('#eCodeAsk').classList.toggle('hidden', !LOGIN.email_code);
  $('#eResetAsk').classList.toggle('hidden', !LOGIN.email_password);
  $('#showCreate').classList.toggle('hidden', LOGIN.create_account === false);
  const acl = $('#adminCodeLine'); if (acl) acl.classList.toggle('hidden', LOGIN.admin_code === false);   // 1.1.30: admin PIN toggle
  if (enabled === false) {   // web chat off: people's sign-in leaves entirely; Admin stays
    for (const f of LOGIN_FORMS) $(f).classList.add('hidden');
    $('#loginAlt').classList.add('hidden'); $('#loginHelp').classList.add('hidden');
    return;
  }
  if (!ADMIN_VIEW) loginForm(mainLoginForm());
}
$('#showUserPassword').onclick = () => { $('#pPhone').value = $('#lPhone').value; loginForm('#fUserPassword'); $('#pPass').focus(); };
$('#userPasswordBack').onclick = () => loginForm(mainLoginForm());
$('#fUserPassword').onsubmit = async (e) => {
  e.preventDefault();
  try { await POST('/api/u/login/password', { phone: $('#pPhone').value, password: $('#pPass').value }); $('#pPass').value = ''; location.href = '/me'; }
  catch (er) { loginError(er, '#pPass'); }
};
// 1.1.31: sign in with email — password and/or emailed code, per the admin switches
let emailCodeMode = 'login';   // login | reset
$('#showEmail').onclick = () => { loginForm('#fEmail'); $('#eEmail').focus(); };
$('#emailBack').onclick = () => loginForm(mainLoginForm());
$('#emailCodeBack').onclick = () => loginForm('#fEmail');
$('#fEmail').onsubmit = async (e) => {
  e.preventDefault();
  if (!LOGIN.email_password) { $('#eCodeAsk').click(); return; }
  try { await POST('/api/u/login/email-password', { email: $('#eEmail').value, password: $('#ePass').value }); $('#ePass').value = ''; location.href = '/me'; }
  catch (er) { loginError(er, '#ePass'); }
};
$('#eCodeAsk').onclick = async () => {
  try {
    const r = await POST('/api/u/login/email-code', { email: $('#eEmail').value });
    emailCodeMode = 'login';
    $('#eCodeWords').textContent = r.message; $('#eNewPassWrap').classList.add('hidden');
    $('#eCodeSubmit').textContent = 'Sign in'; loginForm('#fEmailCode'); $('#eCode').focus();
  } catch (er) { loginError(er); }
};
$('#eResetAsk').onclick = async () => {
  try {
    const r = await POST('/api/u/password-reset', { email: $('#eEmail').value });
    emailCodeMode = 'reset';
    $('#eCodeWords').textContent = r.message + ' Type the code and choose a new password.';
    $('#eNewPassWrap').classList.remove('hidden');
    $('#eCodeSubmit').textContent = 'Set new password'; loginForm('#fEmailCode'); $('#eCode').focus();
  } catch (er) { loginError(er); }
};
$('#fEmailCode').onsubmit = async (e) => {
  e.preventDefault();
  try {
    if (emailCodeMode === 'reset') {
      const r = await POST('/api/u/password-reset/confirm', { email: $('#eEmail').value, code: $('#eCode').value, password: $('#eNewPass').value });
      $('#eCode').value = ''; $('#eNewPass').value = ''; loginForm('#fEmail'); msg($('#loginMsg'), r.message, true);
    } else {
      await POST('/api/u/login/email-code/verify', { email: $('#eEmail').value, code: $('#eCode').value });
      $('#eCode').value = ''; location.href = '/me';
    }
  } catch (er) { loginError(er, '#eCode'); }
};
$('#googleLogin').onclick = async () => {
  try { const r = await POST('/api/u/login/google'); location.href = r.url; }
  catch (er) { loginError(er); }
};
async function glAskPin(via) {
  const r = await POST('/api/u/login/google/link-code', { phone: $('#glPhone').value, ...(via ? { via } : {}) });
  if (r.choose) { showPinChoose('#glChoose', '#glChooseWords', '#glChooseBtns', r.choose, r.message, glAskPin); msg($('#loginMsg'), r.message, true); return; }
  $('#glChoose').classList.add('hidden'); msg($('#loginMsg'), r.message, !r.none); if (!r.none) $('#glCode').focus();
}
$('#glSendPin').onclick = async () => { try { await glAskPin(); } catch (er) { loginError(er); } };
$('#glBack').onclick = () => loginForm(mainLoginForm());
$('#fGoogleLink').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await POST('/api/u/login/google/link', { phone: $('#glPhone').value, code: $('#glCode').value });
    $('#glCode').value = '';
    if (r.pending) { loginForm(mainLoginForm()); msg($('#loginMsg'), r.message, true); return; }
    location.href = '/me';
  } catch (er) { loginError(er, '#glCode'); }
};
$('#showCreate').onclick = () => { $('#cPhone').value = $('#lPhone').value; loginForm('#fCreate'); $('#cName').focus(); };   // 1.1.28: terms popup shows on first LOGIN after the account is created, not here
$('#createBack').onclick = () => loginForm(mainLoginForm());
$('#fCreate').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const body = { phone: $('#cPhone').value, name: $('#cName').value };
    if (LOGIN.email && $('#cEmail').value.trim()) { body.email = $('#cEmail').value.trim(); if ($('#cPass').value) body.password = $('#cPass').value; }
    const r = await POST('/api/u/create-account', body);
    $('#cPass').value = '';
    if (r.needs_email_code || r.needs_phone_code) {
      $('#cvWords').textContent = r.message;
      $('#cvEmailWrap').classList.toggle('hidden', !r.needs_email_code);
      $('#cvPhoneWrap').classList.toggle('hidden', !r.needs_phone_code);
      loginForm('#fCreateVerify'); msg($('#loginMsg'), r.message, true);
      ($(r.needs_email_code ? '#cvEmailCode' : '#cvPhoneCode')).focus();
      return;
    }
    $('#lPhone').value = $('#cPhone').value; loginForm(mainLoginForm()); msg($('#loginMsg'), r.message, true);
  } catch (er) { loginError(er); }
};
$('#createVerifyBack').onclick = () => loginForm(mainLoginForm());
$('#fCreateVerify').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await POST('/api/u/create-account/verify', { phone: $('#cPhone').value,
      email_code: $('#cvEmailCode').value, phone_code: $('#cvPhoneCode').value });
    $('#cvEmailCode').value = ''; $('#cvPhoneCode').value = '';
    if (r.ok && !r.needs_email_code && !r.needs_phone_code && !r.pending) { location.href = '/me'; return; }
    if (r.pending) { loginForm(mainLoginForm()); msg($('#loginMsg'), r.message, true); return; }
    $('#cvWords').textContent = r.message;
    $('#cvEmailWrap').classList.toggle('hidden', !r.needs_email_code);
    $('#cvPhoneWrap').classList.toggle('hidden', !r.needs_phone_code);
    msg($('#loginMsg'), r.message, true);
  } catch (er) { loginError(er); }
};
// 1.1.28: "Sign in as user" on /admin — phone + temporary PIN signs in as that person
// only, even for the admin's own number. Admin opens only as admin, below.
$('#fUserTemp').onsubmit = async (e) => {
  e.preventDefault();
  try { await POST('/api/u/login/temp', { phone: $('#tPhone').value, password: $('#tPass').value }); $('#tPass').value = ''; location.href = '/me'; }
  catch (er) { loginError(er, '#tPass'); }
};
// 1.1.30: admin PIN by text — "Get text message" line (only when the admin toggle is on)
// opens a popup: text the 6-digit PIN to the admin number, type it in the popup.
$('#adminCodeLink').onclick = () => {
  $('#adminPinModal').classList.remove('hidden');
  $('#fAdminCode').classList.add('hidden'); $('#fAdminCodeReq').classList.remove('hidden');
  msg($('#adminPinMsg'), ''); $('#acPhone').focus();
};
$('#adminPinClose').onclick = () => $('#adminPinModal').classList.add('hidden');
$('#adminPinModal').addEventListener('pointerdown', (e) => { if (e.target.id === 'adminPinModal') $('#adminPinModal').classList.add('hidden'); });
$('#fAdminCodeReq').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await POST('/api/login/code', { phone: $('#acPhone').value });
    msg($('#adminPinMsg'), r.hint || r.message, !r.hint);
    $('#fAdminCodeReq').classList.add('hidden'); $('#fAdminCode').classList.remove('hidden'); $('#acCode').focus();
  } catch (er) { loginError(er); }
};
$('#adminCodeBack').onclick = () => { $('#fAdminCode').classList.add('hidden'); $('#fAdminCodeReq').classList.remove('hidden'); msg($('#adminPinMsg'), ''); };
$('#fAdminCode').onsubmit = async (e) => {
  e.preventDefault();
  try { await POST('/api/login/verify', { phone: $('#acPhone').value, code: $('#acCode').value });
    $('#acCode').value = ''; $('#adminPinModal').classList.add('hidden'); showApp(); }
  catch (er) { loginError(er, '#acCode'); }
};
$('#codeBack').onclick = () => loginForm(mainLoginForm());
// 1.1.0: a phone number (anybody, the admin too) signs in to ITS OWN chat page. 1.1.28: that
// never opens admin by itself — the Admin option there leads to /admin and the admin code.
$('#fCode').onsubmit = async (e) => { e.preventDefault(); try { const r = await POST('/api/u/login/verify', { phone: $('#lPhone').value, code: $('#lCode').value }); $('#lCode').value = ''; location.href = r.go || '/me'; } catch (er) { loginError(er, '#lCode'); } };
$('#fPass').onsubmit = async (e) => { e.preventDefault(); try { await POST('/api/login/password', { username: $('#lUser').value, password: $('#lPass').value }); $('#lPass').value = ''; showApp(); } catch (er) { loginError(er, '#lPass'); } };
$('#logout').onclick = async () => { await POST('/api/logout').catch(() => {}); CSRF = ''; showLogin(); showAdminLogin(IS_ADMIN_PAGE); };

// ---------------- navigation ----------------
$$('#nav button').forEach(b => b.onclick = () => go(b.dataset.v));
function go(v) {
  VIEW = v; $$('#nav button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); $$('.view').forEach(s => s.classList.toggle('hidden', s.id !== 'v-' + v));
  clearInterval(screenTimer); screenTimer = null;
  clearInterval(monitorTimer); monitorTimer = null;
  if (v === 'home') { refreshOverview(); loadBulkRecent(); } if (v === 'analytics') loadAnalytics(); if (v === 'people') loadPeople(); if (v === 'keys') loadKeys(); if (v === 'settings') { showSettingsMenu(); loadSettings(); } if (v === 'sites') loadSites();
  if (v === 'monitor') { loadMonitor(); if (!monitorPaused) monitorTimer = setInterval(loadMonitor, 3000); }
  if (v === 'connect') { loadConnect(); screenTimer = setInterval(loadConnect, 1500); }
}
const STATE_CLASS = { connected: 'ok', phone_offline: 'warn', pairing: 'warn', signed_out: 'warn', signin_blocked: 'bad', error: 'bad', other_tab: 'warn' };

// ---------------- home ----------------
async function refreshOverview() {
  let o; try { o = await GET('/api/overview'); } catch { return; }
  if (reloadIfNewVersion(o.version)) return;
  const m = o.messages, cls = STATE_CLASS[m.state] || '';
  $('#connDot').className = 'dot ' + (cls === 'ok' ? 'ok' : cls === 'bad' ? 'bad' : 'warn');
  const down = m.state !== 'connected';
  $('#banner').classList.toggle('hidden', !down || VIEW === 'connect');   // 1.0.4: Connect says it itself
  if (down) $('#banner').textContent = `Google Messages: ${m.words}. Texts wait until it is fixed (Connect tab).${m.outbox_waiting ? ' ' + m.outbox_waiting + ' waiting.' : ''}`;
  sitesBadge(o.sites ? o.sites.waiting : 0);
  fillTiles(o);   // 1.1.28: dashboard tile counts
  if (VIEW !== 'home') { badge(o.people.pending); return; }
  $('#homeConn').innerHTML = `<h2>Google Messages</h2><p class="state ${cls}">${esc(m.words)}</p><p class="muted small">since ${ago(m.since)}${m.detail ? ' · ' + esc(m.detail) : ''}${m.outbox_waiting ? ' · ' + m.outbox_waiting + ' text(s) waiting to go out' : ''}</p>${down ? '<button class="primary" id="toConnect">Open Connect</button>' : ''}`;
  const tc = $('#toConnect'); if (tc) tc.onclick = () => go('connect');
  // 1.1.1: if Connect accounts (Google) was never set up, people who tap "Connect Google" on their page hit a dead
  // end ("doesn't work"). Say so here, where the admin can fix it in Settings.
  if (o.google && o.google.enabled && !o.google.ready) $('#homeConn').innerHTML += '<p class="muted small">Connect accounts (Google) is <b>not set up yet</b>: on their own page, people see that Google connect is off. To turn it on: Settings → Connect accounts (Google).</p>';
  $('#alerts').innerHTML = o.alerts.length ? o.alerts.map(a => `<div class="alert ${a.level}">${esc(a.text)}<div class="muted small">${when(a.ts)}</div></div>`).join('') : '<p class="muted small">No alerts.</p>';
  $('#homeCounts').innerHTML = `<div class="stat"><b>${o.people.pending}</b><span>waiting</span></div><div class="stat"><b>${o.people.approved}</b><span>approved</span></div><div class="stat"><b>${o.today.messages}</b><span>texts today</span></div>`;
  $('#homeKeys').innerHTML = o.keys.length ? o.keys.map(k => `<span class="chip ${k.status}">${esc(k.name)} · ${statusWord(k.status)}</span>`).join('') : '<p class="muted small">No AI keys yet. Add one in the AI keys tab.</p>';
  $('#homeQueue').innerHTML = `<div class="kv"><span>Thinking now</span><b>${o.queue.running}</b><span>Waiting in line</span><b>${o.queue.queued}</b><span>Waiting for a free AI key</span><b>${o.queue.waiting_for_ai}</b><span>Browser steps running / waiting</span><b>${o.browser.running} / ${o.browser.waiting}</b><span>Replies today</span><b>${o.today.replies}</b></div>`;
  badge(o.people.pending);
}
function sitesBadge(n) { const b = $('#sitesBadge'); b.textContent = n; b.classList.toggle('hidden', !n); }
function badge(n) { const b = $('#pendBadge'); b.textContent = n; b.classList.toggle('hidden', !n); }
$('#clearAlerts').onclick = async () => { await POST('/api/alerts/clear'); refreshOverview(); };
const statusWord = (s) => ({ ok: 'ok', cooling: 'cooling down', bad: 'bad', off: 'off', no_key: 'no key' }[s] || s);

// ---------------- people ----------------
$$('#peopleTabs button').forEach(b => b.onclick = () => { peopleStatus = b.dataset.s; $$('#peopleTabs button').forEach(x => x.classList.toggle('on', x === b)); loadPeople(); });
async function loadPeople() {
  const { users } = await GET('/api/users' + (peopleStatus ? '?status=' + peopleStatus : ''));
  const box = $('#people'); box.innerHTML = '';
  if (!users.length) { box.innerHTML = `<div class="card muted">Nobody here.</div>`; return; }
  const card = el('<div class="card"></div>');
  for (const u of users) {
    const it = el(`<div class="item"><div class="top"><span class="name">${esc(u.label)}</span><span class="chip ${u.status}">${u.status === 'pending' ? 'waiting' : u.status}${u.paused ? ' · paused' : ''}</span>${u.whatsapp && u.whatsapp !== 'disconnected' ? `<span class="chip ${u.whatsapp === 'connected' ? 'approved' : u.whatsapp === 'waiting' ? 'pending' : 'blocked'}">WhatsApp ${esc(u.whatsapp)}</span>` : ''}</div>
      <div class="sub">${u.phone && u.phone !== u.label ? esc(u.phone) + ' · ' : ''}last text ${ago(u.last_seen)} · today ${u.today.messages} msg${u.access_until ? ` · <span class="chip ${u.access_ended ? 'blocked' : 'until'}">${u.access_ended ? 'ended ' : 'until '}${dateOnly(u.access_until)}</span>` : ''}${u.status === 'pending' && u.first_text ? '<br>“' + esc(u.first_text) + '”' : ''}</div>
      <div class="acts"></div></div>`);
    const acts = $('.acts', it);
    const add = (label, cls, fn) => { const b = el(`<button class="${cls}">${label}</button>`); b.onclick = fn; acts.appendChild(b); };
    if (u.status !== 'approved') add('Approve', 'primary', async () => { await POST(`/api/users/${u.id}/approve`); loadPeople(); refreshOverview(); });
    if (u.status !== 'blocked') add('Block', '', async () => { if (confirm(`Block ${u.label}? They get no more answers.`)) { await POST(`/api/users/${u.id}/block`); loadPeople(); } });
    add('Remove', 'danger', async () => { if (confirm(`Remove ${u.label} and ALL their data (history, notes, reminders)? If they text again they start as waiting.`)) { await POST(`/api/users/${u.id}/remove`); loadPeople(); } });
    if (u.status === 'approved') add('Settings', '', () => openUser(u.id));
    card.appendChild(it);
  }
  box.appendChild(card);
}
const dateOnly = (t) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
const isoDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
async function openUser(id) {
  const d = await GET('/api/users/' + id);
  const u = d.user;
  $('#sheetContent').innerHTML = `<h2>${esc(u.label)}</h2><p class="muted small">${esc(u.phone)} · approved ${when(u.approved_at)}${u.google_linked ? ' · Google sign-in linked ✓' : ''}</p>
    <p class="muted small">Terms &amp; privacy: ${u.terms && u.terms.agreed_version ? 'agreed to version ' + u.terms.agreed_version + (u.terms.agreed_at ? ' on ' + dateOnly(u.terms.agreed_at) : '') + ' ✓' : 'not agreed yet — they are asked before using the assistant'}</p>
    <div class="kv"><span>Today</span><b>${d.today.messages} texts · ${d.today.model_calls} AI calls · ${Math.round(d.today.browser_ms / 1000)} s browser</b><span>All time</span><b>${d.total.messages} texts · ${d.total.searches} searches</b></div>
    <h2>Settings for ${esc(u.label)}</h2>
    <label>Daily limit (blank = default, 0 = none)<input id="uLimit" inputmode="numeric" value="${u.daily_limit ?? ''}"></label>
    <label class="check"><input type="checkbox" id="uPaused" ${u.paused ? 'checked' : ''}> Paused — the assistant does not answer them</label>
    <label>Brain — whose AI keys answer them
      <select id="uKeyPolicy">
        <option value="default">Follow the admin default (Settings → Brain)</option>
        <option value="both">Both — their own keys first, system keys as backup</option>
        <option value="system">System keys only</option>
        <option value="own">Their own keys only — they must add a key under Brain</option>
      </select></label>
    <p class="muted small">${esc(d.brain ? d.brain.words : '')}${d.brain ? ` They have ${d.brain.own_keys} own key${d.brain.own_keys === 1 ? '' : 's'} saved.` : ''} The choice here wins over the admin default for this person only.</p>
    <label>Guest browser (their own Browser tab)
      <select id="uGuestBrowser">
        <option value="default">Follow the admin switch (Settings → Assistant)</option>
        <option value="on">On for this person</option>
        <option value="off">Off for this person — no Browser tab</option>
      </select></label>
    <button id="uSave" class="primary">Save</button>
    <p id="uSaveMsg" class="msg"></p>
    <h2>Temporary sign-in PIN</h2>
    <p class="muted small">Set a temporary PIN for ${esc(u.label)} only: they sign in on the regular sign-in page with their phone number + this PIN — no one-time PIN is sent. It opens only their own page, never admin. The PIN is never shown again after you set it.</p>
    <p class="state" id="uTempPinState"></p>
    <label>PIN (4–8 digits)<input id="uTempPin" inputmode="numeric" maxlength="8" autocomplete="off" placeholder="type a PIN, or press Generate PIN"></label>
    <label>Works for
      <select id="uTempPinExpiry">
        <option value="1h">1 hour</option>
        <option value="24h" selected>24 hours</option>
        <option value="7d">7 days</option>
        <option value="never">Until removed</option>
      </select></label>
    <label class="check"><input type="checkbox" id="uTempPinOneTime"> One-time use — stops working after one sign-in</label>
    <div class="row wrap"><button id="uTempPinSet" class="primary" type="button">Set PIN</button><button id="uTempPinGen" type="button">Generate PIN</button><button id="uTempPinRemove" type="button" class="hidden">Remove PIN</button></div>
    <p id="uTempPinMsg" class="msg"></p>
    ${d.simplesender_enabled ? `<h2>Credits (SimpleSender)</h2>
    <p class="muted small" id="uCreditsWords"></p>
    <div class="row wrap"><label class="inline">Add credits<input id="uCreditAdd" inputmode="decimal" placeholder="e.g. 100"></label><button id="uCreditAddBtn" type="button">Add</button>
    <label class="inline">Set balance to<input id="uCreditSet" inputmode="decimal"></label><button id="uCreditSetBtn" type="button">Set</button></div>
    <p id="uCreditMsg" class="msg"></p><div id="uCreditRecent" class="muted small"></div>` : ''}
    ${u.email ? `<p class="muted small">Email: ${esc(u.email)}${u.email_verified ? ' (verified ✓)' : ' (not verified yet)'}</p>` : ''}
    <h2>WhatsApp</h2>
    <p class="muted small">${u.whatsapp_detail ? 'WhatsApp <b>' + esc(u.whatsapp_detail.state) + '</b>' + (u.whatsapp_detail.agent_label ? ' · token belongs to ' + esc(u.whatsapp_detail.agent_label) : '') + (u.whatsapp_detail.last_message_at ? ' · last message ' + when(u.whatsapp_detail.last_message_at) : ' · no message received yet') + (u.whatsapp_detail.last_poll_at ? ' · last checked ' + when(u.whatsapp_detail.last_poll_at) : '') + (u.whatsapp_detail.error ? '<br>' + esc(u.whatsapp_detail.error) : '') : 'Not connected. They connect their own WhatsApp agent on their account page.'}</p>
    <h2>Access</h2>
    <p class="muted small" id="uAccess">${u.access_until ? (u.access_ended ? 'Ended on ' : 'Until ') + dateOnly(u.access_until) + (u.access_ended ? '. The assistant told them once and does not answer now.' : '. After that the assistant sends one polite “access ended” text and stops answering.') : 'No end date: they can use it until you change this.'}</p>
    <div class="row wrap accessrow"><button id="uMonth" type="button">1 month${u.access_until && !u.access_ended ? ' more' : ''}</button><label class="inline">or until<input id="uUntil" type="date" value="${u.access_until ? isoDay(u.access_until) : ''}"></label><button id="uUntilSave" type="button">Set date</button><button id="uNoEnd" class="link" type="button">No end date</button></div>
    <p id="uAccMsg" class="msg"></p>
    <h2>Notes (${d.notes.length})</h2>${d.notes.map(n => `<div class="item"><div class="top"><span>${esc(n.fact)}</span><button class="link small" data-note="${n.id}">Delete</button></div></div>`).join('') || '<p class="muted small">None.</p>'}
    <h2>Reminders</h2>${d.reminders.map(r => `<div class="sub">${when(r.due)} — ${esc(r.text)}${r.every_minutes ? ' (every ' + r.every_minutes + ' min)' : ''}</div>`).join('') || '<p class="muted small">None.</p>'}
    <p class="muted small">🔒 Chats are private: you can't read this person's texts here.</p>`;
  $('#sheet').classList.remove('hidden'); document.body.classList.add('modal-open');
  $('#uKeyPolicy').value = u.key_policy || 'default';
  $('#uGuestBrowser').value = u.guest_browser || 'default';
  $('#uSave').onclick = async () => {
    try { await POST('/api/users/' + id, { daily_limit: $('#uLimit').value, paused: $('#uPaused').checked, key_policy: $('#uKeyPolicy').value, guest_browser: $('#uGuestBrowser').value });
      closeSheet(); loadPeople(); }
    catch (er) { $('#uSaveMsg').textContent = er.message; $('#uSaveMsg').className = 'msg err'; }
  };
  $$('[data-note]').forEach(b => b.onclick = async () => { await POST(`/api/users/${id}/notes/${b.dataset.note}/delete`); openUser(id); });
  // 1.1.52: per-person temporary sign-in PIN (status only — PIN never shown again)
  const showTempPin = (st) => {
    const words = !st || !st.set ? 'No temporary PIN is set for this person.'
      : st.locked ? 'Temporary PIN is LOCKED after too many wrong tries — set a new one below.'
      : st.expired ? 'Temporary PIN expired' + (st.expires ? ' on ' + when(st.expires) : '') + ' — set a new one below.'
      : 'Temporary PIN is ON' + (st.expires ? ' — expires ' + when(st.expires) : ' — until you remove it')
        + (st.one_time ? ' · one-time use' : '')
        + (st.last_used_at ? ' · last used ' + when(st.last_used_at) : ' · not used yet') + '.';
    $('#uTempPinState').textContent = words;
    $('#uTempPinRemove').classList.toggle('hidden', !(st && st.set));
    $('#uTempPinSet').textContent = st && st.set ? 'Change PIN' : 'Set PIN';
  };
  showTempPin(d.temp_pin);
  const tempPinGo = (btn, body, done) => busy(btn, 'Saving\u2026', async () => {
    try {
      const r = await POST(`/api/users/${id}/temp-pin`, body);
      $('#uTempPin').value = ''; showTempPin(r.temp_pin); done(r);
    } catch (er) { $('#uTempPinMsg').textContent = er.message; $('#uTempPinMsg').className = 'msg err'; showResult('Could not set the PIN', er.message, false); }
  });
  $('#uTempPinSet').onclick = (e) => tempPinGo(e.currentTarget,
    { pin: $('#uTempPin').value, expiry: $('#uTempPinExpiry').value, one_time: $('#uTempPinOneTime').checked },
    () => { $('#uTempPinMsg').textContent = 'Set \u2713 Give the PIN to ' + u.label + ' now — it will not be shown again.'; $('#uTempPinMsg').className = 'msg ok';
      showResult('Temporary PIN set \u2713', u.label + ' can now sign in on the regular sign-in page with their phone number + this PIN. No one-time PIN will be sent. The PIN will not be shown again.', true); });
  $('#uTempPinGen').onclick = (e) => tempPinGo(e.currentTarget,
    { generate: true, expiry: $('#uTempPinExpiry').value, one_time: $('#uTempPinOneTime').checked },
    (r) => { $('#uTempPinMsg').textContent = 'Generated \u2713 Give the PIN to ' + u.label + ' now — it will not be shown again.'; $('#uTempPinMsg').className = 'msg ok';
      showResult('Temporary PIN: ' + r.generated_pin, 'Give this PIN to ' + u.label + ' now — it will not be shown again. They sign in on the regular sign-in page with their phone number + this PIN; no one-time PIN is sent.', true); });
  $('#uTempPinRemove').onclick = (e) => {
    if (!confirm('Remove the temporary PIN for ' + u.label + '? It stops working at once.')) return;
    busy(e.currentTarget, 'Removing\u2026', async () => {
      try {
        const r = await POST(`/api/users/${id}/temp-pin/remove`);
        showTempPin(r.temp_pin);
        $('#uTempPinMsg').textContent = 'Removed. The temporary PIN no longer works.'; $('#uTempPinMsg').className = 'msg ok';
        showResult('Temporary PIN removed', 'The temporary PIN for ' + u.label + ' no longer works.', true);
      } catch (er) { $('#uTempPinMsg').textContent = er.message; $('#uTempPinMsg').className = 'msg err'; showResult('Could not remove the PIN', er.message, false); }
    });
  };
  // 1.1.31: credits in per-person Settings
  const showCredits = (c) => {
    if (!c || !$('#uCreditsWords')) return;
    $('#uCreditsWords').innerHTML = c.exempt ? 'Admin number — texting does not use credits.'
      : `Balance: <b>${c.balance} credits</b> · ${c.per_segment} per segment in/out · picture ${c.mms_cost}. Texting BALANCE is free for them.`;
    $('#uCreditRecent').innerHTML = (c.recent || []).map(r =>
      `${when(r.ts)} · ${r.delta > 0 ? '+' : ''}${r.delta} (${esc(r.kind)}) → ${r.balance_after}`).join('<br>');
  };
  showCredits(d.credits);
  const creditGo = (btn, body) => busy(btn, 'Saving\u2026', async () => {
    try { const r = await POST(`/api/users/${id}/credits`, body); showCredits(r.credits);
      $('#uCreditMsg').textContent = 'Done \u2713 balance is now ' + r.balance + ' credits.'; $('#uCreditMsg').className = 'msg ok'; }
    catch (er) { $('#uCreditMsg').textContent = er.message; $('#uCreditMsg').className = 'msg err'; showResult('Could not change credits', er.message, false); }
  });
  if ($('#uCreditAddBtn')) $('#uCreditAddBtn').onclick = (e) => creditGo(e.currentTarget, { add: $('#uCreditAdd').value });
  if ($('#uCreditSetBtn')) $('#uCreditSetBtn').onclick = (e) => creditGo(e.currentTarget, { set: $('#uCreditSet').value });
  // 1.0.8: access until a date
  const acc = async (body) => { try { await POST(`/api/users/${id}/access`, body); loadPeople(); openUser(id); } catch (er) { $('#uAccMsg').textContent = er.message; $('#uAccMsg').className = 'msg err'; } };
  $('#uMonth').onclick = () => acc({ months: 1 });
  $('#uUntilSave').onclick = () => $('#uUntil').value ? acc({ until: $('#uUntil').value }) : ($('#uAccMsg').textContent = 'Pick a date first.');
  $('#uNoEnd').onclick = () => acc({ until: null });
}
$('#sheetClose').onclick = () => closeSheet();
function closeSheet() { $('#sheet').classList.add('hidden'); document.body.classList.remove('modal-open'); }
// 1.1.29: popups for focused admin actions (broadcast, temporary PIN, terms editor)
let modalReturnFocus = null;
function openModal(id, focusSel) {
  modalReturnFocus = document.activeElement;
  $(id).classList.remove('hidden');
  document.body.classList.add('modal-open');
  setTimeout(() => { const f = focusSel && $(focusSel); if (f) f.focus(); }, 40);
}
function closeModal(id) {
  $(id).classList.add('hidden');
  if (!document.querySelector('.modal:not(.hidden), .sheet:not(.hidden)')) document.body.classList.remove('modal-open');
  if (modalReturnFocus && modalReturnFocus.focus) modalReturnFocus.focus();
}
$$('.modal').forEach(m => m.addEventListener('click', (e) => { if (e.target === m) closeModal('#' + m.id); }));
$('#sheet').addEventListener('click', (e) => { if (e.target === $('#sheet')) closeSheet(); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const open = document.querySelector('.modal:not(.hidden)');
  if (open) closeModal('#' + open.id);
  else if (!$('#sheet').classList.contains('hidden')) closeSheet();
});
// 1.0.8: the admin's own chats and connected accounts (his web page)

// 1.0.6: which browser runs, in plain words ("Browser: full (visible)" / "Browser: basic")
function browserWords(b) { return b && b.label ? 'Browser: ' + b.label : ''; }
function browserDiag(b) {
  if (!b || !b.mode) return 'Browser: not started';
  const bits = ['Browser: ' + b.label];
  if (b.version) bits.push('Chromium ' + b.version);
  if (b.mode === 'visible' && b.screen) bits.push('virtual screen ' + b.screen);
  if (b.mode === 'basic' && b.why) bits.push(b.why);
  if (b.automatedFlag) bits.push('reports itself as automated');
  return bits.join(' · ');
}
// ---------------- connect: pair with the phone (1.0.4: straight to the QR code) ----------------
let shotUrl = null, loadingShot = false, liveOpenedFor = '';
async function loadConnect() {
  if (VIEW !== 'connect' || document.hidden) return;
  let s = null;
  try {
    s = await GET('/api/messages/status');
    const cls = STATE_CLASS[s.state] || '';
    $('#cState').className = 'state ' + cls; $('#cState').textContent = s.words + (s.detail && !['connected', 'pairing', 'signed_out', 'signin_blocked'].includes(s.state) ? ' — ' + s.detail : '');
    $('#banner').classList.add('hidden');
    const paired = s.state === 'connected', showQr = !!s.qr && s.state === 'pairing';
    const needsSignIn = s.state === 'signed_out' || s.state === 'signin_blocked';
    $('#pairedBox').classList.toggle('hidden', !paired);
    $('#qrCard').classList.toggle('hidden', !showQr); if (showQr && $('#qrImg').getAttribute('src') !== s.qr) $('#qrImg').src = s.qr;
    $('#pairSteps').classList.toggle('hidden', paired);
    $('#gmPair').classList.toggle('hidden', paired);
    $('#gmPair').textContent = showQr ? 'New QR code' : 'Start pairing';
    $('#signinNote').classList.toggle('hidden', !needsSignIn);
    $('#browserLine').textContent = browserWords(s.browserInfo);
    $('#signinNote').textContent = s.state === 'signin_blocked'
      ? (s.browserInfo && s.browserInfo.mode === 'basic'
        ? "Google refused the sign-in from the server's basic browser. Settings → Updates → Update now installs the full one, then Start pairing again."
        : "Google refused the sign-in from the server's browser. Tap Restart browser, then Start pairing, and sign in again.")
      : "Google first wants the phone's Google account signed in, one time. Do it in the picture below: tap a box in the picture and type, the same as on any page. The QR code shows right after.";
    // the live picture opens by itself only when Google asks for the sign-in (or the page needs a hand)
    const wantLive = needsSignIn || s.state === 'other_tab' || s.state === 'error';
    if (wantLive && liveOpenedFor !== s.state) { $('#liveCard').open = true; liveOpenedFor = s.state; }
    if (!wantLive) liveOpenedFor = '';
  } catch {}
  if (!$('#liveCard').open) return;
  if (loadingShot) return; loadingShot = true;
  try {
    const r = await fetch('/api/messages/screen', { credentials: 'same-origin' });
    if (r.status === 200) { liveHeaders(r); const b = await r.blob(); const u = URL.createObjectURL(b); $('#screen').src = u; if (shotUrl) URL.revokeObjectURL(shotUrl); shotUrl = u; if (Date.now() - (live.noteAt || 0) > 4000) $('#screenNote').textContent = 'Live. Tap or click anywhere in the picture; tap a box to type in it.'; }
    else $('#screenNote').textContent = r.status === 204 ? 'No picture (Messages is in test mode or the browser is starting).' : 'Picture not available (' + r.status + ').';
  } catch { } finally { loadingShot = false; }
}
$('#liveCard').addEventListener('toggle', () => { if ($('#liveCard').open) loadConnect(); });
$('#gmPair').onclick = async () => {
  const b = $('#gmPair'); b.disabled = true; const was = b.textContent; b.textContent = 'Getting the QR code…';
  try { await POST('/api/messages/input', { type: 'pair' }); } catch (er) { alert(er.message); }
  finally { b.disabled = false; b.textContent = was; loadConnect(); }
};
// 1.0.7: the live picture works like the page itself. Tap or click a spot and it is clicked there; tap a text box and
// type with the phone's own keyboard (or the computer's); swipe or use the mouse wheel to scroll. "Send keys" stays as a backup.
function picPoint(rect, cx, cy, bl = 0, bt = 0, w = rect.width, h = rect.height) {
  const x = (cx - rect.left - bl) / w, y = (cy - rect.top - bt) / h;
  if (!(w > 0 && h > 0) || x < -0.02 || y < -0.02 || x > 1.02 || y > 1.02) return null;
  return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
}
function fieldAt(fields, p, pad = 0.008) { return (fields || []).find(f => p.x >= f.x - pad && p.x <= f.x + f.w + pad && p.y >= f.y - pad && p.y <= f.y + f.h + pad) || null; }
function typedEdit(was, now) { let k = 0; while (k < was.length && k < now.length && was[k] === now[k]) k++; return { back: was.length - k, text: now.slice(k) }; }
// end of the live picture helpers
const live = { fields: [], focus: null, down: null, touch: null, chain: Promise.resolve(), sent: '', on: false, wheel: 0, wheelAt: null, wheelT: null, typeT: null };
function liveSend(body) { const run = live.chain.then(() => POST('/api/messages/input', body)); live.chain = run.catch(() => {}); return run; }
function liveHeaders(r) {
  try { const f = JSON.parse(r.headers.get('X-MSA-Fields') || '{}'); live.fields = Array.isArray(f) ? f : (f.fields || []); live.focus = f.focus || null; } catch { live.fields = []; }
  if (live.on && live.focus && live.focus.editable) setKeysKind(live.focus.kind);
}
function picAt(cx, cy) { const img = $('#screen'); return picPoint(img.getBoundingClientRect(), cx, cy, img.clientLeft, img.clientTop, img.clientWidth, img.clientHeight); }
function picScale() { const img = $('#screen'); return img.clientHeight ? (img.naturalHeight || img.clientHeight) / img.clientHeight : 1; }
function showDot(cx, cy) { const d = $('#tapDot'), r = $('#screen').parentNode.getBoundingClientRect(); d.classList.add('hidden'); void d.offsetWidth; d.style.left = (cx - r.left) + 'px'; d.style.top = (cy - r.top) + 'px'; d.classList.remove('hidden'); }
function setKeysKind(kind) { const k = $('#liveKeys'), t = kind === 'password' ? 'password' : 'text'; if (k.type !== t) k.type = t; k.inputMode = kind === 'email' ? 'email' : kind === 'number' ? 'numeric' : 'text'; }
function typingOn(kind, fresh) {
  const k = $('#liveKeys'); if (fresh || !live.on) { flushTyping(); k.value = ''; live.sent = ''; }
  $('#liveTyping').classList.remove('hidden'); setKeysKind(kind); live.on = true;
  if (document.activeElement !== k) k.focus({ preventScroll: true });
}
function typingOff() { flushTyping(); live.on = false; $('#liveKeys').value = ''; live.sent = ''; $('#liveTyping').classList.add('hidden'); $('#liveKeys').blur(); }
function flushTyping() {
  clearTimeout(live.typeT); live.typeT = null;
  const now = $('#liveKeys').value; if (now === live.sent) return;
  const e = typedEdit(live.sent, now); live.sent = now;
  liveSend({ type: 'edit', back: e.back, text: e.text }).catch(er => alert(er.message));
}
function tapAt(cx, cy) {
  const p = picAt(cx, cy); if (!p) return;
  showDot(cx, cy);
  // a tap on a text box opens the keyboard right away (a phone only opens it inside the tap itself)
  const f = fieldAt(live.fields, p); if (f) typingOn(f.kind, true);
  $('#screenNote').textContent = 'Clicking there…'; live.noteAt = Date.now();
  const n = live.taps = (live.taps || 0) + 1;
  liveSend({ type: 'click', x: p.x, y: p.y }).then(res => {
    if (n !== live.taps) return;   // a newer tap is on its way; it decides
    const fo = res && res.focus;
    if (fo && fo.editable) { typingOn(fo.kind, !f); $('#screenNote').textContent = 'Clicked. Type now: it goes straight into the box.'; live.noteAt = Date.now(); }
    else { if (live.on) typingOff(); $('#screenNote').textContent = 'Clicked.'; live.noteAt = Date.now(); }
    setTimeout(loadConnect, 350);
  }).catch(er => alert(er.message));
}
(() => {
  const img = $('#screen');
  // a mouse or pen: pointer events (the browser's own image drag and text selection are kept out of the way)
  img.addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch' || e.button > 0) return; e.preventDefault(); live.down = { x: e.clientX, y: e.clientY, id: e.pointerId }; });
  img.addEventListener('pointerup', (e) => {
    const d = live.down; live.down = null; if (e.pointerType === 'touch' || !d || d.id !== e.pointerId) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) <= 12) tapAt(e.clientX, e.clientY);
  });
  // a finger: touch events, so the tap itself can open the phone's keyboard (iPhones only allow it there);
  // one finger taps or swipes, two fingers still pinch-zoom the picture
  img.addEventListener('touchstart', (e) => { const t = e.touches[0]; live.touch = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, multi: false } : { ...(live.touch || {}), multi: true }; }, { passive: true });
  img.addEventListener('touchend', (e) => {
    const d = live.touch; if (!d || e.touches.length) return; live.touch = null; if (d.multi) return;
    const t = e.changedTouches[0], dx = t.clientX - d.x, dy = t.clientY - d.y;
    e.preventDefault();   // no extra mouse click after the tap
    if (Math.hypot(dx, dy) <= 12) return tapAt(t.clientX, t.clientY);
    if (Math.abs(dy) > Math.abs(dx)) {   // a swipe: the page moves with the finger
      const p = picAt(d.x, d.y) || { x: 0.5, y: 0.5 };
      liveSend({ type: 'scroll', px: Math.round(-dy * picScale()), x: p.x, y: p.y }).then(() => setTimeout(loadConnect, 250)).catch(() => {});
    }
  }, { passive: false });
  img.addEventListener('contextmenu', (e) => e.preventDefault());
  img.addEventListener('wheel', (e) => {
    e.preventDefault();
    live.wheel += e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1); live.wheelAt = picAt(e.clientX, e.clientY) || live.wheelAt;
    if (live.wheelT) return;
    live.wheelT = setTimeout(() => {
      const px = Math.round(live.wheel * picScale()), p = live.wheelAt || { x: 0.5, y: 0.5 }; live.wheel = 0; live.wheelT = null;
      if (px) liveSend({ type: 'scroll', px, x: p.x, y: p.y }).then(() => setTimeout(loadConnect, 200)).catch(() => {});
    }, 120);
  }, { passive: false });
  const k = $('#liveKeys');
  k.addEventListener('input', () => { clearTimeout(live.typeT); live.typeT = setTimeout(flushTyping, 150); });
  k.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const special = ['Enter', 'Tab', 'Escape'].includes(e.key) ? e.key : (e.key === 'Backspace' && !k.value ? 'Backspace' : null);
    if (!special) return;
    e.preventDefault(); flushTyping();
    liveSend({ type: 'key', key: special }).then(() => setTimeout(loadConnect, 700)).catch(er => alert(er.message));
    if (special !== 'Backspace') { k.value = ''; live.sent = ''; }
  });
  $('#liveDone').onclick = () => typingOff();
})();
$('#typeBtn').onclick = async () => { const t = $('#typeText').value; if (!t) return; await POST('/api/messages/input', { type: 'text', text: t }).catch(er => alert(er.message)); $('#typeText').value = ''; loadConnect(); };
$$('[data-key]').forEach(b => b.onclick = () => POST('/api/messages/input', { type: 'key', key: b.dataset.key }).then(loadConnect).catch(er => alert(er.message)));
$$('[data-act]').forEach(b => b.onclick = () => {
  const a = b.dataset.act;
  const body = a === 'scrollDown' ? { type: 'scroll', dy: 1 } : a === 'scrollUp' ? { type: 'scroll', dy: -1 } : a === 'messages' ? { type: 'goto', where: 'messages' } : { type: a };
  POST('/api/messages/input', body).then(loadConnect).catch(er => alert(er.message));
});
$('#gmRestart').onclick = () => POST('/api/messages/restart').then(loadConnect).catch(er => alert(er.message));
$('#gmSignout').onclick = () => { if (confirm('Unpair this server from the phone? To use it again you pair again with the QR code.')) POST('/api/messages/signout').then(loadConnect).catch(er => alert(er.message)); };
document.addEventListener('visibilitychange', () => { if (!document.hidden && VIEW === 'connect') loadConnect(); });

// ---------------- AI keys ----------------
async function loadKeys() {
  const d = await GET('/api/keys'); KEYS = d.keys; PRESETS = d.presets;
  $('#brainPolicyWords').innerHTML = 'Brain right now: ' + (d.own_ai_allowed === false
    ? 'people may <b>not</b> add their own keys — the system keys above answer everyone.'
    : { both: 'each person may add <b>their own</b> keys (Brain on their page); their chats run on their keys first, with the system keys above as backup.',
        system: 'the <b>system keys</b> above answer everyone by default (a person can be set differently in People → Settings).',
        own: 'each person must use <b>their own</b> keys by default — no key added, no answer, just a plain message telling them to add one.' }[d.brain_key_policy || 'both']);
  const box = $('#keys'); box.innerHTML = KEYS.length ? '' : '<p class="muted">No keys yet. Tap “+ Add key”. A free Gemini key: aistudio.google.com/apikey · Groq: console.groq.com/keys</p>';
  KEYS.forEach((k, i) => {
    const p = PRESETS.find(x => x.id === k.preset);
    const extra = k.status === 'cooling' && k.resting_until_text ? ' until ' + k.resting_until_text : '';
    const it = el(`<div class="item"><div class="top"><span class="name">${i + 1}. ${esc(k.name)}</span><span class="chip ${k.status}">${statusWord(k.status)}${esc(extra)}</span></div>
      <div class="sub">${esc(p ? p.label : k.kind_label)} · ${esc(k.kind === 'cloudflare' ? (k.effective_chat_model || '') : (k.effective_model || k.model || ''))} · key ${esc(k.masked || '—')}${k.last_error && k.status !== 'ok' ? '<br>' + esc(k.last_error) : ''}${k.last_ok ? '<br>last worked ' + ago(k.last_ok) : ''}</div><div class="acts"></div></div>`);
    const acts = $('.acts', it);
    const add = (label, fn, cls = '') => { const b = el(`<button class="${cls}">${label}</button>`); b.onclick = fn; acts.appendChild(b); };
    add('↑', () => move(i, -1)); add('↓', () => move(i, 1));
    add(k.active ? 'Switch off' : 'Switch on', async () => { await POST('/api/keys/' + k.id, { active: !k.active }); loadKeys(); });
    add('Test', async (e) => { e.target.textContent = 'Testing…'; const r = await POST(`/api/keys/${k.id}/test`).catch(er => ({ ok: false, error: er.message })); alert(r.ok ? 'Works ✓' : 'Did not work: ' + r.error); loadKeys(); });
    if (k.status === 'cooling' || k.status === 'bad') add('Try now', async () => { await POST(`/api/keys/${k.id}/wake`); loadKeys(); });
    add('Edit', () => openKeyForm(k));
    add('Delete', async () => { if (confirm(`Delete the key "${k.name}"?`)) { await POST(`/api/keys/${k.id}/delete`); loadKeys(); } }, 'danger');
    box.appendChild(it);
  });
}
async function move(i, d) { const ids = KEYS.map(k => k.id); const j = i + d; if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; await POST('/api/keys/reorder', { ids }); loadKeys(); }
$('#addKeyBtn').onclick = () => openKeyForm(null);
function openKeyForm(k) {
  editingKey = k;
  $('#kfTitle').textContent = k ? 'Edit “' + k.name + '”' : 'Add a key';
  $('#kfPreset').innerHTML = PRESETS.map(p => `<option value="${p.id}">${esc(p.label)}</option>`).join('');
  $('#kfPreset').value = k ? k.preset : 'gemini';
  $('#kfName').value = k ? k.name : ''; $('#kfKey').value = ''; $('#kfKey').placeholder = k ? 'leave empty to keep the saved key (' + (k.masked || '') + ')' : 'paste the key';
  $('#kfActive').checked = k ? k.active : true;
  presetChanged(!k);
  if (k) { $('#kfBase').value = k.base_url || ''; $('#kfModel').value = k.kind === 'cloudflare' ? (k.chat_model || '') : (k.model || ''); $('#kfAcct').value = k.account_id || ''; }
  msg($('#kfMsg'), ''); $('#keyForm').classList.remove('hidden'); $('#keyForm').scrollIntoView({ behavior: 'smooth' });
}
function presetChanged(fill = true) {
  const p = PRESETS.find(x => x.id === $('#kfPreset').value) || PRESETS[0];
  $('#kfHelp').textContent = p.help || '';
  $('#kfAcctL').classList.toggle('hidden', p.kind !== 'cloudflare');
  $('#kfBaseL').classList.toggle('hidden', p.kind !== 'openai');
  $('#kfModelL').firstChild.textContent = p.kind === 'cloudflare' ? 'Chat model (blank = default)' : p.kind === 'gemini' ? 'Model (blank = default)' : 'Model';
  if (fill) { $('#kfBase').value = p.base_url || ''; $('#kfModel').value = p.model || ''; if (!$('#kfName').value || PRESETS.some(x => $('#kfName').value.startsWith(x.label))) $('#kfName').value = p.label + ' ' + (KEYS.filter(k => k.preset === p.id).length + 1); }
}
$('#kfPreset').onchange = () => presetChanged(true);
$('#kfCancel').onclick = () => $('#keyForm').classList.add('hidden');
$('#kfSave').onclick = async () => {
  const p = PRESETS.find(x => x.id === $('#kfPreset').value);
  const b = { name: $('#kfName').value, kind: p.kind, active: $('#kfActive').checked };
  if (p.kind === 'openai') { b.base_url = $('#kfBase').value; b.model = $('#kfModel').value; }
  if (p.kind === 'gemini') b.model = $('#kfModel').value;
  if (p.kind === 'cloudflare') { b.account_id = $('#kfAcct').value; b.chat_model = $('#kfModel').value; }
  if ($('#kfKey').value.trim()) b.key = $('#kfKey').value.trim();
  try { if (editingKey) await POST('/api/keys/' + editingKey.id, b); else await POST('/api/keys', b); $('#kfKey').value = ''; $('#keyForm').classList.add('hidden'); loadKeys(); }
  catch (er) { msg($('#kfMsg'), er.message); }
};


// ---------------- sites (1.0.2) ----------------
let SITES = null;
function showSites(d) {
  SITES = d; const c = d.settings;
  $('#sApproval').checked = !!c.approval; $('#sMode').value = c.mode; $('#sQuota').value = c.quota_mb; $('#sMax').value = c.max_sites;
  $('#sApprovalHelp').textContent = c.approval ? 'On: after the person\'s YES, you get a picture and a private preview link (text + here) and approve or reject.' : 'Off: the person\'s own YES puts their site online.';
  const ch = $('#sChosen'); ch.classList.toggle('hidden', c.mode !== 'chosen');
  ch.innerHTML = c.mode === 'chosen' ? (d.people.length ? d.people.map(p => `<label class="check"><input type="checkbox" data-pid="${p.id}" ${p.chosen ? 'checked' : ''}> ${esc(p.label)} <span class="muted small">${esc(p.used)}</span></label>`).join('') : '<p class="muted small">No approved people yet.</p>') : '';
  $$('[data-pid]', ch).forEach(i => i.onchange = async () => { try { showSites(await POST('/api/sites/people/' + i.dataset.pid, { allowed: i.checked })); } catch (er) { msg($('#sMsg'), er.message); } });
  $('#sWaitCard').classList.toggle('hidden', !d.waiting.length);
  $('#sWaiting').innerHTML = d.waiting.map(r => `<div class="item"><div class="top"><span class="name">${esc(r.site)}</span><span class="chip pending">S${r.id}</span></div>
    <div class="sub">${esc(r.user)} · ${ago(r.since)}</div>${r.shot ? `<img class="shot" src="${esc(r.shot)}" alt="Picture of ${esc(r.site)}">` : ''}
    <div class="sub"><a href="${esc(r.preview)}" target="_blank" rel="noopener">Open private preview</a> · goes to ${esc(r.url)}</div>
    <div class="acts"><button class="primary" data-ok="${r.id}">Approve</button><button class="danger" data-no="${r.id}">Reject</button></div></div>`).join('');
  $$('[data-ok]').forEach(b => b.onclick = () => decideSite(b.dataset.ok, true));
  $$('[data-no]').forEach(b => b.onclick = () => decideSite(b.dataset.no, false));
  $('#sList').innerHTML = d.sites.length ? d.sites.map(x => `<div class="item"><div class="top"><span class="name">${esc(x.name)}</span><span class="muted small">${esc(x.size)}</span></div>
    <div class="sub">${esc(x.user)} · ${when(x.updated)}</div><div class="sub"><a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.url.replace(/^https?:\/\//, ''))}</a></div>
    <div class="acts"><button class="danger" data-un="${x.id}">Unpublish</button></div></div>`).join('') : '<p class="muted small">No published sites yet.</p>';
  $$('[data-un]').forEach(b => b.onclick = async () => { const x = d.sites.find(s => String(s.id) === b.dataset.un); if (!confirm(`Take "${x.name}" by ${x.user} offline? They get a short text.`)) return; try { showSites(await POST('/api/sites/' + b.dataset.un + '/unpublish')); } catch (er) { msg($('#sMsg'), er.message); } });
  sitesBadge(d.waiting.length);
}
async function loadSites() { try { showSites(await GET('/api/sites')); } catch (er) { msg($('#sMsg'), er.message); } }
async function decideSite(id, yes) {
  try { const r = await POST(`/api/sites/requests/${id}/${yes ? 'approve' : 'reject'}`); showSites(r); msg($('#sMsg'), yes ? 'Published. They got the link.' : 'Rejected. They were told.', true); }
  catch (er) { msg($('#sMsg'), er.message); loadSites(); }
}
$('#sMode').onchange = () => { if (SITES) showSites({ ...SITES, settings: { ...SITES.settings, mode: $('#sMode').value } }); };
$('#sSave').onclick = async () => {
  try { showSites(await POST('/api/sites/settings', { approval: $('#sApproval').checked, mode: $('#sMode').value, quota_mb: $('#sQuota').value, max_sites: $('#sMax').value })); msg($('#sMsg'), 'Saved.', true); }
  catch (er) { msg($('#sMsg'), er.message); }
};

// ---------------- settings ----------------
let GOOGLE_HAS_SECRET = false;   // 1.1.5: Save must know whether a secret is already stored (the box is always shown empty)
async function loadGoogle() {
  try {
    const { google: g, google_login_enabled } = await GET('/api/integrations');
    GOOGLE_HAS_SECRET = !!g.has_secret;
    GOOGLE_KEY_READY = !!g.ready; GOOGLE_LOGIN_ON = !!google_login_enabled;
    showGoogleLoginWarn();
    // 1.1.41: exact Google Cloud values, computed server-side from the public address
    $('#gHome').textContent = g.homepage_url || ''; $('#gPrivacy').textContent = g.privacy_url || '';
    $('#gTerms').textContent = g.terms_url || ''; $('#gOrigin').textContent = g.javascript_origin || '';
    if ($('#gScopesConnect')) $('#gScopesConnect').textContent = (g.connect_scopes || []).join(' ');
    if ($('#gScopesSignin')) $('#gScopesSignin').textContent = (g.signin_scopes || ['openid','email','profile']).join(' ');
    $('#gRedirect').textContent = g.redirect_uri; $('#gId').value = g.client_id || '';
    $('#gSecret').placeholder = g.has_secret ? '(saved — paste a new one to change)' : 'paste the Client secret';
    $('#gState').textContent = g.ready ? `Key saved ✓ · ${g.connected} Google account${g.connected === 1 ? '' : 's'} connected` : 'No key yet — paste the Client ID and secret below';
    $('#gState').className = 'state ' + (g.ready ? 'ok' : 'muted');
    showGoogleVerification(g.domain_verification || {});
    $('#gHttps').textContent = g.https ? '' : 'Note: Google only accepts a redirect address that starts with https:// (your dashboard address). Open the dashboard through its https address so this matches.';
  } catch {}
}
let GOOGLE_KEY_READY = false, GOOGLE_LOGIN_ON = false;
function showGoogleLoginWarn() {
  const on = $('#loginGoogle') ? $('#loginGoogle').checked : GOOGLE_LOGIN_ON;
  const show = on && !GOOGLE_KEY_READY;
  for (const id of ['#googleLoginWarn', '#googleLoginWarn2']) { const n = $(id); if (n) n.classList.toggle('hidden', !show); }
}
$('#loginGoogle').onchange = showGoogleLoginWarn;
// 1.1.41: Copy buttons for the Google setup values — press shows it worked (or says why not)
for (const btn of $$('[data-copy]')) btn.onclick = async () => {
  const text = ($('#' + btn.dataset.copy) || {}).textContent || '';
  const was = btn.textContent;
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else { const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); if (!ok) throw new Error('copy refused'); }
    btn.textContent = 'Copied ✓';
  } catch { btn.textContent = 'Copy failed'; showResult('Could not copy', 'Copy this value by hand:\n' + text, false); }
  setTimeout(() => { btn.textContent = was; }, 1800);
};
$('#gSave').onclick = async () => {
  const say = (t, ok) => { $('#gMsg').textContent = t; $('#gMsg').className = 'msg ' + (ok ? 'ok' : 'err'); $('#gMsg').scrollIntoView({ block: 'nearest' }); };
  const id = $('#gId').value.trim(), sec = $('#gSecret').value;
  if (!id) { say('Paste the Client ID first — it comes from Google Cloud → Credentials.', false); return; }
  if (!sec && !GOOGLE_HAS_SECRET) { say('Paste the Client secret too — the ID alone does not turn Google connect on. Both are on the same Google Cloud screen.', false); return; }   // 1.1.5: an ID-only save used to say "Saved." and change nothing — that read as "it doesn't work"
  try {
    const r = await POST('/api/integrations/google', { client_id: id, ...(sec ? { client_secret: sec } : {}) });
    $('#gSecret').value = '';
    say(r.google && r.google.ready ? 'Saved — the one-time Google key is in ✓ Google connect and Google sign-in can now work.' : 'Saved.', true);
    loadGoogle();
  } catch (er) { say(er.message, false); }
};
// 1.1.43: Google domain verification — paste file name/content or meta tag,
// save with working state + result popup (never silent), removable.
function showGoogleVerification(v) {
  if (!$('#gVerifyName')) return;
  $('#gVerifyName').value = v.file_name || '';
  $('#gVerifyContent').value = v.file_content || '';
  $('#gVerifyMeta').value = v.meta_code || '';
  const parts = [];
  if (v.file_name) parts.push('HTML file saved ✓ (' + v.file_name + ')');
  if (v.meta_code) parts.push('Meta tag saved ✓ (on the home page)');
  $('#gVerifyState').textContent = parts.length ? parts.join(' · ') + ' — now press Verify in Google' : 'No verification saved yet';
  $('#gVerifyState').className = 'state ' + (parts.length ? 'ok' : 'muted');
  const row = $('#gVerifyUrlRow');
  if (v.file_url) { $('#gVerifyUrl').textContent = v.file_url; $('#gVerifyUrl').href = '/' + v.file_name; row.classList.remove('hidden'); }
  else row.classList.add('hidden');
}
$('#gVerifySave').onclick = () => busy($('#gVerifySave'), 'Saving…', async () => {
  const say = (t, ok) => { $('#gVerifyMsg').textContent = t; $('#gVerifyMsg').className = 'msg ' + (ok ? 'ok' : 'err'); };
  try {
    const r = await POST('/api/integrations/google/verification', {
      file_name: $('#gVerifyName').value, file_content: $('#gVerifyContent').value, meta: $('#gVerifyMeta').value });
    showGoogleVerification(r.domain_verification || {});
    const v = r.domain_verification || {};
    const what = [v.file_name ? 'the HTML file at ' + v.file_url : '', v.meta_code ? 'the meta tag on the home page' : ''].filter(Boolean).join(' and ');
    say(what ? 'Saved ✓ Google can now read ' + what + '.' : 'Saved — verification is empty.', true);
    showResult('Verification saved ✓', what
      ? 'Google can now read ' + what + '.\n\nGo back to Google and press Verify.'
      : 'No verification file or meta tag is saved. Paste what Google gave you, then Save again.', !!what);
  } catch (er) { say(er.message, false); showResult('Could not save verification', er.message, false); }
});
$('#gVerifyRemove').onclick = () => busy($('#gVerifyRemove'), 'Removing…', async () => {
  try {
    const r = await POST('/api/integrations/google/verification', { file_name: '', file_content: '', meta: '' });
    showGoogleVerification(r.domain_verification || {});
    $('#gVerifyMsg').textContent = 'Removed. The verification file and meta tag are gone.';
    $('#gVerifyMsg').className = 'msg ok';
    showResult('Verification removed', 'The HTML file and meta tag are no longer served. If Google already verified the domain, keep in mind Google re-checks from time to time — leaving the verification in place is safer.', true);
  } catch (er) { showResult('Could not remove', er.message, false); }
});
async function loadSpeed() {
  try {
    const d = await GET('/api/speed');
    const s1 = (ms) => ms == null ? '—' : (ms / 1000).toFixed(1) + ' s';
    $('#speedBox').innerHTML = d.jobs.length ? `<span>AI calls per reply</span><b>${d.avg_ai_calls}</b><span>Thinking</span><b>${s1(d.avg_think_ms)}</b><span>Waiting in line</span><b>${s1(d.avg_queue_ms)}</b><span>Texting it (queued → sent)</span><b>${s1(d.avg_send_ms)}</b><span>Last ${d.jobs.length}</span><b class="small">${d.jobs.slice(0, 8).map(j => j.timing.ai_calls + ' call' + (j.timing.ai_calls === 1 ? '' : 's') + ' ' + s1(j.timing.total_ms)).join(' · ')}</b>` : '<span>No replies measured yet</span><b>—</b>';
  } catch {}
}
async function loadSettings() {
  loadGoogle(); loadSpeed(); loadTemp(); loadWhatsapp(); loadJuliet(); loadTerms(); loadSimplesender(); loadMail(); loadGenerate(); loadLocalBrain();
  checkUpdates(false);   // 1.0.3: first and on its own (before, a slow or failed part above it left "Checking…" forever)
  try {
    const d = await GET('/api/settings');
    $$('#v-settings [data-s]').forEach(i => { const v = d.settings[i.dataset.s] ?? ''; if (i.type === 'checkbox') i.checked = v === '1'; else { i.value = v; if (i.tagName === 'SELECT' && !i.value) i.selectedIndex = 0; } });
    $('#adminPhones').value = d.admin_phones.join(', '); if (d.portal_url) $('#portalUrl').textContent = d.portal_url; $('#pwUser').value = d.admin_username || 'admin';
  } catch (er) { msg($('#setMsg'), er.message); }
  try {
    const a = await GET('/api/activity');
    $('#activity').innerHTML = a.items.map(x => `<div><span class="muted">${when(x.ts)}</span> <b>${esc(x.action)}</b> ${esc(x.detail)}</div>`).join('');
  } catch {}
  try { const me = await GET('/api/me'); $('#ver').textContent = 'Message Assistant ' + me.version; reloadIfNewVersion(me.version); } catch {}
  try { const m = await GET('/api/messages/status'); $('#diagBrowser').textContent = browserDiag(m.browserInfo); } catch {}
}
// ---------------- 1.1.54: small local brain (Settings → Brain) ----------------
function renderLocalBrain(lb) {
  const n = $('#localBrainStatus'); if (!n || !lb) return;
  n.innerHTML = `<span>Local brain</span><b>${esc(lb.words)}</b>` +
    `<span>Model / routing</span><b>${esc(lb.model_label)} · ${esc(lb.routing)} · ${lb.threads} thread(s) of ${lb.cores || '?'} cores, low priority · ${lb.concurrency} at a time · timeout ${lb.timeout_seconds}s</b>` +
    ((lb.state === 'downloading' || lb.state === 'installing') ? `<span>Progress</span><b>${lb.progress || 0}% — this page refreshes itself</b>` : '') +
    (lb.ram ? `<span>RAM guard</span><b>${lb.ram.total_mb} MB total, ${lb.ram.available_mb} MB available${lb.ram.swap_used_mb ? ', swap used ' + lb.ram.swap_used_mb + ' MB' : ''} · recommended for this server: ${esc(lb.recommended_label || '')}</b>` : '') +
    ((lb.models || []).map(m => `<span>${esc(m.label)}</span><b>${m.downloaded ? 'downloaded ✓' : 'not downloaded'} · ${esc(m.download_gb)} · ${esc(m.ram)}${m.fits ? '' : ' · DOES NOT FIT this server — download refused'}</b>`).join('')) +
    (lb.paused ? `<span>Auto-pause</span><b>${esc(lb.pause_reason || 'slow/failing')} — cloud answers meanwhile; turning the switch off/on clears it</b>` : '');
  if (lb.state === 'downloading' || lb.state === 'installing') setTimeout(loadLocalBrain, 4000);
}
async function loadLocalBrain() {
  try { const d = await GET('/api/localbrain'); renderLocalBrain(d.local_brain); } catch {}
}
$('#localBrainDownload').onclick = (ev) => busy(ev.currentTarget, 'Starting download…', async () => {
  try {
    const r = await api('POST', '/api/localbrain/download', {}, 30000);
    renderLocalBrain(r.local_brain);
    const refused = r.local_brain.ram_guard && !r.local_brain.ram_guard.fits_total;
    msg($('#localBrainMsg'), r.local_brain.words, !refused);
    showResult(refused ? 'RAM guard: too big for this server' : 'Local brain', r.local_brain.words, !refused);
  } catch (er) { msg($('#localBrainMsg'), er.message); showResult('Could not start download', er.message, false); }
});
$('#localBrainTest').onclick = (ev) => busy(ev.currentTarget, 'Asking the local brain…', async () => {
  try {
    const r = await api('POST', '/api/localbrain/test', {}, 240000);
    renderLocalBrain(r.local_brain);
    msg($('#localBrainMsg'), r.test.words, r.test.ok);
    showResult(r.test.ok ? 'Local brain works ✓' : 'Local brain not ready yet', r.test.words, r.test.ok);
  } catch (er) { msg($('#localBrainMsg'), er.message); showResult('Test failed', er.message, false); }
});
$('#localBrainRemove').onclick = (ev) => busy(ev.currentTarget, 'Removing…', async () => {
  try {
    const sel = document.querySelector('[data-s="local_brain_model"]'); const r = await api('POST', '/api/localbrain/remove', { model: sel && sel.value ? sel.value : undefined }, 30000);
    renderLocalBrain(r.local_brain);
    msg($('#localBrainMsg'), 'Removed. ' + r.local_brain.words, true);
    showResult('Local brain removed', 'The model and engine are deleted from this server. ' + r.local_brain.words, true);
  } catch (er) { msg($('#localBrainMsg'), er.message); showResult('Could not remove', er.message, false); }
});
// ---------------- 1.1.45: Image & Video generator settings ----------------
async function loadGenerate() {
  try {
    const d = await GET('/api/generate'); const g = d.generate;
    const rows = (list) => list.map(p => `<span>${esc(p.label)}</span><b>${p.ready ? 'ready ✓' : 'not set'} — ${esc(p.note)}</b>`).join('');
    $('#genProviders').innerHTML = rows(g.providers || []);
    $('#genTts').innerHTML = rows(g.tts || []);
    if (g.yiddish) { const y = g.yiddish;
      $('#genYiddish').innerHTML = `<span>Yiddish voice (Avremi)</span><b>${esc(y.words)}</b>` +
        (y.state === 'downloading' || y.state === 'installing' ? `<span>Progress</span><b>${y.progress || 0}% — this page refreshes itself</b>` : '');
      if (y.state === 'downloading' || y.state === 'installing') setTimeout(loadGenerate, 4000);
    }
    $('#genFreeProviders').innerHTML = (g.free_providers || []).map(p =>
      `<span>${esc(p.label)}</span><b>${p.ready ? 'ready ✓' : 'not set'} · $0.00/clip — ${esc(p.note)}</b>`).join('') +
      `<span>Free-only mode</span><b>${g.free_only ? 'ON — paid video never offered/spent' : 'OFF — paid routes may be offered with YES VIDEO cost confirm'}</b>`;
    $('#genAgnesModel').value = g.agnes_model || ''; $('#genBigmodelModel').value = g.bigmodel_model || '';
    $('#genHfSpaceUrl').value = g.hf_space_url || ''; $('#genHfSpaceApi').value = g.hf_space_api || 'generate_video';
    $('#genHfSpaceMode').value = g.hf_space_mode || 'prompt_duration_aspect_image'; $('#genLocalCmd').value = g.local_video_cmd || '';
    $('#genRealProviders').innerHTML = (g.real_providers || []).map(p =>
      `<span>${esc(p.label)}</span><b>${p.ready ? 'ready ✓' : 'not set'} · ${esc(p.model || '')} · approx ${esc(p.approx_clip)}/clip — ${esc(p.note)}</b>`).join('');
    $('#genFalModel').value = g.fal_model || ''; $('#genReplicateModel').value = g.replicate_model || '';
    $('#genGeminiVideoModel').value = g.gemini_video_model || ''; $('#genCustomCost').value = g.custom_clip_cost || '';
    $('#genVideoUrl').value = g.video_provider_url || ''; $('#genVideoModel').value = g.video_provider_model || '';
    $('#genElevenVoice').value = g.elevenlabs_voice || ''; $('#genElevenModel').value = g.elevenlabs_model || '';
    $('#genOpenaiModel').value = g.openai_tts_model || ''; $('#genOpenaiVoice').value = g.openai_tts_voice || '';
    if (g.last_test) msg($('#genTestMsg'), (g.last_error ? 'Last test failed: ' + g.last_error : 'Last test worked ✓') + ' (' + when(g.last_test) + ')', !g.last_error);
  } catch {}
}
$('#genTestBtn').onclick = (ev) => busy(ev.currentTarget, 'Making a test picture…', async () => {
  try {
    const r = await api('POST', '/api/generate/test', {}, 180000);
    msg($('#genTestMsg'), r.test.words, r.test.ok);
    showResult(r.test.ok ? 'Picture routes work ✓' : 'Picture routes could not make it', r.test.words, r.test.ok);
    loadGenerate();
  } catch (er) { msg($('#genTestMsg'), er.message); showResult('Test failed', er.message, false); }
});
$('#genFreeTestBtn').onclick = (ev) => busy(ev.currentTarget, 'Checking free routes…', async () => {
  try {
    const r = await api('POST', '/api/generate/free-test', {}, 60000);
    msg($('#genFreeTestMsg'), r.test.words, r.test.ok);
    showResult(r.test.ok ? 'Free routes checked ✓' : 'No free route connected yet', r.test.words, r.test.ok);
    loadGenerate();
  } catch (er) { msg($('#genFreeTestMsg'), er.message); showResult('Test failed', er.message, false); }
});
// 1.1.53: Yiddish voice download/test/remove — busy + result popup, never silent
$('#genYiddishDownload').onclick = (ev) => busy(ev.currentTarget, 'Starting download…', async () => {
  try {
    const r = await api('POST', '/api/generate/yiddish/download', {}, 30000);
    msg($('#genYiddishMsg'), r.yiddish.words, true);
    showResult('Yiddish voice', r.yiddish.words, true);
    loadGenerate();
  } catch (er) { msg($('#genYiddishMsg'), er.message); showResult('Could not start download', er.message, false); }
});
$('#genYiddishTest').onclick = (ev) => busy(ev.currentTarget, 'Reading sample…', async () => {
  try {
    const r = await api('POST', '/api/generate/yiddish/test', {}, 180000);
    msg($('#genYiddishMsg'), r.test.words, r.test.ok);
    if (r.test.sample) { const a = $('#genYiddishAudio'); a.src = r.test.sample; a.classList.remove('hidden'); }
    showResult(r.test.ok ? 'Yiddish voice works ✓' : 'Yiddish voice not ready yet', r.test.words, r.test.ok);
    loadGenerate();
  } catch (er) { msg($('#genYiddishMsg'), er.message); showResult('Test failed', er.message, false); }
});
$('#genYiddishRemove').onclick = (ev) => busy(ev.currentTarget, 'Removing…', async () => {
  try {
    const r = await api('POST', '/api/generate/yiddish/remove', {}, 30000);
    $('#genYiddishAudio').classList.add('hidden');
    msg($('#genYiddishMsg'), 'Removed. ' + r.yiddish.words, true);
    showResult('Yiddish voice removed', 'The model and engine are deleted from this server. ' + r.yiddish.words, true);
    loadGenerate();
  } catch (er) { msg($('#genYiddishMsg'), er.message); showResult('Could not remove', er.message, false); }
});
$('#genKeysSave').onclick = (ev) => busy(ev.currentTarget, 'Testing keys…', async () => {
  const b = { gen_video_provider_url: $('#genVideoUrl').value, gen_video_provider_model: $('#genVideoModel').value,
    gen_elevenlabs_voice: $('#genElevenVoice').value, gen_elevenlabs_model: $('#genElevenModel').value,
    gen_openai_tts_model: $('#genOpenaiModel').value, gen_openai_tts_voice: $('#genOpenaiVoice').value,
    gen_fal_model: $('#genFalModel').value, gen_replicate_model: $('#genReplicateModel').value,
    gen_gemini_video_model: $('#genGeminiVideoModel').value, gen_custom_clip_cost: $('#genCustomCost').value,
    gen_agnes_model: $('#genAgnesModel').value, gen_bigmodel_model: $('#genBigmodelModel').value,
    gen_hf_space_url: $('#genHfSpaceUrl').value, gen_hf_space_api: $('#genHfSpaceApi').value,
    gen_hf_space_mode: $('#genHfSpaceMode').value, gen_local_video_cmd: $('#genLocalCmd').value };
  if ($('#genElevenKey').value.trim()) b.elevenlabs_key = $('#genElevenKey').value.trim();
  if ($('#genOpenaiKey').value.trim()) b.openai_tts_key = $('#genOpenaiKey').value.trim();
  if ($('#genVideoKey').value.trim()) b.video_provider_key = $('#genVideoKey').value.trim();
  if ($('#genFalKey').value.trim()) b.fal_key = $('#genFalKey').value.trim();
  if ($('#genReplicateKey').value.trim()) b.replicate_key = $('#genReplicateKey').value.trim();
  if ($('#genAgnesKey').value.trim()) b.agnes_key = $('#genAgnesKey').value.trim();
  if ($('#genBigmodelKey').value.trim()) b.bigmodel_key = $('#genBigmodelKey').value.trim();
  if ($('#genHfToken').value.trim()) b.hf_token = $('#genHfToken').value.trim();
  try {
    const r = await api('POST', '/api/generate/keys', b, 60000);
    const words = Object.values(r.results || {}).join(' ') || 'Saved ✓';
    msg($('#genKeysMsg'), words, true); showResult('Voice/video keys saved ✓', words, true);
    $('#genElevenKey').value = ''; $('#genOpenaiKey').value = ''; $('#genVideoKey').value = ''; $('#genFalKey').value = ''; $('#genReplicateKey').value = ''; $('#genAgnesKey').value = ''; $('#genBigmodelKey').value = ''; $('#genHfToken').value = '';
    loadGenerate();
  } catch (er) { msg($('#genKeysMsg'), er.message); showResult('Could not save', er.message, false); }
});
// ---------------- updates (1.0.1; 1.0.3: a check always ends, editable update source) ----------------
const CHECK_LIMIT_MS = 15000;
let updBusy = false, srcEditing = false;
function updLine(text, cls) { const p = $('#updVer'); p.textContent = text; p.className = 'updstat ' + (cls || ''); }
const srcLabel = (s) => String(s || '').replace(/^https?:\/\//, '');
function showSource(u) {
  if (!u || !u.source_default) return;
  $('#usrc').options[0].textContent = srcLabel(u.source_default) + ' (default)';
  if (!srcEditing) { $('#usrc').value = u.source ? 'custom' : 'default'; $('#usrcLink').value = u.source || ''; }
  $('#usrcBox').classList.toggle('hidden', $('#usrc').value !== 'custom');
  $('#usrcOrder').innerHTML = (u.sources || []).map((s, i) => `<li>${esc(srcLabel(s))}${i === 0 ? ' <span class="muted">— first</span>' : ''}</li>`).join('');
}
function showUpdates(u) {
  const state = u.state || (u.update_available ? 'available' : u.latest ? 'up_to_date' : 'error');
  const words = u.words || (state === 'available' ? `${u.latest} available — Update now` : state === 'up_to_date' ? `Up to date (${u.current})` : 'Couldn\'t reach the update source');
  updLine(words, state === 'available' ? 'new' : state === 'up_to_date' ? 'ok' : 'err');
  $('#updSub').textContent = `This server: ${u.current}` + (u.checked_at ? ` · checked ${when(u.checked_at)}` : '') + (u.checked_from ? ` from ${u.checked_from}` : '') + (state === 'error' && (u.detail || u.check_error) ? ` · ${u.detail || u.check_error}` : '');
  if ($('#updAuto')) $('#updAuto').checked = !!u.auto;
  $('#updNow').disabled = !!u.pending || state === 'up_to_date';
  $('#updNotes').classList.toggle('hidden', !(u.update_available && u.notes));
  $('#updNotes').textContent = u.update_available && u.notes ? 'What\'s new in ' + u.latest + ':\n' + u.notes : '';
  const l = u.last;
  $('#updLast').textContent = u.pending ? 'An update is running…'
    : u.stuck ? 'Update now did not start on the server. On the server type: sudo messageassistant update'
    : (l && l.at && l.result !== 'up_to_date' ? `Last update: ${when(Date.parse(l.at))} — ${l.message || l.result}` : '');
  showSource(u);
}
async function checkUpdates(fresh) {
  if (updBusy) return; updBusy = true;
  updLine('Checking…', 'busy'); $('#updCheck').disabled = true;
  try { showUpdates(fresh ? await api('POST', '/api/update/check', {}, CHECK_LIMIT_MS) : await api('GET', '/api/update', undefined, CHECK_LIMIT_MS)); }
  catch (er) { updLine('Couldn\'t reach the update source', 'err'); $('#updSub').textContent = er.timeout ? 'No answer in 15 seconds. Try again in a minute.' : er.message; }
  finally { updBusy = false; $('#updCheck').disabled = false; }
}
if ($('#updAuto')) $('#updAuto').onchange = async () => {
  try { showUpdates(await POST('/api/update/auto', { on: $('#updAuto').checked })); msg($('#updMsg'), $('#updAuto').checked ? 'Auto-update is on.' : 'Auto-update is off.', true); }
  catch (er) { msg($('#updMsg'), er.message); }
};
$('#updCheck').onclick = () => checkUpdates(true);
$('#usrc').onchange = () => { srcEditing = true; $('#usrcBox').classList.toggle('hidden', $('#usrc').value !== 'custom'); if ($('#usrc').value === 'custom') $('#usrcLink').focus(); };
$('#usrcLink').oninput = () => { srcEditing = true; };
$('#usrcSave').onclick = async () => {
  try {
    const r = $('#usrc').value === 'default' ? await POST('/api/update/source/reset') : await POST('/api/update/source', { url: $('#usrcLink').value });
    srcEditing = false; showSource(r); msg($('#usrcMsg'), r.source ? 'Saved.' : 'Saved: using the default.', true); checkUpdates(true);
  } catch (er) { msg($('#usrcMsg'), er.message); }
};
$('#usrcReset').onclick = async () => {
  try { const r = await POST('/api/update/source/reset'); srcEditing = false; showSource(r); msg($('#usrcMsg'), 'Back to the default.', true); checkUpdates(true); }
  catch (er) { msg($('#usrcMsg'), er.message); }
};
$('#updNow').onclick = async () => {
  if (!confirm('Update now? The assistant restarts for about a minute.')) return;
  try {
    const r = await POST('/api/update/now'); msg($('#updMsg'), r.words, true); $('#updNow').disabled = true;
    const was = (await api('GET', '/api/update', undefined, CHECK_LIMIT_MS)).current; let n = 0;
    const t = setInterval(async () => {
      n++; try { const u = await api('GET', '/api/update/log', undefined, CHECK_LIMIT_MS); if (u.log) { $('#updLog').classList.remove('hidden'); $('#updLog').textContent = u.log; $('#updLog').scrollTop = 1e9; } if (!u.pending || u.current !== was || n > 60) { clearInterval(t); showUpdates(u); if (u.current !== was) { msg($('#updMsg'), 'Updated to ' + u.current + '. Reloading…', true); setTimeout(() => reloadIfNewVersion(u.current), 1500); } } } catch {}
    }, 5000);
  } catch (er) { msg($('#updMsg'), er.message); }
};

async function saveSettings(ev) {
  const btn = ev && ev.currentTarget;
  return busy(btn, 'Saving\u2026', async () => {
  const b = { admin_phones: $('#adminPhones').value };
  $$('#v-settings [data-s]').forEach(i => { b[i.dataset.s] = i.type === 'checkbox' ? (i.checked ? '1' : '0') : i.value; });
  const say = (t, ok) => { msg($('#setMsg'), t, ok); $$('.setMsg2').forEach(n => msg(n, t, ok)); };
  try { await POST('/api/settings', b); say('Saved \u2713', true); setSettingsDirty(false); loadWhatsapp(); loadJuliet(); loadGoogle(); }
  catch (er) { say(er.message, false); showResult('Could not save', er.message, false); }
  });
}
$$('.saveSettingsBtn').forEach(b => b.onclick = saveSettings);
$('#backupBtn').onclick = async () => { try { const r = await POST('/api/backup'); msg($('#setMsg'), 'Saved ' + r.file, true); } catch (er) { msg($('#setMsg'), er.message); } };
$('#pwSave').onclick = async () => {
  try { await POST('/api/password', { username: $('#pwUser').value, current: $('#pwCur').value, password: $('#pwNew').value }); alert('Password changed. Sign in again.'); showLogin(); }
  catch (er) { msg($('#pwMsg'), er.message); }
};

// ---------------- start ----------------
(async () => {
  try {
    const me = await GET('/api/me');
    if (me.signed_in) { CSRF = me.csrf; showApp(); return; }
    showLogin();
    try { const u = await GET('/api/u/me'); applyLoginMethods(u.login, u.enabled); } catch { applyLoginMethods(); }
    if (location.hash === '#admin') { location.replace('/admin'); return; }   // 1.1.28: old entry lands on /admin
    if (IS_ADMIN_PAGE) showAdminLogin(true);
    const q = new URLSearchParams(location.search);
    if (q.get('google') === 'link') { loginForm('#fGoogleLink'); history.replaceState(null, '', location.pathname); }
    if (q.get('connect_error')) { msg($('#loginMsg'), q.get('connect_error')); history.replaceState(null, '', location.pathname); }
  } catch { showLogin(); }
})();
$('#toBrainSettings').onclick = () => openSettingsSection('brainCard');

// 1.1.24: temporary login password + WhatsApp connect (admin side)
function showTemp(t) {
  const words = t && t.active ? `A temporary PIN is ON — about ${t.minutes_left} more minute${t.minutes_left === 1 ? '' : 's'}.` : 'No temporary PIN is set.';
  for (const id of ['#tempState', '#tempModalState']) { const n = $(id); if (n) { n.textContent = words; n.className = 'state ' + (t && t.active ? 'ok' : 'muted'); } }
}
function openTemp() { loadTemp(); msg($('#tempMsg'), ''); openModal('#tempModal', '#tempPass'); }
$('#tempOpen').onclick = openTemp;
$('#tempClose').onclick = () => closeModal('#tempModal');
async function loadTemp() { try { showTemp((await GET('/api/temp-login')).temp); } catch {} }
$('#tempSet').onclick = async () => {
  try { const r = await POST('/api/temp-login', { password: $('#tempPass').value, minutes: Number($('#tempMins').value) });
    $('#tempPass').value = ''; showTemp(r.temp); msg($('#tempMsg'), 'Set ✓ Give the PIN to the person now — it stops working by itself.', true); refreshOverview(); }
  catch (er) { msg($('#tempMsg'), er.message); }
};
$('#tempCancel').onclick = async () => {
  try { const r = await POST('/api/temp-login/cancel'); showTemp(r.temp); msg($('#tempMsg'), 'Cancelled. The temporary PIN no longer works.', true); refreshOverview(); }
  catch (er) { msg($('#tempMsg'), er.message); }
};
// 1.1.35 (FLS): Settings stays short — a count + the users list collapsed behind
// "See users (n)" (closed by default). Same status also under People (chip + detail).
async function loadWhatsapp() {
  try {
    const r = await GET('/api/whatsapp');
    const n = (s) => r.people.filter(u => u.state === s).length;
    const parts = [];
    if (n('connected')) parts.push(n('connected') + ' connected');
    if (n('waiting')) parts.push(n('waiting') + ' waiting for their first message');
    const other = r.people.length - n('connected') - n('waiting');
    if (other) parts.push(other + ' stopped');
    $('#waSummary').textContent = parts.length ? parts.join(' · ') + '.' : 'Nobody has connected WhatsApp yet.';
    const btn = $('#waSeeUsers');
    btn.classList.toggle('hidden', !r.people.length);
    btn.textContent = ($('#waPeople').classList.contains('hidden') ? 'See users' : 'Hide users') + ' (' + r.people.length + ')';
    $('#waPeople').innerHTML = r.people.map(u =>
      `<div class="accrow"><span class="dot ${u.state === 'connected' ? 'ok' : u.state === 'waiting' ? 'warn' : 'bad'}"></span><div class="grow"><b>${esc(u.label)}</b><div class="muted small">WhatsApp ${esc(u.state)}${u.error ? ' — ' + esc(u.error) : ''}</div></div></div>`).join('');
  } catch {}
}
$('#waSeeUsers').onclick = () => {
  const box = $('#waPeople'), open = box.classList.toggle('hidden') === false;
  $('#waSeeUsers').setAttribute('aria-expanded', String(open));
  const count = box.children.length;
  $('#waSeeUsers').textContent = (open ? 'Hide users' : 'See users') + ' (' + count + ')';
};

// 1.1.48: Juliet admin — summary + closed See users (status/masked only, test + disable per person)
function showJulietAdmin(r) {
  const people = r.people || [];
  const n = (s) => people.filter(u => u.state === s).length;
  const parts = [];
  if (r.enabled === false) parts.push('Juliet connect is OFF (card hidden, polling stopped, keys kept sealed)');
  if (n('connected')) parts.push(n('connected') + ' connected');
  if (n('waiting')) parts.push(n('waiting') + ' waiting');
  if (n('error')) parts.push(n('error') + ' problem');
  if (n('disabled')) parts.push(n('disabled') + ' disabled by admin');
  $('#julietSummary').textContent = parts.length ? parts.join(' · ') + '.' : 'Nobody has connected Juliet yet.';
  const btn = $('#julietSeeUsers');
  btn.classList.toggle('hidden', !people.length);
  btn.textContent = ($('#julietPeople').classList.contains('hidden') ? 'See users' : 'Hide users') + ' (' + people.length + ')';
  $('#julietPeople').innerHTML = people.map(u =>
    `<div class="accrow"><span class="dot ${u.state === 'connected' ? 'ok' : u.state === 'waiting' ? 'warn' : 'bad'}"></span><div class="grow"><b>${esc(u.label)}</b><div class="muted small">Juliet ${esc(u.state)}${u.agent_name ? ' · agent "' + esc(u.agent_name) + '"' : ''}${u.person_name ? ' for ' + esc(u.person_name) : ''}${u.masked_key ? ' · key ' + esc(u.masked_key) : ''}${u.last_message_at ? ' · last message ' + when(u.last_message_at) : ''}${u.last_poll_at ? ' · last checked ' + when(u.last_poll_at) : ''}${u.error ? '<br>' + esc(u.error) : ''}</div></div>` +
    `<button type="button" class="small" data-juliet-test="${u.id}">Test</button>` +
    `<button type="button" class="small" data-juliet-disable="${u.id}" data-disabled="${u.admin_disabled ? '1' : ''}">${u.admin_disabled ? 'Enable' : 'Disable'}</button></div>`).join('');
  for (const b of document.querySelectorAll('[data-juliet-test]')) b.onclick = (e) => busy(e.currentTarget, 'Testing…', async () => {
    try { const rr = await POST('/api/juliet/' + b.dataset.julietTest + '/test'); showJulietAdmin(rr);
      const t = rr.test || {}; const words = t.message || t.error || 'Done.';
      msg($('#julietMsg'), words, !!t.ok); showResult(t.ok ? 'Juliet works ✓' : 'Juliet test failed', words, !!t.ok); }
    catch (er) { msg($('#julietMsg'), er.message); showResult('Juliet test failed', er.message, false); }
  });
  for (const b of document.querySelectorAll('[data-juliet-disable]')) b.onclick = (e) => busy(e.currentTarget, 'Saving…', async () => {
    const disable = !b.dataset.disabled;
    try { const rr = await POST('/api/juliet/' + b.dataset.julietDisable + '/disable', { disabled: disable }); showJulietAdmin(rr);
      const words = disable ? 'Juliet disabled for that person — nothing polls or sends; their key stays sealed.' : 'Juliet enabled again for that person — checking resumes.';
      msg($('#julietMsg'), words, true); showResult(disable ? 'Disabled' : 'Enabled ✓', words, true); }
    catch (er) { msg($('#julietMsg'), er.message); showResult('Could not save', er.message, false); }
  });
}
async function loadJuliet() { try { showJulietAdmin(await GET('/api/juliet')); } catch {} }
$('#julietSeeUsers').onclick = () => {
  const box = $('#julietPeople'), open = box.classList.toggle('hidden') === false;
  $('#julietSeeUsers').setAttribute('aria-expanded', String(open));
  $('#julietSeeUsers').textContent = (open ? 'Hide users' : 'See users') + ' (' + box.children.length + ')';
};

// (the WhatsApp switch is a data-s setting now: it saves with the Save button, like every switch)


// ---------------- 1.1.26: message all users ----------------
function bulkStatusWords(b) {
  const c = b.counts;
  let w = `${when(b.created)} · to ${b.total} user(s) by ${b.channel === 'connected' ? 'their connected channel' : b.channel} — ${c.sent} sent, ${c.queued} waiting, ${c.failed} failed. “${esc(b.text.slice(0, 80))}”`;
  if (b.failures && b.failures.length) w += '<br>Failed: ' + b.failures.map(f => esc(f.label || 'user') + ' (' + esc(f.channel) + ': ' + esc(String(f.error || '').slice(0, 80)) + ')').join('; ');
  return w;
}
async function loadBulkRecent() {
  try { const { recent } = await GET('/api/bulk');
    $('#bulkRecent').innerHTML = recent.length ? '<h3>Recent messages to everyone</h3>' + recent.map(b => `<p class="muted small">${bulkStatusWords(b)}</p>`).join('') : '';
  } catch {}
}
$('#bulkPreview').onclick = async () => {
  const text = $('#bulkText').value.trim();
  if (!text) { msg($('#bulkMsg'), 'Type the message first.'); return; }
  try {
    const p = await POST('/api/bulk/preview', { text, channel: $('#bulkChannel').value });
    $('#bulkPreviewWords').innerHTML = p.count
      ? `This goes to <b>${p.count} approved user(s)</b> — ${p.by_channel.text} by text, ${p.by_channel.whatsapp} by WhatsApp, ${p.by_channel.simplesender || 0} by SimpleSender, ${p.by_channel.juliet || 0} by Juliet:<br>` +
        p.recipients.map(r => esc(r.label) + ' (' + r.channel + ')').join(', ') +
        `<br><br>Message: “${esc(p.text)}”`
      : 'Nobody would receive it with that channel choice.';
    $('#bulkSend').disabled = !p.count;
    $('#bulkPreviewBox').classList.remove('hidden');
    msg($('#bulkMsg'), '');
  } catch (er) { msg($('#bulkMsg'), er.message); }
};
$('#bulkCancel').onclick = () => $('#bulkPreviewBox').classList.add('hidden');
$('#bulkSend').onclick = (e) => busy(e.currentTarget, 'Sending\u2026', async () => {
  // the preview above is the confirmation step — Send is the explicit yes
  try {
    const b = await POST('/api/bulk/send', { text: $('#bulkText').value.trim(), channel: $('#bulkChannel').value, confirm: true });
    $('#bulkPreviewBox').classList.add('hidden'); $('#bulkText').value = '';
    const words = `Queued for ${b.total} user(s) \u2713 Live replies go first; this follows. Delivery shows below and in Activity.`;
    msg($('#bulkMsg'), words, true); showResult('Message queued \u2713', words, true);
    loadBulkRecent(); refreshOverview();
  } catch (er) { msg($('#bulkMsg'), er.message); showResult('Could not send', er.message, false); }
});

// ---------------- 1.1.26: analytics (inline SVG pies/bars — no CDN, works offline) ----------------
const PIE_COLORS = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#9333ea', '#ea580c'];
function pieChart(data) {
  const rows = (data || []).filter(d => d.value > 0);
  if (!rows.length) return '<p class="muted small">Nothing recorded in this period yet.</p>';
  const total = rows.reduce((a, d) => a + d.value, 0);
  let angle = -Math.PI / 2, paths = '';
  rows.forEach((d, i) => {
    const sweep = d.value / total * Math.PI * 2;
    if (rows.length === 1) paths += `<circle cx="60" cy="60" r="54" fill="${PIE_COLORS[0]}"></circle>`;
    else {
      const x1 = 60 + 54 * Math.cos(angle), y1 = 60 + 54 * Math.sin(angle);
      const x2 = 60 + 54 * Math.cos(angle + sweep), y2 = 60 + 54 * Math.sin(angle + sweep);
      paths += `<path d="M60 60 L${x1.toFixed(1)} ${y1.toFixed(1)} A54 54 0 ${sweep > Math.PI ? 1 : 0} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${PIE_COLORS[i % PIE_COLORS.length]}"></path>`;
    }
    angle += sweep;
  });
  const legend = rows.map((d, i) => `<div class="legendrow"><span class="swatch" style="background:${PIE_COLORS[i % PIE_COLORS.length]}"></span><span>${esc(d.label)}</span><b>${d.value} (${Math.round(d.value / total * 100)}%)</b></div>`).join('');
  return `<div class="piebox"><svg viewBox="0 0 120 120" class="pie" role="img" aria-label="pie chart">${paths}</svg><div class="legend">${legend}</div></div>`;
}
function barChart(rows) {
  if (!rows || !rows.length) return '<p class="muted small">Nothing recorded in this period yet.</p>';
  const max = Math.max(1, ...rows.map(r => r.value));
  return rows.map(r => `<div class="barrow"><span class="barlabel">${esc(r.label)}</span><span class="bartrack"><span class="barfill" style="width:${Math.round(r.value / max * 100)}%"></span></span><b>${r.value}</b></div>`).join('');
}
let anRange = '7';
$$('#anTabs button').forEach(b => b.onclick = () => { anRange = b.dataset.r; $$('#anTabs button').forEach(x => x.classList.toggle('on', x === b)); loadAnalytics(); });
async function loadAnalytics() {
  let a; try { a = await GET('/api/analytics?range=' + anRange); } catch { return; }
  const t = a.totals;
  $('#anTotals').innerHTML =
    `<div class="stat"><b>${t.messages}</b><span>messages</span></div><div class="stat"><b>${t.model_calls}</b><span>AI calls</span></div><div class="stat"><b>${t.replies}</b><span>replies</span></div>` +
    `<div class="stat"><b>${t.new_accounts}</b><span>new accounts</span></div><div class="stat"><b>${t.approvals}</b><span>approvals</span></div><div class="stat"><b>${t.orders_placed}</b><span>orders placed</span></div>`;
  // 1.1.27: active users today / 7 / 30 days, new vs returning, and the rest
  const act = a.active || {}, nu = a.new_users || {};
  $('#anActive').innerHTML =
    `<div class="stat"><b>${act.today ?? 0}</b><span>active today</span><span>${nu.today ?? 0} new</span></div>` +
    `<div class="stat"><b>${act.last7 ?? 0}</b><span>active last 7 days</span><span>${nu.last7 ?? 0} new</span></div>` +
    `<div class="stat"><b>${act.last30 ?? 0}</b><span>active last 30 days</span><span>${nu.last30 ?? 0} new</span></div>`;
  $('#anNewReturning').innerHTML = pieChart(a.new_vs_returning);
  $('#anKeys').innerHTML = pieChart(a.ai_by_key);
  $('#anKeySplit').innerHTML = pieChart(a.key_split);
  $('#anChannel').innerHTML = pieChart(a.by_channel);
  const cr = a.credits || {};
  $('#anCredits').innerHTML =
    `<div class="stat"><b>${cr.used ?? 0}</b><span>credits used</span></div>` +
    `<div class="stat"><b>${cr.granted ?? 0}</b><span>credits granted</span></div>` +
    `<div class="stat"><b>${cr.simplesender_in ?? 0} in · ${cr.simplesender_out ?? 0} out</b><span>SimpleSender messages</span></div>`;
  $('#anCreditsUsers').innerHTML = barChart(cr.by_user || []);
  $('#anCreditsDays').innerHTML = barChart(cr.per_day || []);
  $('#anUsers').innerHTML = barChart(a.top_users.map(u => ({ label: u.label, value: u.messages })));
  $('#anUsersAi').innerHTML = barChart((a.top_users_by_ai || []).map(u => ({ label: u.label, value: u.model_calls })));
  $('#anDays').innerHTML = barChart(a.per_day.map(d => ({ label: d.label, value: d.messages })));
  $('#anDaysAi').innerHTML = barChart(a.per_day.map(d => ({ label: d.label, value: d.model_calls })));
  $('#anHours').innerHTML = barChart(a.busiest_hours);
  const pp = a.people || {};
  $('#anPeople').innerHTML = barChart([
    { label: 'Approved', value: pp.approved || 0 }, { label: 'Waiting approval', value: pp.pending || 0 },
    { label: 'Blocked', value: pp.blocked || 0 }, { label: 'WhatsApp connected', value: pp.whatsapp_connected || 0 }, { label: 'Juliet connected', value: pp.juliet_connected || 0 }]);
  $('#anAgreement').innerHTML = pieChart(a.agreement);
  $('#anMedia').innerHTML = pieChart(a.media);
  $('#anErrors').innerHTML = a.errors.length ? barChart(a.errors) : '<p class="muted small">No problems recorded in this period. ✓</p>';
  $('#anNotes').textContent = (a.notes || []).join(' ');
}

// ---------------- 1.1.44: live usage monitor ----------------
let monitorPaused = false;
const fmtBytes = (n) => { if (n === null || n === undefined) return '—'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return (Math.round(n * 10) / 10) + ' ' + u[i]; };
const fmtDur = (s) => { s = Math.max(0, Math.round(s || 0)); if (s < 60) return s + 's'; if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's'; if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.floor(s % 3600 / 60) + 'm'; return Math.floor(s / 86400) + 'd ' + Math.floor(s % 86400 / 3600) + 'h'; };
const monBar = (label, pct, right) => `<div class="barrow"><span class="barlabel">${esc(label)}</span><span class="bartrack"><span class="barfill${pct >= 85 ? ' hot' : ''}" style="width:${Math.max(0, Math.min(100, pct || 0))}%"></span></span><b>${esc(right)}</b></div>`;
const monStat = (v, label) => `<div class="stat"><b>${esc(v)}</b><span>${esc(label)}</span></div>`;
const monRows = (rows, empty) => rows.length ? rows.join('') : `<p class="muted small">${esc(empty)}</p>`;
$('#monPause').onclick = () => {
  monitorPaused = !monitorPaused;
  $('#monPause').textContent = monitorPaused ? '▶ Resume' : '⏸ Pause';
  $('#monLive').textContent = monitorPaused ? '⏸ paused' : '● live';
  $('#monLive').className = 'chip ' + (monitorPaused ? 'pending' : 'ok');
  clearInterval(monitorTimer); monitorTimer = null;
  if (!monitorPaused) { loadMonitor(); monitorTimer = setInterval(loadMonitor, 3000); }
};
$('#monRefresh').onclick = () => { $('#monRefresh').textContent = '↻ Refreshing…'; loadMonitor().finally(() => { $('#monRefresh').textContent = '↻ Refresh now'; }); };
async function loadMonitor() {
  let m; try { m = await GET('/api/monitor'); } catch { return; }
  if (VIEW !== 'monitor') return;
  const s = m.server, a = m.accounts, t = m.tasks, b = m.brain, u = m.usage;
  $('#monAt').textContent = 'Updated ' + new Date(m.at).toLocaleTimeString() + (monitorPaused ? ' (paused)' : ' · every 3 seconds');
  $('#monTop').innerHTML =
    monStat(a.active_now, 'active now (5 min)') + monStat(t.brain.running + ' / ' + t.brain.max_parallel, 'thinking now') +
    monStat(s.cpu.process_pct === null ? '—' : s.cpu.process_pct + '%', 'assistant CPU') +
    monStat(a.active_today, 'active today') + monStat(u.totals.messages, 'messages today') +
    monStat(b.today.model_calls, 'AI calls today');
  const cpu = s.cpu, mem = s.memory;
  $('#monServer').innerHTML =
    monBar('Assistant CPU', cpu.process_pct, cpu.process_pct === null ? '—' : cpu.process_pct + '%') +
    monBar('Whole server CPU', cpu.system_pct, cpu.system_pct === null ? '—' : cpu.system_pct + '%') +
    monBar('Memory', mem.system_used_pct, fmtBytes(mem.system_used_bytes) + ' / ' + fmtBytes(mem.system_total_bytes)) +
    (s.disk ? monBar('Disk used', s.disk.used_pct, fmtBytes(s.disk.free_bytes) + ' free') : '') +
    `<div class="kv">
      <span>Load (1 / 5 / 15 min)</span><b>${cpu.load.join(' · ')}${cpu.cores ? ' · ' + cpu.cores + ' cores' : ''}</b>
      <span>Assistant memory</span><b>${fmtBytes(mem.process_rss_bytes)}</b>
      <span>Assistant up</span><b>${fmtDur(s.uptime_seconds)}</b>
      <span>Server up</span><b>${fmtDur(s.system_uptime_seconds)}</b>
      <span>Version</span><b>${esc(s.version)} · Node ${esc(s.node)}</b>
      <span>Public address</span><b>${esc(s.public_url)}</b>
      <span>Google Messages</span><b>${esc(s.messages ? s.messages.words : '—')}</b>
      <span>Health</span><b>ok ✓ (app + database answering)</b>
    </div>`;
  const jobLine = (j) => `<div class="legendrow"><span class="chip ${j.status === 'running' ? 'ok' : 'pending'}">${esc(j.status === 'waiting' ? 'waiting for AI' : j.status)}</span><span><b>${esc(j.who)}</b> · ${esc(j.channel)}${j.has_media ? ' · with media' : ''}</span><b>${fmtDur(j.elapsed_ms / 1000)}</b></div>`;
  $('#monTasks').innerHTML =
    `<div class="grid3">${monStat(t.brain.running, 'thinking now')}${monStat(t.brain.queued, 'queued')}${monStat(t.brain.waiting_for_ai, 'waiting for a free AI key')}</div>` +
    '<h3>Brain turns</h3>' + monRows(t.brain.jobs.map(jobLine), 'Nothing thinking or queued right now. ✓') +
    '<h3>Browser</h3>' + `<div class="kv"><span>Browser tasks running / limit</span><b>${t.browser.running} / ${t.browser.limit ?? '—'}</b><span>Browser tasks waiting</span><b>${t.browser.waiting}</b><span>People with browser open</span><b>${t.browser.open_users}</b></div>` +
    '<h3>Guest browsers (users\' own)</h3>' + (t.guest_browser ? `<div class="kv"><span>Open now / limit</span><b>${t.guest_browser.open} / ${t.guest_browser.max ?? '—'}${t.guest_browser.enabled ? '' : ' · turned off'}</b></div>` +
      monRows((t.guest_browser.people || []).map(p => `<div class="legendrow"><span><b>${esc(p.who)}</b> · ${esc(p.domain || 'blank tab')} · ${p.tabs} tab${p.tabs === 1 ? '' : 's'}${p.mobile ? ' · 📱 mobile' : ''}${p.assistant_busy ? ' · 🤖 assistant helping' : ''}</span><b>idle ${fmtDur(p.idle_seconds)}</b></div>`), 'No guest browser open right now.') : '') +
    '<h3>Waiting for YES</h3>' + monRows(t.waiting_yes.map(w =>
      `<div class="legendrow"><span class="chip pending">${w.kind === 'google' ? 'Google' : 'order'}</span><span><b>${esc(w.who)}</b> · ${esc(w.summary)}${w.total ? ' · ' + esc(w.total) : ''}</span><b>${ago(w.created)}</b></div>`),
      'No order or Google change is waiting for a YES.') +
    '<h3>Reminders due (next 24 hours)</h3>' + monRows(t.reminders_due.map(r =>
      `<div class="legendrow"><span class="chip ${r.overdue ? 'blocked' : 'pending'}">${r.overdue ? 'due' : 'soon'}</span><span><b>${esc(r.who)}</b> · ${esc(r.text)}${r.repeats ? ' · repeats' : ''}</span><b>${when(r.due)}</b></div>`),
      'No reminders due in the next 24 hours.') +
    '<h3>Sending queue</h3>' + `<div class="kv"><span>Waiting to go out</span><b>${t.outbox.pending}</b><span>Failed (all time)</span><b>${t.outbox.failed_total}</b></div>` +
    monRows(t.outbox.items.map(o =>
      `<div class="legendrow"><span class="chip pending">${esc(o.status)}</span><span><b>${esc(o.who)}</b> · ${esc(o.kind)} · ${esc(o.channel)}${o.has_media ? ' · with media' : ''}${o.tries ? ' · try ' + o.tries : ''}</span><b>${fmtDur(o.elapsed_ms / 1000)}</b></div>`),
      'Nothing waiting to go out. ✓');
  const fmtTok = (n) => Number(n || 0).toLocaleString();
  const keyLine = (k) => `<div class="legendrow"><span class="chip ${k.status}">${esc(statusWord(k.status))}</span><span><b>${esc(k.name)}</b> · ${esc(k.kind_label)} · ${esc(k.model || '')} · ${esc(k.masked || '')}${k.owner ? ' · own key of ' + esc(k.owner) : ''}${k.in_use ? ' · <b>answering now</b>' : ''}${k.resting_until ? ' · resting until ' + esc(k.resting_until_text || when(k.resting_until)) : ''}${k.problem ? ' · ' + esc(k.problem) : ''}<br><span class="muted small">last used ${ago(k.last_used)}${k.last_error ? ' · last error: ' + esc(k.last_error) : ''}</span></span><b>${k.requests_7d} req · ${fmtTok(k.tokens_7d.total)} tok (7d)</b></div>`;
  $('#monBrain').innerHTML =
    `<div class="grid3">${monStat(fmtTok(b.today.tokens_total), 'tokens today')}${monStat(fmtTok(b.today.tokens_in), 'tokens in today')}${monStat(fmtTok(b.today.tokens_out), 'tokens out today')}${monStat(fmtTok(b.last7d.tokens_total), 'tokens 7 days')}${monStat(fmtTok(b.last7d.tokens_in), 'tokens in 7 days')}${monStat(fmtTok(b.last7d.tokens_out), 'tokens out 7 days')}</div>` +
    `<div class="kv"><span>Answering now</span><b>${b.answering_now ? esc(b.answering_now.name) + ' (' + esc(b.answering_now.kind_label) + (b.answering_now.owner ? ', own key of ' + esc(b.answering_now.owner) : '') + ')' : '—'}</b>
      <span>AI calls today / 7 days</span><b>${b.today.model_calls} / ${b.last7d.model_calls}</b>
      <span>Own vs system keys (24h)</span><b>${b.today.own_key_calls_24h} own · ${b.today.system_key_calls_24h} system</b>
      <span>Key switches today</span><b>${b.key_switches_today}</b></div>
      <p class="muted small">${esc(b.tokens_note || '')}</p>` +
    (b.local ? `<h3>Local brain (small, on this server)</h3><div class="kv">
      <span>Status</span><b>${esc(b.local.words)}</b>
      <span>Local answers today / 7 days</span><b>${b.local.answers_today} / ${b.local.answers_7d}</b>
      <span>Average local answer time</span><b>${b.local.avg_ms_today === null ? '—' : (b.local.avg_ms_today / 1000).toFixed(1) + 's today'} · ${b.local.avg_ms_7d === null ? '—' : (b.local.avg_ms_7d / 1000).toFixed(1) + 's (7d)'}</b>
      <span>Escalated to big chain today / 7 days</span><b>${b.local.escalations_today} / ${b.local.escalations_7d}</b>
      <span>Threads / at once / queue</span><b>${b.local.threads} of ${b.local.cores || '?'} cores, low priority · ${b.local.concurrency} at a time · ${b.local.stats.in_flight} answering, ${b.local.stats.waiting} waiting</b>
      <span>Routing</span><b>${esc(b.local.routing)} · ${esc(b.local.model_label)} · timeout ${b.local.timeout_seconds}s</b></div>` : '') +
    '<h3>System keys — requests &amp; tokens (7 days)</h3>' + monRows(b.system_keys.map(keyLine), 'No system AI keys yet.') +
    '<h3>People\'s own keys — requests &amp; tokens (7 days)</h3>' + monRows(b.own_keys.map(keyLine), 'Nobody added their own AI key yet.') +
    '<h3>Top token users today</h3>' + monRows(b.top_token_users_today.map(x =>
      `<div class="legendrow"><span>${esc(x.label)}</span><b>${fmtTok(x.tokens_total)} tok · ${fmtTok(x.tokens_in)} in · ${fmtTok(x.tokens_out)} out</b></div>`),
      'No tokens recorded today yet.') +
    '<h3>Top token users (7 days)</h3>' + monRows(b.top_token_users_7d.map(x =>
      `<div class="legendrow"><span>${esc(x.label)}</span><b>${fmtTok(x.tokens_total)} tok · ${x.model_calls} calls</b></div>`),
      'No tokens recorded this week yet.');
  const ch = a.channels;
  $('#monAccounts').innerHTML =
    `<div class="grid3">${monStat(a.total, 'accounts')}${monStat(a.approved, 'approved')}${monStat(a.waiting, 'waiting')}${monStat(a.blocked, 'blocked')}${monStat(a.active_today, 'active today')}${monStat(a.active_7d, 'active 7 days')}</div>` +
    `<div class="kv">
      <span>WhatsApp connected</span><b>${ch.whatsapp_connected}${ch.whatsapp_waiting ? ' · ' + ch.whatsapp_waiting + ' waiting' : ''}${ch.whatsapp_problem ? ' · ' + ch.whatsapp_problem + ' problem' : ''}</b>
      <span>Juliet connected</span><b>${ch.juliet_connected || 0}${ch.juliet_waiting ? ' · ' + ch.juliet_waiting + ' waiting' : ''}${ch.juliet_problem ? ' · ' + ch.juliet_problem + ' problem' : ''}${ch.juliet_last_error ? ' · last error: ' + esc(ch.juliet_last_error) : ''}</b>
      <span>SimpleSender people</span><b>${ch.simplesender_users}</b>
      <span>Google connected</span><b>${ch.google_connected} · ${ch.google_signin_linked} sign-in linked</b>
      <span>People with own AI keys</span><b>${ch.own_ai_keys_people}</b>
      <span>Paused</span><b>${a.paused}</b>
    </div>` +
    '<h3>Recently active</h3>' + monRows(a.recent.map(r =>
      `<div class="legendrow"><span class="chip ${r.status === 'approved' ? 'ok' : 'pending'}">${esc(r.status)}</span><span><b>${esc(r.label)}</b> · ${esc(r.channel)}</span><b>${ago(r.last_seen)}</b></div>`),
      'Nobody active in the last 15 minutes.');
  const f = u.failures_24h;
  $('#monUsage').innerHTML =
    `<div class="grid3">${monStat(u.totals.messages, 'messages in today')}${monStat(u.totals.replies, 'replies today')}${monStat(u.totals.model_calls, 'AI calls today')}</div>` +
    '<h3>By channel (last 24 hours)</h3>' + barChart(u.channels.map(c => ({ label: c.label + ' in', value: c.in }))) +
    barChart(u.channels.map(c => ({ label: c.label + ' out', value: c.out }))) +
    `<div class="kv">
      <span>Media sent / received (24h)</span><b>${u.media_sent_24h} / ${u.media_received_24h}</b>
      <span>Credits spent (24h)</span><b>${u.credits_spent_24h}</b>
      <span>Failures (24h)</span><b>${f.sends_failed} sends · ${f.brain_switches} key switches · ${f.whatsapp_problems} WhatsApp · ${f.juliet_problems || 0} Juliet · ${f.reactions_missed} reactions</b>
    </div>` +
    '<h3>Top users today</h3>' + monRows(u.top_users_today.map(x =>
      `<div class="legendrow"><span>${esc(x.label)}</span><b>${x.messages} msg · ${x.model_calls} AI</b></div>`),
      'No messages recorded today yet.');
  // 1.1.45: image & video making — jobs now, today counts, provider status
  const g = m.generation || { today: {}, active: [], recent: [], providers: [] };
  $('#monGen').innerHTML =
    `<div class="grid3">${monStat(g.today.images || 0, 'pictures today')}${monStat(g.today.videos || 0, 'videos today')}${monStat(g.today.failed || 0, 'failed today')}</div>` +
    `<div class="grid3">${monStat(g.today.real_clips || 0, 'real scene clips today')}${monStat(g.today.approx_cost_words || '$0.00', 'approx real-scene cost today')}${monStat(esc(({ real_first: 'real first', real_only: 'real only', canvas_only: 'canvas only' })[g.scenes_mode] || 'real first'), 'scenes mode')}</div>` +
    `<div class="kv"><span>Picture generator</span><b>${g.image_enabled ? 'on' : 'off'}</b><span>Video generator (real scenes + canvas)</span><b>${g.video_enabled ? 'on' : 'off'}</b><span>Picture route order</span><b>${esc((g.order || []).join(' → '))}</b><span>Real-scene order</span><b>${esc((g.real_order || []).join(' → '))}</b></div>` +
    '<h3>Making now</h3>' + monRows((g.active || []).map(j =>
      `<div class="legendrow"><span class="chip ok">${esc(j.kind)}</span><span><b>${esc(j.who || '—')}</b> · ${esc(j.stage || '')}${j.provider ? ' · ' + esc(j.provider) : ''}</span><b>${j.seconds}s</b></div>`),
      'Nothing being made right now. ✓') +
    '<h3>Recent</h3>' + monRows((g.recent || []).map(j =>
      `<div class="legendrow"><span class="chip ${j.status === 'done' ? 'ok' : 'blocked'}">${esc(j.kind)} ${esc(j.status)}</span><span><b>${esc(j.who || '—')}</b>${j.provider ? ' · ' + esc(j.provider) : ''}${j.detail ? ' · ' + esc(j.detail) : ''}</span><b>${ago(j.at)}</b></div>`),
      'No pictures or videos made yet.') +
    '<h3>Picture routes</h3>' + monRows((g.providers || []).map(p =>
      `<div class="legendrow"><span class="chip ${p.ready ? 'ok' : 'pending'}">${p.ready ? 'ready' : 'not set'}</span><span><b>${esc(p.label)}</b><br><span class="muted small">${esc(p.note)}</span></span></div>`), '') +
    `<div class="kv"><span>Free-only video</span><b>${g.free_only ? 'ON — $0, paid never offered' : 'OFF — paid may be offered'}</b><span>Free-scene order</span><b>${esc((g.free_order || []).join(' → '))}</b></div>` +
    '<h3>Free real scene providers ($0/clip)</h3>' + monRows((g.free_providers || []).map(p =>
      `<div class="legendrow"><span class="chip ${p.ready ? 'ok' : 'pending'}">${p.ready ? 'ready' : 'not set'}</span><span><b>${esc(p.label)}</b> · $0.00/clip<br><span class="muted small">${esc(p.note)}</span></span></div>`), '') +
    '<h3>Paid real motion scene providers (approx $/clip)</h3>' + monRows((g.real_providers || []).map(p =>
      `<div class="legendrow"><span class="chip ${p.ready ? 'ok' : 'pending'}">${p.ready ? 'ready' : 'not set'}</span><span><b>${esc(p.label)}</b> · ${esc(p.model || '')} · approx ${esc(p.approx_clip)}/clip<br><span class="muted small">${esc(p.note)}</span></span></div>`), '');
  // 1.1.44: security — blocked IPs with Unblock, recent security.* events
  const sec = m.security || { blocked: [], events: [] };
  $('#monSecurity').innerHTML =
    `<div class="grid3">${monStat(sec.blocked.length, 'addresses blocked now')}${monStat(sec.fails_24h ?? 0, 'wrong login/PIN tries (24h)')}${monStat(sec.enabled ? 'on' : 'off', 'hacker protection')}</div>` +
    `<p class="muted small">${sec.fail_limit} wrong login/PIN tries from one address → blocked for ${sec.block_minutes} minutes. Scanner probing (/.env, /wp-admin…), attack payloads and request floods over ${sec.rate_per_min}/min are blocked and logged. Change these in Settings. The temporary PIN sign-in is never blocked.</p>` +
    '<h3>Blocked addresses</h3>' + monRows(sec.blocked.map(b =>
      `<div class="legendrow"><span><b>${esc(b.ip)}</b> · ${esc(b.reason || '')} · until ${new Date(b.until).toLocaleTimeString()}</span><button type="button" class="ghost small" data-unblock="${esc(b.ip)}">Unblock</button></div>`),
      'No addresses blocked. ✓') +
    '<h3>Recent security events</h3>' + monRows(sec.events.slice(0, 15).map(e =>
      `<div class="legendrow"><span>${esc(e.action)} — ${esc(e.detail)}</span><span class="chip">${new Date(e.ts).toLocaleTimeString()}</span></div>`),
      'No security events yet.');
  for (const b of document.querySelectorAll('[data-unblock]')) b.onclick = (ev) => busy(ev.currentTarget, 'Unblocking…', async () => {
    try { await POST('/api/security/unblock', { ip: b.dataset.unblock }); showResult('Unblocked ✓', b.dataset.unblock + ' can sign in again.', true); loadMonitor(); }
    catch (er) { showResult('Could not unblock', er.message, false); }
  });
}

// ---------------- 1.1.26: terms & privacy editor ----------------
async function loadTerms() {
  try {
    const t = await GET('/api/terms');
    $('#termsText').value = t.terms_text; $('#privacyText').value = t.privacy_text;
    $('#termsReagree').checked = !!t.require_reagree;
    $('#termsVersionWords').textContent = `Current version ${t.version}${t.require_reagree ? ' (everyone must agree)' : ' (only new accounts must agree)'}.`;
    const sum = $('#termsSummary'); if (sum) sum.textContent = `Version ${t.version} is live${t.require_reagree ? ' — everyone must agree to it' : ' — only new accounts must agree'}. Review or edit the exact wording.`;
  } catch {}
}
$('#termsOpen').onclick = () => { loadTerms(); msg($('#termsModalMsg'), ''); openModal('#termsAdminModal', '#termsClose'); };
$('#termsClose').onclick = () => closeModal('#termsAdminModal');
$('#termsCancel').onclick = () => closeModal('#termsAdminModal');
$('#termsPublish').onclick = async () => {
  if (!confirm('Publish this as a new Terms/Privacy version?' + ($('#termsReagree').checked ? ' Everyone will have to agree again before using the assistant.' : ' Only new accounts will have to agree.'))) return;
  try {
    const t = await POST('/api/terms', { terms_text: $('#termsText').value, privacy_text: $('#privacyText').value, require_reagree: $('#termsReagree').checked });
    closeModal('#termsAdminModal');
    msg($('#termsMsg'), `Published version ${t.version} ✓`, true); loadTerms(); refreshOverview();
  } catch (er) { msg($('#termsModalMsg'), er.message); msg($('#termsMsg'), er.message); }
};


// 1.1.41 (FLS): Settings is a menu of sections; tapping one opens ONLY that
// section as its own subpage (back button to the menu) — no endless mixed
// scrolling. Cards stay in the page (hidden) so Save still collects every
// setting and nothing is lost. The drop-down in the sticky bar switches
// subpage directly. Assistant = Assistant + Speed; Updates = Updates + source.
const SET_PAGES = {
  accountsCard: ['accountsCard'], brainCard: ['brainCard'], genCard: ['genCard'], whatsappCard: ['whatsappCard'],
  julietCard: ['julietCard'], simplesenderCard: ['simplesenderCard'], emailCard: ['emailCard'], googleCard: ['googleCard'],
  setForm: ['setForm', 'speedCard'], updCard: ['updCard', 'usrcCard'],
  adminPwCard: ['adminPwCard'], termsCard: ['termsCard'], activityCard: ['activityCard'],
};
let SET_PAGE = null, SET_DIRTY = false;
function setSettingsDirty(on) { SET_DIRTY = !!on; const n = $('#setDirty'); if (n) n.classList.toggle('hidden', !SET_DIRTY); }
function showSettingsMenu() {
  SET_PAGE = null;
  $('#setMenu').classList.remove('hidden'); $('#setIntro').classList.remove('hidden');
  $('#setBar').classList.add('hidden'); $('#setSaveCard').classList.add('hidden');
  for (const ids of Object.values(SET_PAGES)) for (const id of ids) document.getElementById(id)?.classList.add('hidden');
  setSettingsDirty(SET_DIRTY);
}
function showSettingsPage(id) {
  if (!SET_PAGES[id]) id = 'accountsCard';
  SET_PAGE = id;
  $('#setMenu').classList.add('hidden'); $('#setIntro').classList.add('hidden');
  $('#setBar').classList.remove('hidden'); $('#setSaveCard').classList.remove('hidden');
  for (const [page, ids] of Object.entries(SET_PAGES))
    for (const cid of ids) document.getElementById(cid)?.classList.toggle('hidden', page !== id);
  const jump = $('#setJump'); if (jump && jump.value !== id) { jump.value = id; jump.dispatchEvent(new Event('change', { bubbles: true })); }
  window.scrollTo(0, 0);
}
function openSettingsSection(id) { go('settings'); showSettingsPage(id); }
$$('#setMenu [data-setpage]').forEach(b => b.onclick = () => showSettingsPage(b.dataset.setpage));
$$('[data-gosetpage]').forEach(b => b.onclick = () => openSettingsSection(b.dataset.gosetpage));
$('#setBack').onclick = () => { showSettingsMenu(); window.scrollTo(0, 0); };
(function () {
  const jump = $('#setJump');
  if (!jump) return;
  jump.onchange = () => { if (VIEW === 'settings' && SET_PAGE !== jump.value) showSettingsPage(jump.value); };
  // unsaved-changes note on the menu (edits are kept in the page until Save)
  $('#v-settings').addEventListener('input', (e) => {
    if (e.target.matches('[data-s], #adminPhones')) setSettingsDirty(true);
  });
  $('#v-settings').addEventListener('change', (e) => {
    if (e.target.matches('[data-s], #adminPhones')) setSettingsDirty(true);
  });
})();

// 1.1.28: admin Home dashboard tiles — each opens its screen (Alert all users opens
// the send-alert compose, which otherwise stays closed).
function openBulk() {
  loadBulkRecent();
  openModal('#bulkCard', '#bulkText');
}
const TILE_ACTIONS = {
  alert: openBulk,
  people: () => go('people'),
  analytics: () => go('analytics'),
  monitor: () => go('monitor'),
  connect: () => go('connect'),
  keys: () => go('keys'),
  whatsapp: () => openSettingsSection('whatsappCard'),
  simplesender: () => openSettingsSection('simplesenderCard'),
  email: () => openSettingsSection('emailCard'),
  google: () => openSettingsSection('googleCard'),
  sites: () => go('sites'),
  temp: () => openTemp(),
  terms: () => openSettingsSection('termsCard'),
  updates: () => openSettingsSection('updCard'),
  activity: () => openSettingsSection('activityCard'),
  settings: () => go('settings'),
};
$$('#dashTiles .tile').forEach(t => t.onclick = () => { const fn = TILE_ACTIONS[t.dataset.tile]; if (fn) fn(); });
$('#bulkClose').onclick = () => closeModal('#bulkCard');
function fillTiles(o) {
  const set = (id, text) => { const n = $(id); if (n) n.textContent = text || ''; };
  set('#tileAlert', o.people.approved + ' approved user' + (o.people.approved === 1 ? '' : 's'));
  set('#tilePeople', o.people.pending ? o.people.pending + ' waiting for approval' : o.people.approved + ' approved');
  set('#tileAnalytics', (o.active_today ?? 0) + ' active today \u00b7 ' + o.today.messages + ' texts today');
  set('#tileMonitor', o.monitor ? o.monitor.running + ' thinking now \u00b7 ' + o.monitor.active_now + ' active now' : '');
  set('#tileConnect', o.messages.words);
  const okKeys = o.keys.filter(k => k.status === 'ok').length;
  set('#tileKeys', o.keys.length ? okKeys + ' of ' + o.keys.length + ' keys ok' : 'No keys yet');
  set('#tileWhatsapp', o.whatsapp && o.whatsapp.enabled === false ? 'Turned off' : ((o.whatsapp && o.whatsapp.connected) || 0) + ' connected');
  set('#tileSimplesender', !o.simplesender || !o.simplesender.enabled ? 'Turned off'
    : o.simplesender.mode === 'private' ? ((o.simplesender.private_ready || 0) + ' private connected')
    : o.simplesender.ready ? (o.simplesender.number || 'Connected') + (o.simplesender.credits_left !== null && o.simplesender.credits_left !== undefined ? ' \u00b7 ' + o.simplesender.credits_left + ' credits there' : '') + (o.simplesender.mode === 'both' ? ' + ' + (o.simplesender.private_ready || 0) + ' private' : '')
    : o.simplesender.mode === 'both' ? 'General key not saved yet \u00b7 ' + (o.simplesender.private_ready || 0) + ' private'
    : 'No API key yet');
  set('#tileEmail', o.email && o.email.enabled ? 'Email sign-in on' : o.email && o.email.configured ? 'Mail set up, sign-in off' : 'Not set up');
  set('#tileGoogle', o.google && o.google.ready ? o.google.connected + ' connected' : 'One-time key not saved yet');
  set('#tileSites', o.sites && o.sites.waiting ? o.sites.waiting + ' waiting for you' : ((o.sites && o.sites.published) || 0) + ' published');
  set('#tileTemp', o.temp && o.temp.active ? 'ON \u2014 about ' + o.temp.minutes_left + ' min left' : 'Not set');
  set('#tileTerms', o.terms ? 'Version ' + o.terms.version : '');
  set('#tileUpdates', o.update && o.update.available ? o.update.latest + ' available' : 'Up to date (' + o.version + ')');
  set('#tileActivity', o.alerts && o.alerts.length ? o.alerts.length + ' alert' + (o.alerts.length === 1 ? '' : 's') : 'No alerts');
  set('#tileSettings', 'Version ' + o.version);
}

// ---------------- 1.1.31: SimpleSender + Email (admin) ----------------
let SS_LAST = null, SS_PRIVATE_OPEN = false;
function ssModeBody() {
  return { enabled: $('#ssEnabled').checked, mode: $('#ssMode').value, show_main_number: $('#ssShowMainNumber').checked,
    unknown_default: $('#ssUnknownDefault').value,
    simplesender_low_threshold: $('#ssLowThreshold').value,
    simplesender_private_default_low_threshold: $('#ssPrivateDefaultLow').value };
}
function showSimplesender(x) {
  if (!x) return;
  SS_LAST = x;
  $('#ssEnabled').checked = !!x.enabled;
  $('#ssShowMainNumber').checked = x.show_main_number !== false;
  $('#ssMode').value = x.mode || 'system';
  $('#ssUnknownDefault').value = x.unknown_default || 'reply_once';
  $('#ssLowThreshold').value = x.low_threshold ?? 100;
  $('#ssPrivateDefaultLow').value = x.private_default_low_threshold ?? 100;
  $('#ssSystemBox').classList.toggle('hidden', !x.system_allowed);
  $('#ssPrivateBox').classList.toggle('hidden', !x.private_allowed);
  $('#ssKey').value = '';
  $('#ssKey').placeholder = x.has_key ? '(saved — paste a new key to change it)' : 'paste the SimpleSender API key';
  const pick = $('#ssNumberPick');
  pick.innerHTML = '<option value="">SimpleSender default</option>' +
    (x.numbers || []).map(n => `<option value="${esc(n.phoneNumber)}">${esc(n.phoneNumber)}${n.name ? ' — ' + esc(n.name) : ''}${n.isDefault ? ' (default there)' : ''}</option>`).join('');
  pick.value = (x.numbers || []).some(n => n.phoneNumber === x.number) ? x.number : '';
  // 1.1.41: the dedicated numbers themselves, in the SimpleSender environment
  $('#ssNumbers').innerHTML = (x.numbers || []).length
    ? (x.numbers || []).map(n => `<div class="ssnumber"><span><b>${esc(n.phoneNumber)}</b>${n.name ? ' — ' + esc(n.name) : ''}${n.isDefault ? ' <span class="muted">(default there)</span>' : ''}${x.number === n.phoneNumber ? ' <span class="state ok">people text this one ✓</span>' : ''}</span><button type="button" class="small" data-ssnumber="${esc(n.phoneNumber)}">Use this number</button></div>`).join('')
    : '<p class="muted small">No numbers yet — save and test the API key and your SimpleSender numbers show here.</p>';
  $$('#ssNumbers [data-ssnumber]').forEach(b => b.onclick = () => {
    $('#ssNumber').value = b.dataset.ssnumber; $('#ssNumberPick').value = b.dataset.ssnumber;
    msg($('#ssMsg'), 'Number chosen — press Save + test the key to use it.', true);
  });
  $('#ssNumber').value = x.number || '';
  $('#ssWebhookUrl').textContent = x.webhook_url;
  $('#ssSecretWords').textContent = x.webhook_secret
    ? 'Webhook secret (paste into SimpleSender if it asks): ' + x.webhook_secret
    : 'No webhook secret generated yet.';
  const cs = x.credits_settings || {};
  $('#ssStart').value = cs.default_start ?? 100;
  $('#ssPerSeg').value = cs.per_segment ?? 1;
  $('#ssMms').value = cs.mms_cost ?? 3;
  const cr = x.credits;
  const modeWords = x.mode === 'private' ? 'private per user only'
    : x.mode === 'both' ? 'both general + private per user' : 'system/general only';
  const privReady = (x.private_users || []).filter(u => u.ready).length;
  $('#ssState').textContent = !x.enabled ? 'Off — people do not see SimpleSender or credits. Mode when on: ' + modeWords + '.'
    : 'On \u2713 ' + modeWords + '.'
      + (x.system_allowed ? (x.system_ready ? ' General number ' + (x.number || '(SimpleSender default)') + '.' : ' General account needs its API key below.') : '')
      + (x.private_allowed ? ' ' + privReady + ' private account(s) connected.' : '');
  $('#ssState').className = 'state ' + (x.enabled && x.ready ? 'ok' : 'muted');
  $('#ssStatus').innerHTML =
    `<span>System SimpleSender balance</span><b>${esc(x.balance_words || (cr && cr.creditsRemaining !== undefined ? cr.creditsRemaining + ' credits left' : '— (test the key)'))}</b>` +
    `<span>Last message in</span><b>${x.last_in ? when(x.last_in) : 'never'}</b>` +
    `<span>Last message out</span><b>${x.last_out ? when(x.last_out) : 'never'}</b>` +
    `<span>Last tested</span><b>${x.last_test ? when(x.last_test) : 'never'}</b>` +
    (x.last_error ? `<span>Last problem</span><b>${esc(x.last_error)}</b>` : '');
  $('#ssLowNotice').innerHTML = x.low_notice && x.low_notice.active
    ? `<p class="msg err">\u26a0 ${esc(x.low_notice.text)}</p>` : '';
  renderSsPrivateUsers();
}
function renderSsPrivateUsers() {
  const x = SS_LAST; if (!x || !$('#ssPrivateSeeUsers')) return;
  const list = x.private_users || [];
  $('#ssPrivateSeeUsers').textContent = (SS_PRIVATE_OPEN ? 'Hide users' : 'See users') + ' (' + list.length + ')';
  $('#ssPrivateSeeUsers').setAttribute('aria-expanded', SS_PRIVATE_OPEN ? 'true' : 'false');
  $('#ssPrivatePeople').classList.toggle('hidden', !SS_PRIVATE_OPEN);
  if (!SS_PRIVATE_OPEN) return;
  $('#ssPrivatePeople').innerHTML = list.length ? list.map(u => `
    <div class="ssperson" data-ssprivate="${u.owner_id}">
      <div class="sspersonhead"><span><b>${esc(u.label)}</b> <span class="muted small">${esc(u.phone || '')}</span></span>
      <b>${u.admin_disabled ? 'disabled by admin' : u.ready ? 'connected \u2713' : esc(u.status || 'not connected')}</b></div>
      <div class="muted small">Private number: <b>${esc(u.number || 'not picked yet')}</b> \u00b7 ${esc(u.balance_words || '')} \u00b7 key ${esc(u.masked_key || 'not saved')} \u00b7 ${u.allowlist_count || 0} allowed number(s) \u00b7 warn at ${esc(String(u.low_threshold ?? 100))}${u.low_notice && u.low_notice.active ? ' \u00b7 \u26a0 low credits' : ''}${u.last_error ? '<br>Last problem: ' + esc(u.last_error) : ''}</div>
      <div class="row wrap">
        <button type="button" data-ssprivtest>Test connection</button>
        <button type="button" data-ssprivdisable>${u.admin_disabled ? 'Enable private' : 'Disable private'}</button>
      </div>
    </div>`).join('') : '<p class="muted small">No private SimpleSender accounts yet. Approved users connect their own key on their page under Connected accounts.</p>';
  $$('#ssPrivatePeople [data-ssprivate]').forEach(row => {
    const id = row.dataset.ssprivate;
    const u = list.find(v => String(v.owner_id) === String(id));
    row.querySelector('[data-ssprivtest]').onclick = (e) => busy(e.currentTarget, 'Testing\u2026', async () => {
      try {
        const r = await POST(`/api/simplesender/private/${id}/test`);
        showSimplesender(r.simplesender);
        const t = r.simplesender.test;
        msg($('#ssPrivateMsg'), t.ok ? t.message : t.error, t.ok);
        showResult(t.ok ? 'Private SimpleSender connected \u2713' : 'Private test failed', t.ok ? t.message : t.error, t.ok);
      } catch (er) { msg($('#ssPrivateMsg'), er.message); showResult('Private test failed', er.message, false); }
    });
    row.querySelector('[data-ssprivdisable]').onclick = (e) => busy(e.currentTarget, 'Saving\u2026', async () => {
      try {
        const r = await POST(`/api/simplesender/private/${id}/disable`, { disabled: !(u && u.admin_disabled) });
        showSimplesender(r.simplesender);
        const words = u && u.admin_disabled ? 'Private SimpleSender enabled again for that user.' : 'Private SimpleSender disabled for that user. Their key stays sealed; nothing sends or polls until you enable it.';
        msg($('#ssPrivateMsg'), words, true); showResult('Saved \u2713', words, true); refreshOverview();
      } catch (er) { msg($('#ssPrivateMsg'), er.message); showResult('Could not save', er.message, false); }
    });
  });
}
async function loadSimplesender() {
  try { showSimplesender((await GET('/api/simplesender')).simplesender); } catch {}
  loadSsUsers();
}
$('#ssNumberPick').onchange = () => { if ($('#ssNumberPick').value) $('#ssNumber').value = $('#ssNumberPick').value; };
$('#ssMode').onchange = () => {
  const m = $('#ssMode').value;
  $('#ssSystemBox').classList.toggle('hidden', m === 'private');
  $('#ssPrivateBox').classList.toggle('hidden', m === 'system');
  msg($('#ssModeMsg'), 'Press Save mode + warning levels to apply — people only see the option(s) you pick.', true);
};
$('#ssPrivateSeeUsers').onclick = () => { SS_PRIVATE_OPEN = !SS_PRIVATE_OPEN; renderSsPrivateUsers(); };
$('#ssModeSave').onclick = (e) => busy(e.currentTarget, 'Saving\u2026', async () => {
  try {
    const r = await POST('/api/simplesender', ssModeBody());
    showSimplesender(r.simplesender); loadSsUsers();
    const words = 'Saved \u2713 SimpleSender is ' + (r.simplesender.enabled ? 'on' : 'off') + ' — ' +
      (r.simplesender.mode === 'private' ? 'private per user only. Users see only their own private SimpleSender card; the general number and system credits are hidden.'
        : r.simplesender.mode === 'both' ? 'both the general number and private per user. Users see both options.'
        : 'system/general only. Users see the general number and their system credits; private cards are hidden.');
    msg($('#ssModeMsg'), words, true); showResult('SimpleSender mode saved \u2713', words, true); refreshOverview();
  } catch (er) { msg($('#ssModeMsg'), er.message); showResult('Could not save', er.message, false); }
});
$('#ssSave').onclick = (e) => busy(e.currentTarget, 'Saving + testing\u2026', async () => {
  const say = (t, ok) => msg($('#ssMsg'), t, ok);
  try {
    const body = { ...ssModeBody(), number: $('#ssNumber').value.trim() };
    if ($('#ssKey').value.trim()) body.api_key = $('#ssKey').value.trim();
    const r = await POST('/api/simplesender', body);
    showSimplesender(r.simplesender);
    if (r.simplesender.test) { const t = r.simplesender.test; say(t.ok ? t.message : t.error, t.ok);
      showResult(t.ok ? 'SimpleSender connected \u2713' : 'SimpleSender test failed', t.ok ? t.message : t.error, t.ok); }
    else say('Saved \u2713', true);
    refreshOverview();
  } catch (er) { say(er.message, false); showResult('Could not save', er.message, false); }
});
$('#ssTest').onclick = (e) => busy(e.currentTarget, 'Testing\u2026', async () => {
  msg($('#ssMsg'), 'Testing\u2026', true);
  try {
    const r = await POST('/api/simplesender/test');
    showSimplesender(r.simplesender);
    const t = r.simplesender.test;
    msg($('#ssMsg'), t.ok ? t.message : t.error, t.ok);
    showResult(t.ok ? 'SimpleSender connected \u2713' : 'SimpleSender test failed', t.ok ? t.message : t.error, t.ok);
  } catch (er) { msg($('#ssMsg'), er.message); showResult('SimpleSender test failed', er.message, false); }
});
$('#ssSecretBtn').onclick = (e) => busy(e.currentTarget, 'Generating\u2026', async () => {
  try { showSimplesender((await POST('/api/simplesender/webhook-secret')).simplesender);
    msg($('#ssMsg'), 'New webhook secret generated — paste it into SimpleSender if it lets you add one.', true); }
  catch (er) { msg($('#ssMsg'), er.message); showResult('Could not generate', er.message, false); }
});
$('#ssCreditsSave').onclick = (e) => busy(e.currentTarget, 'Saving\u2026', async () => {
  try {
    const r = await POST('/api/simplesender', { credits_default_start: $('#ssStart').value,
      credits_per_segment: $('#ssPerSeg').value, credits_mms_cost: $('#ssMms').value,
      simplesender_low_threshold: $('#ssLowThreshold').value });
    showSimplesender(r.simplesender);
    msg($('#ssCreditsMsg'), 'Credit settings saved \u2713 Starting credits apply to people who have not started yet; top up one person under Credits per person below.', true);
  } catch (er) { msg($('#ssCreditsMsg'), er.message); showResult('Could not save', er.message, false); }
});
// 1.1.41: credits per person inside the SimpleSender subpage (See users pattern)
let SS_USERS_OPEN = false;
async function loadSsUsers() {
  try {
    const { users } = await GET('/api/users');
    const list = (users || []).filter(u => u.status === 'approved');
    $('#ssSeeUsers').textContent = (SS_USERS_OPEN ? 'Hide users' : 'See users') + ' (' + list.length + ')';
    $('#ssSeeUsers').setAttribute('aria-expanded', SS_USERS_OPEN ? 'true' : 'false');
    $('#ssPeople').classList.toggle('hidden', !SS_USERS_OPEN);
    if (!SS_USERS_OPEN) return;
    $('#ssPeople').innerHTML = list.length ? list.map(u => `
      <div class="ssperson" data-ssperson="${u.id}">
        <div class="sspersonhead"><span><b>${esc(u.label)}</b> <span class="muted small">${esc(u.phone)}</span></span>
        <b>${u.credits === null || u.credits === undefined ? 'not started yet' : esc(String(u.credits)) + ' credits'}</b></div>
        <div class="row wrap">
          <label class="inline">Add<input inputmode="decimal" placeholder="e.g. 100" data-ssadd></label>
          <button type="button" data-ssaddbtn>Add</button>
          <label class="inline">Set balance to<input inputmode="decimal" data-ssset></label>
          <button type="button" data-sssetbtn>Set</button>
        </div>
      </div>`).join('') : '<p class="muted small">No approved people yet.</p>';
    $$('#ssPeople [data-ssperson]').forEach(row => {
      const id = row.dataset.ssperson;
      const goCredits = (btn, body) => busy(btn, 'Saving\u2026', async () => {
        try {
          const r = await POST(`/api/users/${id}/credits`, body);
          msg($('#ssPeopleMsg'), 'Done \u2713 balance is now ' + r.balance + ' credits.', true);
          loadSsUsers();
        } catch (er) { msg($('#ssPeopleMsg'), er.message, false); showResult('Could not change credits', er.message, false); }
      });
      row.querySelector('[data-ssaddbtn]').onclick = (e) => goCredits(e.currentTarget, { add: row.querySelector('[data-ssadd]').value });
      row.querySelector('[data-sssetbtn]').onclick = (e) => goCredits(e.currentTarget, { set: row.querySelector('[data-ssset]').value });
    });
  } catch (er) { msg($('#ssPeopleMsg'), er.message, false); }
}
$('#ssSeeUsers').onclick = () => { SS_USERS_OPEN = !SS_USERS_OPEN; loadSsUsers(); };
function showMail(x) {
  if (!x) return;
  $('#mailMethod').value = x.method || '';
  $('#smtpBox').classList.toggle('hidden', x.method !== 'smtp');
  $('#formBox').classList.toggle('hidden', x.method !== 'form');
  $('#smtpHost').value = x.smtp.host || ''; $('#smtpPort').value = x.smtp.port || '587';
  $('#smtpSecure').value = x.smtp.secure || 'starttls'; $('#smtpFrom').value = x.smtp.from || '';
  $('#smtpUser').value = x.smtp.user || ''; $('#smtpPass').value = '';
  $('#smtpPass').placeholder = x.smtp.has_password ? '(saved — paste a new one to change)' : 'paste the SMTP / app password';
  $('#mailFormUrl').value = x.form_url || '';
  $('#mailState').textContent = x.configured
    ? 'Set up ✓ Mail goes by ' + (x.method === 'smtp' ? 'SMTP' : 'the form handler') + '.'
      + (x.email_login_enabled ? ' Email sign-in is ON.' : ' Email sign-in is still off (People & accounts).')
    : 'Not set up — email fields do not show to people.';
  $('#mailState').className = 'state ' + (x.configured ? 'ok' : 'muted');
  if (x.last_error) $('#mailState').textContent += ' Last problem: ' + x.last_error;
}
async function loadMail() { try { showMail((await GET('/api/email')).email); } catch {} }
$('#mailMethod').onchange = () => {
  $('#smtpBox').classList.toggle('hidden', $('#mailMethod').value !== 'smtp');
  $('#formBox').classList.toggle('hidden', $('#mailMethod').value !== 'form');
};
$('#mailSave').onclick = (e) => busy(e.currentTarget, 'Saving + testing\u2026', async () => {
  try {
    const body = { method: $('#mailMethod').value, smtp_host: $('#smtpHost').value, smtp_port: $('#smtpPort').value,
      smtp_secure: $('#smtpSecure').value, smtp_from: $('#smtpFrom').value, smtp_user: $('#smtpUser').value,
      form_url: $('#mailFormUrl').value };
    if ($('#smtpPass').value) body.smtp_password = $('#smtpPass').value;
    const r = await POST('/api/email', body);
    showMail(r.email);
    const t = r.email.test;
    msg($('#mailMsg'), t ? (t.ok ? t.message : t.error) : 'Saved \u2713', !t || t.ok);
    if (t) showResult(t.ok ? 'Mail connected \u2713' : 'Mail test failed', t.ok ? t.message : t.error, t.ok);
    refreshOverview();
  } catch (er) { msg($('#mailMsg'), er.message); showResult('Could not save mail settings', er.message, false); }
});
$('#mailTest').onclick = (e) => busy(e.currentTarget, 'Sending test\u2026', async () => {
  try { const r = await POST('/api/email/test', { to: $('#mailTestTo').value }); msg($('#mailMsg'), r.message, true); showResult('Test email sent \u2713', r.message, true); loadMail(); }
  catch (er) { msg($('#mailMsg'), er.message); showResult('Test email failed', er.message, false); }
});
