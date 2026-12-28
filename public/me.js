// 1.0.2: the person's own web chat. The same conversation as their texts: what they type here is answered here AND
// texted to their phone; what they text from the phone shows up here (checked every few seconds).
import { renderMarkdown } from './markdown.js?v=__V__';
'use strict';
const $ = (s) => document.querySelector(s);
let CSRF = '', last = 0, timer = null, items = new Map(), first = true, ME = null, firstTs = 0, oldest = 0, LOGIN = { otp: true, password: true, google: false };
let CHATS = [], currentChat = null;   // 1.1.27: multiple chats; currentChat = the one open in the app
const msg = (n, t, ok = false) => { n.textContent = t || ''; n.className = 'msg ' + (t ? (ok ? 'ok' : 'err') : '') + (n.id === 'sendMsg' ? ' center' : ''); };
async function api(method, path, body) {
  const r = await fetch(path, { method, headers: { 'Content-Type': 'application/json', ...(CSRF ? { 'X-CSRF-Token': CSRF } : {}) }, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : null;
  if (r.status === 401 && !path.includes('/login')) { showLogin(); throw new Error((data && data.error) || 'Please sign in'); }
  if (!r.ok) throw new Error((data && data.error) || ('Error ' + r.status));
  if (data && data.csrf) CSRF = data.csrf;
  return data;
}
function showLogin(text) { $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); clearInterval(timer); timer = null; if (text) msg($('#loginMsg'), text); }
function showApp() {
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden'); fillMe(); maybeTermsPopup(); load(); timer = setInterval(load, 3000); view({ '#accounts': 'accounts', '#brain': 'brain', '#login': 'login', '#stuff': 'stuff', '#vault': 'vault', '#browser': 'browser' }[location.hash] || 'chats'); }
// 1.0.8: who is signed in, access end, Manage system (admin), Connected accounts
const day = (t) => new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
function fillMe() {
  if (!ME) return;
  const nm = ME.name || 'You';
  $('#meName').textContent = nm; $('#mePhone').textContent = ME.phone || ''; $('#meAvatar').textContent = (nm.trim()[0] || '?').toUpperCase();
  $('#manage').classList.toggle('hidden', !ME.is_admin);
  const a = $('#meAccess');
  if (ME.access_ended) { a.textContent = 'Your access has ended. Please contact the admin.'; a.className = 'access ended'; }
  else if (ME.access_until) { a.textContent = 'Your access is until ' + new Date(ME.access_until).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' }) + '.'; a.className = 'access'; }
  else a.className = 'access hidden';
  oldest = ME.oldest || 0;
  if (ME.chats) { CHATS = ME.chats; if (!currentChat || !CHATS.some(c => c.id === currentChat)) currentChat = (CHATS.find(c => c.is_default) || CHATS[0] || {}).id || null; renderChats(); }
  if (ME.login) { LOGIN = ME.login; fillLoginPage(); }
  const mc = $('#meCredits');
  if (ME.credits && !ME.credits.exempt) { mc.textContent = ME.credits.balance + ' credits'; mc.classList.remove('hidden'); }
  else mc.classList.add('hidden');
  $('#vaultNav').classList.toggle('hidden', ME.vault_enabled === false);   // 1.1.49 vault is its own section; admin switch still controls
  $('#browserNav').classList.toggle('hidden', ME.guest_browser_enabled === false);   // 1.1.50 guest browser only when admin allows
  $('#gbAskCard').classList.toggle('hidden', ME.guest_browser_assistant_help === false);
  const yvc = $('#yiddishVoiceCard'); if (yvc) yvc.classList.toggle('hidden', ME.yiddish_voice_enabled === false);   // 1.1.53
  const lbc = $('#localBrainCard'); if (lbc) lbc.classList.toggle('hidden', ME.local_brain_enabled === false);   // 1.1.54
  accounts(ME);
  if (ME.whatsapp) showWhatsapp(ME.whatsapp);
  if (ME.juliet) showJuliet(ME.juliet);   // 1.1.48
  showSimplesenderUser(ME.simplesender);
}
function view(v) {
  for (const b of document.querySelectorAll('#meNav button')) b.classList.toggle('on', b.dataset.v === v);
  for (const x of ['chats', 'stuff', 'brain', 'accounts', 'vault', 'browser', 'login']) $('#v-' + x).classList.toggle('hidden', x !== v);
  document.body.dataset.view = v;
  if (v !== 'browser') stopGuestFrames();
  if (v === 'accounts') { history.replaceState(null, '', '#accounts'); api('GET', '/api/u/connections').then(accounts).catch(() => {}); loadWhatsapp(); loadJuliet(); loadSimplesenderUser(); }
  else if (v === 'vault') { history.replaceState(null, '', '#vault'); loadVault(); }
  else if (v === 'browser') { history.replaceState(null, '', '#browser'); openGuestBrowser(); }
  else if (v === 'stuff') { history.replaceState(null, '', '#stuff'); loadStuff(); }
  else if (v === 'brain') { history.replaceState(null, '', '#brain'); loadAiKeys(); loadMemory(); }
  else if (v === 'login') { history.replaceState(null, '', '#login'); fillLoginPage(); }
  else { history.replaceState(null, '', location.pathname); const c = $('#chat'); c.scrollTop = c.scrollHeight; }
}
for (const b of document.querySelectorAll('#meNav button')) b.onclick = () => view(b.dataset.v);
function accounts(r) {
  const list = (r.connections || []).filter(c => c.provider === 'google');
  $('#accCount').textContent = list.length ? String(list.length) : '';
  $('#gList').innerHTML = list.map(c => `<div class="accrow"><span class="dot ${c.status === 'connected' ? 'ok' : 'bad'}"></span><div class="grow"><b>${escapeText(c.account || 'Google account')}</b><div class="muted small">${c.status === 'connected' ? c.needs_reconnect ? 'Connected with old read-only permissions — please reconnect below and approve the new ones so the assistant can manage everything' : 'Connected' + (c.last_used ? ' · used ' + when(c.last_used) : '') : escapeText(c.error || 'Connect again')}</div></div><button class="ghost small" data-rm="${c.id}" type="button">Disconnect</button></div>`).join('');
  for (const b of document.querySelectorAll('[data-rm]')) b.onclick = async () => { if (!confirm('Disconnect this Google account?')) return; try { await api('POST', `/api/u/connections/${b.dataset.rm}/remove`); accounts(await api('GET', '/api/u/connections')); msg($('#accMsg'), 'Disconnected.', true); } catch (er) { msg($('#accMsg'), er.message); } };
  const ready = r.google_ready === true;   // 1.1.1: only a clear "ready" shows the button (a missing/failed answer used to show Connect, which then dead-ended)
  $('#gConnect').classList.toggle('hidden', !ready);
  $('#gConnect').textContent = list.some(c => c.needs_reconnect) ? 'Reconnect Google (new permissions)' : list.length ? 'Connect another Google account' : 'Connect Google';
  // 1.1.26: only allowed options are shown — no Google card at all when the admin has it
  // off or the one-time key is not saved yet (no "not set up" placeholder)
  $('#accGoogle').classList.toggle('hidden', r.google_enabled === false || !ready);
}
$('#gConnect').onclick = (e) => busy(e.currentTarget, 'Opening Google…', async () => { try { const r = await api('POST', '/api/u/connect/google'); location.href = r.url; } catch (er) { msg($('#accMsg'), er.message); } });
// 1.1.37: long-term memory — see and delete what the assistant remembers about you
async function loadMemory() {
  try {
    const r = await api('GET', '/api/u/memory');
    $('#memoryList').innerHTML = (r.notes || []).map(n => `<div class="accrow"><div class="grow">${escapeText(n.fact)}<div class="muted small">remembered ${new Date(n.ts).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}</div></div><button class="ghost small" data-memrm="${n.id}" type="button">Forget</button></div>`).join('')
      || '<p class="muted small">Nothing yet. Tell the assistant something about yourself — by text, WhatsApp or here — and it will remember.</p>';
    for (const b of document.querySelectorAll('[data-memrm]')) b.onclick = async () => {
      b.disabled = true; b.textContent = 'Forgetting…';
      try { await api('POST', `/api/u/memory/${b.dataset.memrm}/delete`); loadMemory(); }
      catch (er) { b.disabled = false; b.textContent = 'Forget'; msg($('#brainMsg'), er.message); }
    };
  } catch { $('#memoryList').innerHTML = '<p class="muted small">Memory could not be loaded just now.</p>'; }
}
// 1.1.4: your own AI keys (the brain) — the admin's switch decides if this card shows at all
let aiPresets = [];
async function loadAiKeys() {
  let r; try { r = await api('GET', '/api/u/aikeys'); } catch { return; }
  $('#brainWords').textContent = (r.brain && r.brain.words) || '';
  // 1.1.26: own keys not allowed → no add-a-key card at all, just which brain answers
  $('#aiCard').classList.toggle('hidden', !r.allowed);
  $('#brainWordsTop').textContent = (r.brain && r.brain.words) || '';
  $('#brainWordsTop').classList.toggle('hidden', !!r.allowed);
  $('#aiForm').classList.toggle('hidden', !r.allowed);
  if (!r.allowed) { $('#aiList').innerHTML = ''; return; }
  aiPresets = r.presets || [];
  const sel = $('#aiPreset');
  if (!sel.options.length) { sel.innerHTML = aiPresets.map(p => `<option value="${p.id}">${escapeText(p.label)}</option>`).join(''); sel.onchange = aiPresetUi; }
  aiPresetUi();
  $('#aiList').innerHTML = (r.keys || []).map(k => `<div class="accrow"><span class="dot ${k.status === 'ok' ? 'ok' : 'bad'}"></span><div class="grow"><b>${escapeText(k.name)}</b><div class="muted small">${escapeText(k.kind_label)}${k.effective_model ? ' · ' + escapeText(k.effective_model) : ''} · ${escapeText(k.masked || 'saved')}</div></div><button class="ghost small" data-aikrm="${k.id}" type="button">Remove</button></div>`).join('') || '<p class="muted small">No keys of your own yet.</p>';
  for (const b of document.querySelectorAll('[data-aikrm]')) b.onclick = async () => { if (!confirm('Remove this key?')) return; try { await api('POST', `/api/u/aikeys/${b.dataset.aikrm}/remove`); loadAiKeys(); } catch (er) { msg($('#brainMsg'), er.message); } };
}
function aiPresetUi() {
  const p = aiPresets.find(x => x.id === $('#aiPreset').value) || {};
  $('#aiHelp').textContent = p.help || '';
  $('#aiAcctWrap').classList.toggle('hidden', p.id !== 'cloudflare');
  $('#aiBaseWrap').classList.toggle('hidden', p.id !== 'custom');
  $('#aiModelWrap').classList.toggle('hidden', !(p.id === 'custom' || p.id === 'cloudflare'));
  $('#aiKey').placeholder = p.id === 'cloudflare' ? 'paste the API token' : 'paste your API key';
}
$('#aiAdd').onclick = (e) => busy(e.currentTarget, 'Adding…', async () => {
  try {
    await api('POST', '/api/u/aikeys', { preset: $('#aiPreset').value, key: $('#aiKey').value, name: $('#aiName').value, account_id: $('#aiAcct').value, base_url: $('#aiBase').value, model: $('#aiModel').value });
    $('#aiKey').value = ''; $('#aiName').value = ''; msg($('#brainMsg'), 'Your key is saved.', true); loadAiKeys();
  } catch (er) { msg($('#brainMsg'), er.message); }
});
// 1.1.4: the secure vault — logins & tokens for any account; values are never shown again
async function loadVault() {
  if (ME && ME.vault_enabled === false) return;
  let r; try { r = await api('GET', '/api/u/vault'); } catch { return; }
  const cardBox = $('#cardBox'); if (cardBox) cardBox.classList.toggle('hidden', r.card_enabled === false);
  $('#vList').innerHTML = (r.entries || []).map(e => `<div class="accrow"><span class="dot ${e.has_secret ? 'ok' : 'bad'}"></span><div class="grow"><b>${escapeText(e.label)}</b><div class="muted small">${e.kind === 'card' ? `💳 ${escapeText(e.card_brand || 'Card')} ending ${escapeText(e.card_last4 || '')} · expires ${escapeText(e.card_exp || '')}` : e.kind === 'login' ? 'Login' : e.kind === 'token' ? 'API token' : 'Secret'}${e.site ? ' · ' + escapeText(e.site) : ''}${e.username ? ' · ' + escapeText(e.username) : ''} · ${e.has_secret ? 'connected, sealed' : 'not connected — edit and paste the secret'}</div>
    <div class="hidden" id="vEdit-${e.id}">
      <label>Label<input id="vEditLabel-${e.id}" value="${escapeText(e.label)}" autocomplete="off"></label>
      ${e.kind === 'card' ? '<p class="muted small">To change the card itself, disconnect (Remove) and add the new card below.</p>' : `<label>Site (optional)<input id="vEditSite-${e.id}" value="${escapeText(e.site || '')}" autocomplete="off"></label>
      <label>Username / email (optional)<input id="vEditUser-${e.id}" value="${escapeText(e.username || '')}" autocomplete="off"></label>
      <label>New password / token / secret (leave empty to keep the sealed one)<input id="vEditSecret-${e.id}" type="password" placeholder="only if it changed" autocomplete="off"></label>`}
      <div class="row wrap"><button class="primary small" data-veditsave="${e.id}" type="button">Save changes</button><button class="ghost small" data-veditcancel="${e.id}" type="button">Cancel</button></div>
    </div></div>
    <button class="ghost small" data-vtest="${e.id}" type="button">Test</button><button class="ghost small" data-vedit="${e.id}" type="button">Edit</button><button class="ghost small" data-vrm="${e.id}" type="button">Disconnect</button></div>`).join('') || '<p class="muted small">Nothing in your vault yet. Connect a login, token or card below.</p>';
  for (const b of document.querySelectorAll('[data-vrm]')) b.onclick = async () => { if (!confirm('Disconnect this from your vault? The sealed secret is removed from this server.')) return; try { await api('POST', `/api/u/vault/${b.dataset.vrm}/remove`); msg($('#vaultMsg'), 'Disconnected ✓ Removed from your vault.', true); showResult('Disconnected ✓', 'That entry was removed from your Secure Vault.', true); loadVault(); } catch (er) { msg($('#vaultMsg'), er.message); } };
  for (const b of document.querySelectorAll('[data-vtest]')) b.onclick = (e) => busy(e.currentTarget, 'Testing…', async () => { try { const r = await api('POST', `/api/u/vault/${b.dataset.vtest}/test`); msg($('#vaultMsg'), r.test.message, r.test.ok); showResult(r.test.ok ? 'Vault test ✓' : 'Vault test', r.test.message, r.test.ok); } catch (er) { msg($('#vaultMsg'), er.message); showResult('Vault test failed', er.message, false); } });
  for (const b of document.querySelectorAll('[data-vedit]')) b.onclick = () => $('#vEdit-' + b.dataset.vedit).classList.toggle('hidden');
  for (const b of document.querySelectorAll('[data-veditcancel]')) b.onclick = () => $('#vEdit-' + b.dataset.veditcancel).classList.add('hidden');
  for (const b of document.querySelectorAll('[data-veditsave]')) b.onclick = (e) => busy(e.currentTarget, 'Saving…', async () => {
    const id = b.dataset.veditsave;
    const body = { label: $('#vEditLabel-' + id).value };
    if ($('#vEditSite-' + id)) { body.site = $('#vEditSite-' + id).value; body.username = $('#vEditUser-' + id).value; if ($('#vEditSecret-' + id).value) body.secret = $('#vEditSecret-' + id).value; }
    try { await api('POST', `/api/u/vault/${id}/update`, body); msg($('#vaultMsg'), 'Saved ✓ Your vault entry is updated, sealed.', true); showResult('Saved ✓', 'Your Secure Vault entry is updated.', true); loadVault(); }
    catch (er) { msg($('#vaultMsg'), er.message); showResult('Could not save', er.message, false); }
  });
}
$('#vKind').onchange = () => { const login = $('#vKind').value === 'login'; $('#vUserWrap').classList.toggle('hidden', !login); $('#vSiteWrap').classList.toggle('hidden', false); };
// 1.1.44: payment card — validated on the server (Luhn/expiry/CVC), sealed, last-4 only ever shown
const cAddBtn = $('#cAdd');
if (cAddBtn) cAddBtn.onclick = (e) => busy(e.currentTarget, 'Saving card…', async () => {
  try {
    const r = await api('POST', '/api/u/vault', { kind: 'card', name: $('#cCardName').value, number: $('#cNumber').value, expiry: $('#cExpiry').value, cvc: $('#cCvc').value, label: $('#cLabel').value });
    $('#cNumber').value = ''; $('#cCvc').value = ''; $('#cExpiry').value = ''; $('#cCardName').value = ''; $('#cLabel').value = '';
    const en = r.entry || {};
    showResult('Card saved ✓', `${en.card_brand || 'Card'} ending ${en.card_last4 || ''} is sealed in your vault. The assistant fills it at checkout only after you reply YES to an order.`, true);
    loadVault();
  } catch (er) { msg($('#vaultMsg'), er.message); showResult('Card not saved', er.message, false); }
});
$('#vAdd').onclick = (e) => busy(e.currentTarget, 'Saving…', async () => {
  try {
    await api('POST', '/api/u/vault', { kind: $('#vKind').value, label: $('#vLabel').value, site: $('#vSite').value, username: $('#vUser').value, secret: $('#vSecret').value });
    $('#vSecret').value = ''; $('#vLabel').value = ''; msg($('#vaultMsg'), 'Saved in your vault, sealed. The assistant can use it, but will never show it.', true); showResult('Saved in your vault ✓', 'Sealed on the server. The assistant can use it, but will never show it.', true); loadVault();
  } catch (er) { msg($('#vaultMsg'), er.message); showResult('Could not save', er.message, false); }
});
// 1.1.50: your own guest browser — live picture + tap/type forwarding. Frames
// poll only while this tab is visible; coordinates scale to the real viewport.
let gbTimer = null, gbView = { width: 1100, height: 800 }, gbBusy = false, gbIsStart = true;
// 1.1.51: tell the server the size of THIS screen so the guest page renders
// mobile-sized on a phone (readable) instead of a tiny shrunk desktop page.
function gbDevice() {
  const wrap = document.querySelector('.gbscreenwrap');
  const r = wrap ? wrap.getBoundingClientRect() : { width: innerWidth, height: innerHeight * 0.6 };
  const mobile = innerWidth <= 700 || matchMedia('(pointer: coarse)').matches && innerWidth <= 900;
  return { width: Math.round(mobile ? innerWidth : Math.max(800, r.width)), height: Math.round(Math.max(420, r.height)), mobile };
}
const GB_SHORTCUTS = [['🔍','Search','search'],['📰','News','news today'],['🌦','Weather','weather today'],['🗺','Maps','https://maps.google.com'],['▶️','YouTube','https://m.youtube.com'],['📚','Wikipedia','https://en.wikipedia.org']];
function renderGbStart(b) {
  $('#gbStart').classList.toggle('hidden', !gbIsStart);
  $('#gbTiles').innerHTML = GB_SHORTCUTS.map((t,i) => `<button type="button" class="gbtile" data-gbtile="${i}"><span>${t[0]}</span>${t[1]}</button>`).join('');
  for (const el of document.querySelectorAll('[data-gbtile]')) el.onclick = () => { const t = GB_SHORTCUTS[Number(el.dataset.gbtile)]; if (t[2] === 'search') { $('#gbAddr').focus(); } else guestAct({ type: 'open', url: t[2] }); };
  const rec = (b && b.recents) || [];
  $('#gbRecents').innerHTML = rec.length ? `<div class="gbrecents"><h3>Recent sites <button type="button" id="gbClearRecents">Clear</button></h3>` +
    rec.map((r,i) => `<button type="button" class="gbrecent" data-gbrecent="${i}">${escapeText(r.title || r.url)}<small>${escapeText(r.url)}</small></button>`).join('') + '</div>' : '';
  for (const el of document.querySelectorAll('[data-gbrecent]')) el.onclick = () => guestAct({ type: 'open', url: rec[Number(el.dataset.gbrecent)].url });
  const cr = $('#gbClearRecents'); if (cr) cr.onclick = () => guestAct({ type: 'clear_recents' });
}
function stopGuestFrames() { if (gbTimer) { clearInterval(gbTimer); gbTimer = null; } }
function showGuest(b) {
  if (!b) return;
  if (b.viewport) gbView = b.viewport;
  gbIsStart = !!b.is_start;
  if (document.activeElement !== $('#gbAddr')) $('#gbAddr').value = b.url || '';
  renderGbStart(b);
  $('#gbTitle').textContent = b.title ? b.title + (b.assistant_busy ? ' · 🤖 assistant is working…' : '') : (b.assistant_busy ? '🤖 assistant is working…' : '');
  $('#gbTabs').innerHTML = (b.tabs || []).map(t => `<span class="gbtab ${t.active ? 'on' : ''}"><button type="button" data-gbtab="${t.id}">${escapeText(t.title || t.url || 'New tab')}</button><button type="button" data-gbclose="${t.id}" aria-label="Close tab">✕</button></span>`).join('');
  for (const el of document.querySelectorAll('[data-gbtab]')) el.onclick = () => guestAct({ type: 'tab', id: Number(el.dataset.gbtab) });
  for (const el of document.querySelectorAll('[data-gbclose]')) el.onclick = () => guestAct({ type: 'close_tab', id: Number(el.dataset.gbclose) });
  $('#gbDownloads').innerHTML = (b.downloads || []).length
    ? 'Downloads (also in My stuff): ' + b.downloads.map(d => `<a href="${d.url}" target="_blank" rel="noopener">${escapeText(d.name)}</a>`).join(' · ') : '';
  if (b.last_error) msg($('#gbMsg'), b.last_error);
  if (b.file_waiting) msg($('#gbMsg'), 'The page is asking for a file — press Upload file and choose it.', true);
}
async function guestFrame() {
  if (document.hidden || document.body.dataset.view !== 'browser') return;
  try {
    const r = await fetch('/api/u/browser/frame?t=' + Date.now(), { credentials: 'same-origin' });
    if (!r.ok) return;
    const blob = await r.blob();
    const img = $('#gbScreen'); const old = img.dataset.blob;
    img.src = URL.createObjectURL(blob); img.dataset.blob = img.src;
    if (old) URL.revokeObjectURL(old);
  } catch {}
}
async function openGuestBrowser() {
  try {
    const d = gbDevice(); const r = await api('GET', `/api/u/browser?open=1&w=${d.width}&h=${d.height}&mobile=${d.mobile ? 1 : 0}`);
    showGuest(r.browser); msg($('#gbMsg'), r.browser.is_start ? 'Type your address above, or tap a shortcut.' : '', true);
    stopGuestFrames(); guestFrame(); gbTimer = setInterval(guestFrame, 700);
  } catch (er) { msg($('#gbMsg'), er.message); showResult('Browser', er.message, false); }
}
async function guestAct(a) {
  if (gbBusy && a.type === 'click') return;
  gbBusy = true;
  try { const r = await api('POST', '/api/u/browser/act', a); showGuest(r.browser); if (r.browser && r.browser.closed) msg($('#gbMsg'), 'Browser closed. Open the Browser tab again any time — your sign-ins are kept.', true); }
  catch (er) { msg($('#gbMsg'), er.message); showResult('Browser', er.message, false); }
  finally { gbBusy = false; guestFrame(); }
}
$('#gbAddrForm').onsubmit = (e) => { e.preventDefault(); const btn = $('#gbGo'); busy(btn, 'Opening…', async () => { await guestAct({ type: 'open', url: $('#gbAddr').value }); }); };
$('#gbBack').onclick = () => guestAct({ type: 'back' });
$('#gbForward').onclick = () => guestAct({ type: 'forward' });
$('#gbReload').onclick = () => guestAct({ type: 'reload' });
$('#gbHome').onclick = () => guestAct({ type: 'start' });
$('#gbFit').onclick = () => guestAct({ type: 'resize', device: gbDevice() });
$('#gbNewTab').onclick = () => guestAct({ type: 'new_tab' });
$('#gbScrollUp').onclick = () => guestAct({ type: 'scroll', direction: 'up' });
$('#gbScrollDown').onclick = () => guestAct({ type: 'scroll', direction: 'down' });
$('#gbZoomIn').onclick = () => guestAct({ type: 'zoom', width: Math.round(gbView.width * 0.8) });
$('#gbZoomOut').onclick = () => guestAct({ type: 'zoom', width: Math.round(gbView.width * 1.25) });
$('#gbClear').onclick = () => { if (confirm('Clear cookies and sign out of every site in your guest browser?')) guestAct({ type: 'clear_cookies' }).then(() => showResult('Cookies cleared ✓', 'You are signed out of sites in your guest browser.', true)); };
$('#gbClose').onclick = () => guestAct({ type: 'close' });
let gbSuppressClick = 0;
$('#gbScreen').onclick = (e) => {
  if (Date.now() - gbSuppressClick < 500) return;
  const img = e.currentTarget, r = img.getBoundingClientRect();
  // image is object-fit:contain — map through the letterboxed picture itself
  const scale = Math.min(r.width / gbView.width, r.height / gbView.height);
  const dw = gbView.width * scale, dh = gbView.height * scale;
  const x = (e.clientX - r.left - (r.width - dw) / 2) / scale, y = (e.clientY - r.top - (r.height - dh) / 2) / scale;
  if (x < 0 || y < 0 || x > gbView.width || y > gbView.height) return;
  guestAct({ type: 'click', x: Math.round(x), y: Math.round(y) });
};
let gbTouchY = null, gbPinch = null;
$('#gbScreen').addEventListener('touchstart', (e) => {
  if (e.touches.length === 2) { gbPinch = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY); gbTouchY = null; }
  else gbTouchY = e.touches[0].clientY;
}, { passive: true });
$('#gbScreen').addEventListener('touchend', (e) => {
  if (gbPinch && e.touches.length < 2) {
    const end = e.changedTouches[0]; gbPinch = null; return;
  }
  if (gbTouchY === null) return;
  const dy = gbTouchY - e.changedTouches[0].clientY; gbTouchY = null;
  if (Math.abs(dy) > 50) { gbSuppressClick = Date.now(); guestAct({ type: 'scroll', dy: Math.round(dy * (gbView.height / Math.max(200, $('#gbScreen').getBoundingClientRect().height))) }); }
}, { passive: true });
$('#gbScreen').addEventListener('touchmove', (e) => {
  if (gbPinch && e.touches.length === 2) {
    const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    if (Math.abs(d - gbPinch) > 70) { guestAct({ type: 'zoom', width: Math.round(gbView.width * (d > gbPinch ? 0.75 : 1.33)) }); gbPinch = d; }
  }
}, { passive: true });
// rotate / resize: re-fit the guest page to the new screen size (debounced)
let gbResizeT = null;
addEventListener('resize', () => {
  if (document.body.dataset.view !== 'browser') return;
  clearTimeout(gbResizeT); gbResizeT = setTimeout(() => guestAct({ type: 'resize', device: gbDevice() }), 600);
});
$('#gbTypeToggle').onclick = () => { const f = $('#gbTypeForm'); f.classList.toggle('open'); if (f.classList.contains('open')) $('#gbTypeText').focus(); };
$('#gbTypeForm').onsubmit = (e) => { e.preventDefault(); const t = $('#gbTypeText').value; $('#gbTypeText').value = ''; guestAct({ type: 'type', text: t }); };
$('#gbEnter').onclick = () => guestAct({ type: 'key', key: 'Enter' });
$('#gbBackspace').onclick = () => guestAct({ type: 'key', key: 'Backspace' });
$('#gbUpload').onchange = async (e) => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) { msg($('#gbMsg'), 'That file is too big (8 MB max).'); return; }
  const data = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = rej; fr.readAsDataURL(file); });
  try { const r = await api('POST', '/api/u/browser/upload', { name: file.name, mime: file.type, data }); showGuest(r.browser); msg($('#gbMsg'), 'File uploaded to the page ✓', true); showResult('Uploaded ✓', file.name + ' was given to the page.', true); }
  catch (er) { msg($('#gbMsg'), er.message); showResult('Upload failed', er.message, false); }
  guestFrame();
};
$('#gbAskForm').onsubmit = (e) => {
  e.preventDefault();
  const btn = $('#gbAskBtn');
  busy(btn, 'Asking…', async () => {
    try {
      const r = await api('POST', '/api/u/browser/ask', { text: $('#gbAskText').value, chat_id: currentChat });
      $('#gbAskText').value = '';
      msg($('#gbMsg'), r.note || 'Asked — answer in Chat.', true);
      showResult('Asked ✓', 'Watch the page above while the assistant works. The answer comes in Chat.', true);
    } catch (er) { msg($('#gbMsg'), er.message); showResult('Could not ask', er.message, false); }
  });
};
$('#gbStop').onclick = () => guestAct({ type: 'stop_assistant' }).then(() => showResult('Stopped', 'The assistant will not act in your browser again this turn.', true));
// 1.1.28: the Admin option is shown, but clicking it goes to /admin — you sign in there
// with the admin code (or username + password). A people's sign-in never opens admin.
$('#manage').onclick = () => { location.href = '/admin'; };
$('#earlier').onclick = async () => {
  const box = $('#chat'), h = box.scrollHeight;
  let r; try { r = await api('GET', '/api/u/chat?before=' + firstTs + (currentChat ? '&chat=' + currentChat : '')); } catch { return; }
  const anchor = $('#earlier').nextSibling;
  for (const it of r.items) { if (items.has(it.id)) continue; box.insertBefore(bubble(it), anchor); items.set(it.id, it.id + ':' + (it.status || '')); firstTs = Math.min(firstTs || it.ts, it.ts); }
  if (!r.items.length) firstTs = oldest;
  daySeps(); box.scrollTop = box.scrollHeight - h; showEarlier();
};
function showEarlier() { $('#earlier').classList.toggle('hidden', !(oldest && firstTs && oldest < firstTs)); }
function daySeps() {
  const box = $('#chat'); box.querySelectorAll('.daysep').forEach(n => n.remove());
  let prev = '';
  for (const n of box.querySelectorAll('.row[data-ts]')) { const d = day(Number(n.dataset.ts)); if (d !== prev) { const s = document.createElement('div'); s.className = 'daysep'; s.textContent = d; n.before(s); prev = d; } }
}
const when = (t) => new Date(t).toLocaleString([], { hour: 'numeric', minute: '2-digit' });
function bubble(it) {
  const d = document.createElement('div');
  d.className = 'row ' + (it.who === 'me' ? 'mine' : 'theirs');
  d.dataset.id = it.id; d.dataset.ts = it.ts;
  let inner = '';
  // 1.1.41: media plays/views in the chat itself — audio/voice notes inline,
  // pictures viewable, video inline, other files as an open/download chip.
  const media = (it.media && it.media.length) ? it.media
    : (it.img ? [{ kind: 'image', name: 'Picture', url: it.img }] : []);
  for (const m of media) {
    if (!m.url) { inner += `<div class="b mediaexpired">${escapeText(m.name || 'File')} — file expired (kept 7 days)</div>`; continue; }
    if (m.kind === 'image') inner += `<a href="${m.url}" target="_blank" rel="noopener"><img class="pic" src="${m.url}" alt="${escapeText(m.name || 'Picture')}"></a>`;
    else if (m.kind === 'audio') inner += `<div class="b mediabubble"><audio class="chataudio" controls preload="metadata" src="${m.url}"></audio><div class="muted small">${escapeText(m.name || 'Voice note')}</div></div>`;
    else if (m.kind === 'video') inner += `<div class="b mediabubble"><video class="chatvideo" controls preload="metadata" src="${m.url}"></video><div class="muted small">${escapeText(m.name || 'Video')}</div></div>`;
    else inner += `<div class="b"><a href="${m.url}" target="_blank" rel="noopener">📎 ${escapeText(m.name || 'File')}</a></div>`;
  }
  if (it.text) inner += `<div class="b">${it.who === 'me' ? escapeText(it.text) : renderMarkdown(it.text)}</div>`;
  inner += `<div class="t">${when(it.ts)}${it.who === 'bot' && it.status === 'sending' ? ' · sending' : ''}</div>`;
  d.innerHTML = inner;
  return d;
}
const escapeText = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])).replace(/\n/g, '<br>');
async function load() {
  if (document.hidden && last) return;
  let r; try { r = await api('GET', '/api/u/chat?after=' + Math.max(0, last - 120000) + (currentChat ? '&chat=' + currentChat : '')); } catch { return; }
  if (r.chats) { CHATS = r.chats; if (!currentChat) currentChat = r.chat_id; renderChats(); }
  const box = $('#chat'); const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  let added = false;
  for (const it of r.items) {
    const key = it.id + ':' + (it.status || '');
    if (items.get(it.id) === key) continue;
    const old = box.querySelector(`[data-id="${it.id}"]`);
    const node = bubble(it);
    const stick = atEnd || !last;
    node.querySelectorAll('img').forEach(i => i.addEventListener('load', () => { if (stick) box.scrollTop = box.scrollHeight; }));
    if (old) old.replaceWith(node); else { box.appendChild(node); added = true; }
    items.set(it.id, key); last = Math.max(last, it.ts); firstTs = firstTs ? Math.min(firstTs, it.ts) : it.ts;
  }
  for (const n of box.querySelectorAll('.pending')) if (r.items.some(i => i.who === 'me' && i.text === n.dataset.text)) n.remove();
  if (r.oldest) oldest = r.oldest;
  if (added || first) { daySeps(); showEarlier(); }
  // 1.1.27 BUG FIX: the empty-chat greeting was re-inserted on every poll (the check
  // only looked for message rows, never for the greeting itself), so an empty chat
  // filled with "Say hi!" every few seconds. Show it once; remove it when a real
  // message exists.
  const emptyEl = box.querySelector('.empty');
  if (!box.querySelector('.row')) {
    if (!emptyEl) {
      const cur = CHATS.find(c => c.id === currentChat);
      const words = cur && !cur.is_default
        ? 'Say hi! This chat lives in the app. Make it the default if your texts and WhatsApp should come here.'
        : 'Say hi! Your messages here, your texts and WhatsApp are the same chat.';
      box.insertAdjacentHTML('beforeend', `<p class="muted center small empty">${words}</p>`);
    }
  } else if (emptyEl) emptyEl.remove();
  if ((added && atEnd) || first) box.scrollTop = box.scrollHeight;
  first = false;
}
// 1.1.41: attach files + record voice notes from the composer. Files stage as
// chips (remove before sending); a recording stages as a playable voice note.
// Everything rides the same incoming-media pipeline as WhatsApp/text media.
let stagedFiles = [];   // { file, url }
function renderStaged() {
  const bar = $('#attachBar');
  bar.classList.toggle('hidden', !stagedFiles.length);
  bar.innerHTML = stagedFiles.map((s, i) => {
    const kind = s.file.type.startsWith('image/') ? '🖼' : s.file.type.startsWith('audio/') ? '🎤' : s.file.type.startsWith('video/') ? '🎬' : '📎';
    const preview = s.file.type.startsWith('audio/') ? `<audio controls preload="metadata" src="${s.url}"></audio>`
      : s.file.type.startsWith('image/') ? `<img src="${s.url}" alt="">` : '';
    return `<span class="attachchip">${kind} <b>${escapeText(s.file.name)}</b> ${preview}<button type="button" data-unstage="${i}" aria-label="Remove ${escapeText(s.file.name)}">✕</button></span>`;
  }).join('');
  for (const b of bar.querySelectorAll('[data-unstage]')) b.onclick = () => {
    const [gone] = stagedFiles.splice(Number(b.dataset.unstage), 1);
    if (gone) URL.revokeObjectURL(gone.url);
    renderStaged();
  };
}
function stageFiles(files) {
  for (const file of files) {
    if (stagedFiles.length >= 4) { msg($('#sendMsg'), 'Up to 4 files at a time.'); break; }
    if (file.size > 15 * 1024 * 1024) { msg($('#sendMsg'), '"' + file.name + '" is too big (15 MB max per file).'); continue; }
    stagedFiles.push({ file, url: URL.createObjectURL(file) });
  }
  renderStaged();
}
$('#attachBtn').onclick = () => $('#attachInput').click();
$('#attachInput').onchange = (e) => { stageFiles([...e.target.files]); e.target.value = ''; };
// microphone recording (MediaRecorder); permission problems said plainly
let recorder = null, recordChunks = [], recordStream = null, recordTimer = null, recordStarted = 0, recordCancelled = false;
function stopRecordUi() {
  clearInterval(recordTimer); recordTimer = null;
  $('#recordBar').classList.add('hidden');
  $('#micBtn').classList.remove('recording'); $('#micBtn').textContent = '🎤';
  if (recordStream) { recordStream.getTracks().forEach(t => t.stop()); recordStream = null; }
}
$('#micBtn').onclick = async () => {
  if (recorder && recorder.state === 'recording') { recorder.stop(); return; }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    msg($('#sendMsg'), 'Voice recording is not available in this browser. You can still attach an audio file with 📎.');
    return;
  }
  try {
    recordStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    msg($('#sendMsg'), 'Microphone permission was not given, so I cannot record. Allow the microphone in your browser, or attach an audio file with 📎.');
    return;
  }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
    .find(m => MediaRecorder.isTypeSupported(m)) || '';
  recorder = new MediaRecorder(recordStream, mime ? { mimeType: mime } : undefined);
  recordChunks = []; recordCancelled = false;
  recorder.ondataavailable = (e) => { if (e.data.size) recordChunks.push(e.data); };
  recorder.onstop = () => {
    const type = recorder.mimeType || mime || 'audio/webm';
    stopRecordUi(); recorder = null;
    if (recordCancelled || !recordChunks.length) return;
    const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
    const blob = new Blob(recordChunks, { type });
    stageFiles([new File([blob], 'voice-note.' + ext, { type })]);
    msg($('#sendMsg'), 'Voice note attached — press Send.', true);
  };
  recorder.start();
  recordStarted = Date.now();
  $('#recordBar').classList.remove('hidden');
  $('#micBtn').classList.add('recording'); $('#micBtn').textContent = '⏹';
  const tick = () => { const sec = Math.floor((Date.now() - recordStarted) / 1000);
    $('#recordWords').textContent = 'Recording… ' + Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); };
  tick(); recordTimer = setInterval(tick, 500);
};
$('#recordStop').onclick = () => { if (recorder && recorder.state === 'recording') recorder.stop(); };
$('#recordCancel').onclick = () => { recordCancelled = true; if (recorder && recorder.state === 'recording') recorder.stop(); else stopRecordUi(); };
const fileToBase64 = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] || '');
  r.onerror = () => reject(new Error('Could not read ' + file.name));
  r.readAsDataURL(file);
});
$('#compose').onsubmit = async (e) => {
  e.preventDefault();
  const t = $('#text').value.trim();
  if (!t && !stagedFiles.length) return;
  const btn = $('#sendBtn'); const was = btn.textContent;
  btn.disabled = true; btn.textContent = stagedFiles.length ? 'Sending file…' : 'Sending…';
  try {
    const media = [];
    for (const s of stagedFiles)
      media.push({ name: s.file.name, mime: s.file.type || 'application/octet-stream', data: await fileToBase64(s.file) });
    await api('POST', '/api/u/send', { text: t, chat_id: currentChat, ...(media.length ? { media } : {}) });
    $('#text').value = ''; msg($('#sendMsg'), '');
    for (const s of stagedFiles) URL.revokeObjectURL(s.url);
    stagedFiles = []; renderStaged();
    await load(); $('#chat').scrollTop = $('#chat').scrollHeight;
  } catch (er) { msg($('#sendMsg'), er.message); }
  finally { btn.disabled = false; btn.textContent = was; $('#text').focus(); }
};
$('#text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#compose').requestSubmit(); } });
const OTP_LABELS = { text: 'Text', whatsapp: 'WhatsApp', juliet: 'Juliet', email: 'Email' };
function showPinChoose(boxId, wordsId, btnsId, channels, message, onPick) {
  // 1.1.49: ONLY connected channels get a button (server decides the list)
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
  const r = await api('POST', '/api/u/login/code', { phone: $('#lPhone').value, ...(via ? { via } : {}) });
  showTmpPinOffer(!!r.tmp_pin);   // 1.1.52: alongside the OTP channels, only when active for this account
  if (r.choose) { showPinChoose('#pinChoose', '#pinChooseWords', '#pinChooseBtns', r.choose, r.message, askPin); msg($('#loginMsg'), r.message, true); return; }
  $('#pinChoose').classList.add('hidden');
  msg($('#loginMsg'), r.message, !r.no_channel);
  if (r.no_channel) return;
  $('#fPhone').classList.add('hidden'); $('#loginAlt').classList.add('hidden'); $('#fCode').classList.remove('hidden'); $('#lCode').focus();
}
// 1.1.52: admin-set temporary PIN for one person — regular sign-in, no OTP sent.
// Shown ONLY when that account has one active (checked when the number is
// typed, and again from the PIN request answer); otherwise unchanged.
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
    try { const r = await api('POST', '/api/u/login/code', { phone, via: 'tmp-check' }); showTmpPinOffer(!!r.tmp_pin); }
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
  try { await api('POST', '/api/u/login/user-temp-pin', { phone: $('#utPhone').value, pin: $('#utPin').value }); $('#utPin').value = '';
    ME = await api('GET', '/api/u/me'); showApp(); }
  catch (er) { loginError(er, '#utPin'); }
};
$('#fPhone').onsubmit = async (e) => { e.preventDefault(); try { await askPin(); } catch (er) { loginError(er); } };
// 1.1.25: only the sign-in ways the admin allows are shown (PIN / own password / Google).
// 1.1.28: the GLOBAL temporary PIN is not here — it sits at /admin ("Sign in as user"). 1.1.52: a per-person one is, when active.
const LOGIN_FORMS = ['#fPhone', '#fCode', '#fCreate', '#fCreateVerify', '#fPassword', '#fGoogleLink', '#fEmail', '#fEmailCode', '#fUserTempPin'];   // 1.1.31; 1.1.52 temporary PIN
const loginForm = (id) => { for (const f of LOGIN_FORMS) $(f).classList.toggle('hidden', f !== id);
  $('#loginAlt').classList.toggle('hidden', !(id === '#fPhone' || id === '#fPassword' || id === '#fEmail'));
  $('#showEmail').classList.toggle('hidden', !LOGIN.email || id === '#fEmail');   // 1.1.31: no link to the form already open
  $('#showPassword').classList.toggle('hidden', !LOGIN.password || id === '#fPassword');
  msg($('#loginMsg'), ''); };
const mainLoginForm = () => LOGIN.otp ? '#fPhone' : '#fPassword';
function applyLoginMethods(m) {
  if (m) LOGIN = m;
  $('#showPassword').classList.toggle('hidden', !LOGIN.password);
  $('#showEmail').classList.toggle('hidden', !LOGIN.email);
  $('#googleLogin').classList.toggle('hidden', !LOGIN.google);
  $('#cEmailWrap').classList.toggle('hidden', !LOGIN.email);
  $('#cPassWrap').classList.toggle('hidden', !LOGIN.email_password);
  $('#ePassWrap').classList.toggle('hidden', !LOGIN.email_password);
  $('#eCodeAsk').classList.toggle('hidden', !LOGIN.email_code);
  $('#eResetAsk').classList.toggle('hidden', !LOGIN.email_password);
  $('#showCreate').classList.toggle('hidden', LOGIN.create_account === false);
  $('#loginSub').textContent = LOGIN.otp ? 'We send a 6-digit one-time PIN to your phone.'
    : LOGIN.password ? 'Sign in with your phone number and your password.' : 'Sign in with Google.';
  loginForm(mainLoginForm());
}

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

$('#showPassword').onclick = () => { $('#pPhone').value = $('#lPhone').value; loginForm('#fPassword'); $('#pPass').focus(); };
$('#passwordBack').onclick = () => loginForm(mainLoginForm());
$('#fPassword').onsubmit = async (e) => {
  e.preventDefault();
  try { await api('POST', '/api/u/login/password', { phone: $('#pPhone').value, password: $('#pPass').value }); $('#pPass').value = '';
    ME = await api('GET', '/api/u/me'); showApp(); }
  catch (er) { loginError(er, '#pPass'); }
};
// 1.1.31: sign in with email (password and/or emailed code) + password reset
let emailCodeMode = 'login';
$('#showEmail').onclick = () => { loginForm('#fEmail'); $('#eEmail').focus(); };
$('#emailBack').onclick = () => loginForm(mainLoginForm());
$('#emailCodeBack').onclick = () => loginForm('#fEmail');
$('#fEmail').onsubmit = async (e) => {
  e.preventDefault();
  if (!LOGIN.email_password) { $('#eCodeAsk').click(); return; }
  try { await api('POST', '/api/u/login/email-password', { email: $('#eEmail').value, password: $('#ePass').value });
    $('#ePass').value = ''; ME = await api('GET', '/api/u/me'); showApp(); }
  catch (er) { loginError(er, '#ePass'); }
};
$('#eCodeAsk').onclick = async () => {
  try {
    const r = await api('POST', '/api/u/login/email-code', { email: $('#eEmail').value });
    emailCodeMode = 'login'; $('#eCodeWords').textContent = r.message;
    $('#eNewPassWrap').classList.add('hidden'); $('#eCodeSubmit').textContent = 'Sign in';
    loginForm('#fEmailCode'); $('#eCode').focus();
  } catch (er) { loginError(er); }
};
$('#eResetAsk').onclick = async () => {
  try {
    const r = await api('POST', '/api/u/password-reset', { email: $('#eEmail').value });
    emailCodeMode = 'reset'; $('#eCodeWords').textContent = r.message + ' Type the code and choose a new password.';
    $('#eNewPassWrap').classList.remove('hidden'); $('#eCodeSubmit').textContent = 'Set new password';
    loginForm('#fEmailCode'); $('#eCode').focus();
  } catch (er) { loginError(er); }
};
$('#fEmailCode').onsubmit = async (e) => {
  e.preventDefault();
  try {
    if (emailCodeMode === 'reset') {
      const r = await api('POST', '/api/u/password-reset/confirm', { email: $('#eEmail').value, code: $('#eCode').value, password: $('#eNewPass').value });
      $('#eCode').value = ''; $('#eNewPass').value = ''; loginForm('#fEmail'); msg($('#loginMsg'), r.message, true);
    } else {
      await api('POST', '/api/u/login/email-code/verify', { email: $('#eEmail').value, code: $('#eCode').value });
      $('#eCode').value = ''; ME = await api('GET', '/api/u/me'); showApp();
    }
  } catch (er) { loginError(er, '#eCode'); }
};
$('#googleLogin').onclick = async () => {
  try { const r = await api('POST', '/api/u/login/google'); location.href = r.url; }
  catch (er) { loginError(er); }
};
// first Google sign-in: prove the phone number, then Google is linked to it
async function glAskPin(via) {
  const r = await api('POST', '/api/u/login/google/link-code', { phone: $('#glPhone').value, ...(via ? { via } : {}) });
  if (r.choose) { showPinChoose('#glChoose', '#glChooseWords', '#glChooseBtns', r.choose, r.message, glAskPin); msg($('#loginMsg'), r.message, true); return; }
  $('#glChoose').classList.add('hidden'); msg($('#loginMsg'), r.message, !r.none); if (!r.none) $('#glCode').focus();
}
$('#glSendPin').onclick = async () => { try { await glAskPin(); } catch (er) { loginError(er); } };
$('#glBack').onclick = () => loginForm(mainLoginForm());
$('#fGoogleLink').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api('POST', '/api/u/login/google/link', { phone: $('#glPhone').value, code: $('#glCode').value,  });
    $('#glCode').value = '';
    if (r.pending) { loginForm(mainLoginForm()); msg($('#loginMsg'), r.message, true); return; }
    ME = await api('GET', '/api/u/me'); showApp();
  } catch (er) { loginError(er, '#glCode'); }
};
$('#showCreate').onclick = () => { $('#cPhone').value = $('#lPhone').value; loginForm('#fCreate'); $('#cName').focus(); };   // 1.1.28: terms popup shows on first LOGIN after the account is created, not here
$('#createBack').onclick = () => loginForm(mainLoginForm());
$('#fCreate').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const body = { phone: $('#cPhone').value, name: $('#cName').value };
    if (LOGIN.email && $('#cEmail').value.trim()) { body.email = $('#cEmail').value.trim(); if ($('#cPass').value) body.password = $('#cPass').value; }
    const r = await api('POST', '/api/u/create-account', body);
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
    const r = await api('POST', '/api/u/create-account/verify', { phone: $('#cPhone').value,
      email_code: $('#cvEmailCode').value, phone_code: $('#cvPhoneCode').value });
    $('#cvEmailCode').value = ''; $('#cvPhoneCode').value = '';
    if (r.ok && !r.needs_email_code && !r.needs_phone_code && !r.pending) { ME = await api('GET', '/api/u/me'); showApp(); return; }
    if (r.pending) { loginForm(mainLoginForm()); msg($('#loginMsg'), r.message, true); return; }
    $('#cvWords').textContent = r.message;
    $('#cvEmailWrap').classList.toggle('hidden', !r.needs_email_code);
    $('#cvPhoneWrap').classList.toggle('hidden', !r.needs_phone_code);
    msg($('#loginMsg'), r.message, true);
  } catch (er) { loginError(er); }
};
$('#codeBack').onclick = () => loginForm(mainLoginForm());
$('#fCode').onsubmit = async (e) => { e.preventDefault(); try { await api('POST', '/api/u/login/verify', { phone: $('#lPhone').value, code: $('#lCode').value }); $('#lCode').value = ''; ME = await api('GET', '/api/u/me'); showApp(); } catch (er) { loginError(er, '#lCode'); } };
$('#logout').onclick = async () => { await api('POST', '/api/u/logout').catch(() => {}); CSRF = ''; items.clear(); last = 0; first = true; CHATS = []; currentChat = null; renderChats(); $('#chat').querySelectorAll('.row,.daysep,.empty').forEach(n => n.remove()); firstTs = 0; showLogin(); applyLoginMethods(); };
document.addEventListener('visibilitychange', () => { if (!document.hidden && timer) load(); });
(async () => {
  try {
    const me = await api('GET', '/api/u/me');
    if (me.product) { $('#lTitle').textContent = me.product; $('#brand').textContent = me.product; }
    const q = new URLSearchParams(location.search);
    if (me.signed_in) { CSRF = me.csrf; ME = me; showApp(); }
    else {
      showLogin(me.enabled === false ? 'The web chat is turned off by the admin.' : '');
      applyLoginMethods(me.login);
      if (q.get('google') === 'link') { loginForm('#fGoogleLink'); history.replaceState(null, '', location.pathname); }
      if (q.get('connect_error')) { msg($('#loginMsg'), q.get('connect_error')); history.replaceState(null, '', location.pathname); }
    }
    if (me.enabled === false) { for (const f of LOGIN_FORMS) $(f).classList.add('hidden'); $('#loginAlt').classList.add('hidden'); }
    if (q.get('connected') === 'google') { setTimeout(() => msg($('#accMsg'), 'Google is connected ✓', true), 300); history.replaceState(null, '', location.pathname + '#accounts'); }
    if (q.get('connect_error')) { setTimeout(() => msg($('#accMsg'), q.get('connect_error')), 300); history.replaceState(null, '', location.pathname + '#accounts'); }
  } catch (e) { console.error('start:', e && e.message); showLogin(); }
})();

// 1.1.24: connect WhatsApp with your own agent token (sealed, never shown back)
function showWhatsapp(w) {
  $('#waCard').classList.toggle('hidden', w.enabled === false);
  const words = !w.connected ? 'Not connected yet.'
    : w.state === 'waiting' ? 'Token works ✓ — now say hi in your WhatsApp agent chat and the assistant will answer there.'
    : w.state === 'connected' ? 'Connected ✓ Talk in your WhatsApp agent chat — the assistant answers there.'
    : w.state === 'conflict' ? 'WhatsApp is busy — another reader is finishing (WhatsApp allows only one reader). ' + (w.retry_in_seconds > 0 ? 'Retrying automatically in ' + w.retry_in_seconds + 's.' : 'Retrying automatically.')
    : 'Stopped: ' + (w.error || 'WhatsApp refused the token. Paste a new token below.');
  const detail = [];
  if (w.connected && (w.state === 'connected' || w.state === 'waiting' || w.state === 'conflict')) {
    detail.push(w.last_message_at ? 'Last WhatsApp message received ' + when(w.last_message_at) + '.' : 'No WhatsApp message received yet — say hi in your agent chat.');
    if (w.last_poll_at) detail.push('Last checked WhatsApp ' + new Date(w.last_poll_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '.');
    if (w.last_sent_at) detail.push('Last reply sent ' + when(w.last_sent_at) + '.');
    if (w.agent_label) detail.push('This token belongs to WhatsApp ' + w.agent_label + '.');
  }
  if (w.error && (w.state === 'connected' || w.state === 'waiting')) detail.push(w.error);
  $('#waState').innerHTML = `<div class="accrow"><span class="dot ${w.connected && w.state === 'connected' ? 'ok' : w.connected && (w.state === 'waiting' || w.state === 'conflict') ? 'warn' : 'bad'}"></span><div class="grow"><b>${escapeText(words)}</b>${detail.map(d => `<div class="muted small">${escapeText(d)}</div>`).join('')}</div></div>`;
  $('#waConnect').textContent = w.connected ? 'Replace token' : 'Connect WhatsApp';
  $('#waSteps').classList.toggle('hidden', !(w.connected && w.state === 'waiting'));
  $('#waPair').classList.toggle('hidden', !w.connected);
  $('#waResume').classList.toggle('hidden', !w.connected); $('#waResume').textContent = 'Check now';
  $('#waReread').classList.toggle('hidden', !w.connected);
  $('#waDisconnect').classList.toggle('hidden', !w.connected);
  $('#waTest').classList.toggle('hidden', !w.connected);
}
async function loadWhatsapp() { try { showWhatsapp((await api('GET', '/api/u/whatsapp')).whatsapp); } catch {} }
// 1.1.35 pairing: hold the window open with a countdown popup while the person says hi
async function runPair(btn) {
  const secs = 25;
  showResult('Pairing\u2026', 'Now send hi in your WhatsApp agent chat\u2026 (' + secs + ')', true);
  let left = secs;
  const tick = setInterval(() => { left = Math.max(0, left - 1);
    const t = $('#loginAlertText'); if (t && !$('#loginAlert').classList.contains('hidden')) t.textContent = 'Now send hi in your WhatsApp agent chat\u2026 (' + left + ')'; }, 1000);
  try {
    const r = await api('POST', '/api/u/whatsapp/pair');
    showWhatsapp(r.whatsapp);
    const ok = !!(r.whatsapp.test && r.whatsapp.test.ok && !r.whatsapp.test.waiting);
    const text = (r.whatsapp.test && (r.whatsapp.test.message || r.whatsapp.test.error)) || 'unknown';
    msg($('#accMsg'), text, ok);
    showResult(ok ? 'Connected \u2713' : 'No message received', text, ok);
    return r;
  } finally { clearInterval(tick); }
}
$('#waPair').onclick = (e) => busy(e.currentTarget, 'Pairing\u2026', async () => {
  try { await runPair(e.currentTarget); }
  catch (er) { msg($('#accMsg'), er.message); showResult('Pairing failed', er.message, false); }
});
$('#waConnect').onclick = (e) => busy(e.currentTarget, 'Connecting\u2026', async () => {
  try { const r = await api('POST', '/api/u/whatsapp', { token: $('#waToken').value }); $('#waToken').value = '';
    showWhatsapp(r.whatsapp);
    const ok = !!(r.whatsapp.test && r.whatsapp.test.ok);
    const text = ok ? r.whatsapp.test.message : ('Saved, but the test failed: ' + ((r.whatsapp.test && r.whatsapp.test.error) || 'unknown'));
    msg($('#accMsg'), text, ok);
    if (ok && r.whatsapp.test && r.whatsapp.test.waiting) await runPair(e.currentTarget);   // 1.1.35: pairing check right after paste
    else showResult(ok ? 'Connected \u2713' : 'WhatsApp test failed', text, ok); }
  catch (er) { msg($('#accMsg'), er.message); showResult('Could not connect', er.message, false); }
});
$('#waResume').onclick = (e) => busy(e.currentTarget, 'Testing\u2026', async () => {
  try { const r = await api('POST', '/api/u/whatsapp/check'); showWhatsapp(r.whatsapp);
    const ok = !!(r.whatsapp.test && r.whatsapp.test.ok);
    const text = ok ? r.whatsapp.test.message : ('Test failed: ' + ((r.whatsapp.test && r.whatsapp.test.error) || 'unknown'));
    msg($('#accMsg'), text, ok); showResult(ok ? (r.whatsapp.test && r.whatsapp.test.waiting ? 'Token works \u2713' : 'Connected \u2713') : 'WhatsApp test failed', text, ok); }
  catch (er) { msg($('#accMsg'), er.message); showResult('WhatsApp test failed', er.message, false); }
});
$('#waReread').onclick = (e) => busy(e.currentTarget, 'Re-reading\u2026', async () => {
  try { const r = await api('POST', '/api/u/whatsapp/reread'); showWhatsapp(r.whatsapp);
    const ok = !!(r.whatsapp.test && r.whatsapp.test.ok);
    const text = ok ? r.whatsapp.test.message : ('Re-read failed: ' + ((r.whatsapp.test && r.whatsapp.test.error) || 'unknown'));
    msg($('#accMsg'), text, ok); showResult(ok ? 'Re-read done' : 'WhatsApp check failed', text, ok); }
  catch (er) { msg($('#accMsg'), er.message); showResult('WhatsApp check failed', er.message, false); }
});
$('#waTest').onclick = (e) => busy(e.currentTarget, 'Testing\u2026', async () => {
  try { const r = await api('POST', '/api/u/whatsapp/test'); showWhatsapp(r.whatsapp);
    const ok = !!(r.whatsapp.test && r.whatsapp.test.ok);
    const text = ok ? r.whatsapp.test.message : ('Test failed: ' + ((r.whatsapp.test && r.whatsapp.test.error) || 'unknown'));
    msg($('#accMsg'), text, ok); showResult(ok ? (r.whatsapp.test && r.whatsapp.test.waiting ? 'Token works \u2713' : 'Connected \u2713') : 'WhatsApp test failed', text, ok);
  } catch (er) { msg($('#accMsg'), er.message); showResult('WhatsApp test failed', er.message, false); }
});
$('#waDisconnect').onclick = (e) => { if (!confirm('Disconnect WhatsApp? Your agent token is removed from this server.')) return;
  busy(e.currentTarget, 'Disconnecting\u2026', async () => {
    try { const r = await api('POST', '/api/u/whatsapp/disconnect'); showWhatsapp(r.whatsapp); msg($('#accMsg'), 'WhatsApp disconnected.', true); showResult('Disconnected', 'WhatsApp is disconnected. Your token was removed from this server.', true); }
    catch (er) { msg($('#accMsg'), er.message); showResult('Could not disconnect', er.message, false); }
  }); };


// 1.1.48: connect Juliet with your own jul_ agent key (sealed, tested on entry, never shown back)
function showJuliet(j) {
  const card = $('#julietCard'); if (!card || !j) return;
  card.classList.toggle('hidden', j.enabled === false);
  const words = j.admin_disabled ? 'Turned off by the admin — Juliet does not receive or send right now. Your key stays sealed.'
    : !j.connected ? 'Not connected yet.'
    : j.state === 'connected' ? 'Connected \u2713 Talk in your Juliet agent chat — the assistant answers there.'
    : j.state === 'waiting' ? 'Waiting — say hi in your Juliet agent chat.'
    : 'Problem: ' + (j.error || 'Juliet refused the key. Paste a fresh key below.');
  const detail = [];
  if (j.connected) {
    if (j.agent_name || j.person_name) detail.push('Agent "' + (j.agent_name || 'your agent') + '"' + (j.person_name ? ' for ' + j.person_name : '') + (j.chat_id ? ' · chat ' + j.chat_id : '') + '.');
    if (j.masked_key) detail.push('Key ' + j.masked_key + ' (sealed).');
    if (j.shared_key) detail.push('This same key is also saved on another account here — one reader serves the chat, so answers are never doubled.');
    detail.push(j.last_message_at ? 'Last Juliet message received ' + when(j.last_message_at) + '.' : 'No Juliet message received yet — say hi in your agent chat.');
    if (j.last_poll_at) detail.push('Last checked Juliet ' + new Date(j.last_poll_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '.');
    if (j.last_sent_at) detail.push('Last reply sent ' + when(j.last_sent_at) + '.');
    if (j.error && j.state === 'connected') detail.push(j.error);
  }
  $('#julietState').innerHTML = `<div class="accrow"><span class="dot ${j.connected && j.state === 'connected' && !j.admin_disabled ? 'ok' : j.connected && j.state === 'waiting' ? 'warn' : 'bad'}"></span><div class="grow"><b>${escapeText(words)}</b>${detail.map(d => `<div class="muted small">${escapeText(d)}</div>`).join('')}</div></div>`;
  $('#julietHookState').textContent = j.has_webhook_secret
    ? 'A webhook secret is saved (' + (j.masked_webhook_secret || 'sealed') + ') — signatures are checked. Paste a new one to replace it, or remove it below.'
    : 'No webhook secret saved yet.';
  $('#julietWebhookBox').classList.toggle('hidden', !j.connected || !j.webhook_url);
  if (j.webhook_url) $('#julietWebhookUrl').textContent = j.webhook_url;
  $('#julietConnect').textContent = j.connected ? 'Replace key / save secret' : 'Connect Juliet';
  $('#julietTest').classList.toggle('hidden', !j.connected);
  $('#julietCheck').classList.toggle('hidden', !j.connected);
  $('#julietHookRemove').classList.toggle('hidden', !j.has_webhook_secret);
  $('#julietDisconnect').classList.toggle('hidden', !j.connected);
}
async function loadJuliet() { try { showJuliet((await api('GET', '/api/u/juliet')).juliet); } catch {} }
function julietResult(r, okTitle, failTitle) {
  showJuliet(r.juliet);
  if (ME) ME.juliet = r.juliet;
  const ok = !!(r.juliet.test && r.juliet.test.ok);
  const text = (r.juliet.test && (r.juliet.test.message || r.juliet.test.error)) || 'Done.';
  msg($('#accMsg'), text, ok);
  showResult(ok ? okTitle : failTitle, text, ok);
}
$('#julietConnect').onclick = (e) => busy(e.currentTarget, 'Testing key\u2026', async () => {
  try {
    const body = {};
    if ($('#julietKey').value.trim()) body.key = $('#julietKey').value;
    if ($('#julietHookSecret').value.trim()) body.webhook_secret = $('#julietHookSecret').value;
    if (!body.key && !body.webhook_secret) { const t = 'Paste your Juliet agent key (jul_\u2026) first — in Juliet: Settings \u2192 Agents \u2192 Connect your own agent.'; msg($('#accMsg'), t); showResult('Paste the key first', t, false); return; }
    const r = await api('POST', '/api/u/juliet', body);
    $('#julietKey').value = ''; $('#julietHookSecret').value = '';
    julietResult(r, 'Connected \u2713', 'Juliet key refused');
  } catch (er) { msg($('#accMsg'), er.message); showResult('Could not connect', er.message, false); }
});
$('#julietTest').onclick = (e) => busy(e.currentTarget, 'Testing\u2026', async () => {
  try { julietResult(await api('POST', '/api/u/juliet/test'), 'Connected \u2713', 'Juliet test failed'); }
  catch (er) { msg($('#accMsg'), er.message); showResult('Juliet test failed', er.message, false); }
});
$('#julietCheck').onclick = (e) => busy(e.currentTarget, 'Checking\u2026', async () => {
  try { julietResult(await api('POST', '/api/u/juliet/check'), 'Connected \u2713', 'Juliet check failed'); }
  catch (er) { msg($('#accMsg'), er.message); showResult('Juliet check failed', er.message, false); }
});
$('#julietHookRemove').onclick = (e) => { if (!confirm('Remove the saved Juliet webhook secret? Your private webhook address still protects the route, and polling keeps working.')) return;
  busy(e.currentTarget, 'Removing\u2026', async () => {
    try { julietResult(await api('POST', '/api/u/juliet', { webhook_secret: '' }), 'Removed \u2713', 'Could not remove'); }
    catch (er) { msg($('#accMsg'), er.message); showResult('Could not remove', er.message, false); }
  }); };
$('#julietDisconnect').onclick = (e) => { if (!confirm('Disconnect Juliet? Your agent key and webhook secret are removed from this server and checking Juliet stops.')) return;
  busy(e.currentTarget, 'Disconnecting\u2026', async () => {
    try { const r = await api('POST', '/api/u/juliet/disconnect'); showJuliet(r.juliet); if (ME) ME.juliet = r.juliet;
      $('#julietKey').value = ''; $('#julietHookSecret').value = '';
      msg($('#accMsg'), 'Juliet disconnected.', true); showResult('Disconnected', 'Juliet is disconnected. Your key and webhook secret were removed from this server.', true); }
    catch (er) { msg($('#accMsg'), er.message); showResult('Could not disconnect', er.message, false); }
  }); };
for (const b of document.querySelectorAll('#julietCard [data-copy]')) b.onclick = async () => {
  const n = document.getElementById(b.dataset.copy);
  const text = n ? n.textContent.trim() : '';
  try { await navigator.clipboard.writeText(text); b.textContent = 'Copied \u2713'; }
  catch { b.textContent = 'Select + copy'; }
  setTimeout(() => { b.textContent = 'Copy'; }, 2000);
};

// 1.1.46: SimpleSender — general number and/or my private account (admin mode decides what shows)
function showSimplesenderUser(x) {
  const card = $('#ssCard'); if (!card) return;
  card.classList.toggle('hidden', !x || (!x.system && !x.private));
  if (!x) return;
  $('#ssCardSub').textContent = x.mode === 'private' ? 'Your own private SimpleSender number'
    : x.mode === 'both' ? 'General number + your own private number' : 'Text the general number';
  $('#ssGeneralBox').classList.toggle('hidden', !x.system);
  if (x.system) {
    $('#ssGeneralState').textContent = x.system.ready
      ? 'Text ' + (x.system.number || 'the general number') + ' from your phone \u2713'
      : 'The general number is not ready yet — the admin still needs to finish setting it up.';
    $('#ssGeneralState').className = 'state ' + (x.system.ready ? 'ok' : 'muted');
  }
  $('#ssPrivateBox').classList.toggle('hidden', !x.private);
  const p = x.private; if (!p) return;
  $('#ssPrivateState').textContent = p.admin_disabled ? 'Turned off by the admin — your private number does not receive or send right now. Your key stays sealed.'
    : p.ready ? 'Connected \u2713 ' + (p.who_can_text === 'anyone' ? 'Anyone may text ' : 'People on your allowed list text ') + p.number + '.'
    : p.has_key && !p.enabled ? 'Your key is saved but your private number is off — turn it on below and save.'
    : p.has_key && !p.number ? 'Key works \u2713 Now pick your dedicated number below and save.'
    : 'Not connected yet — paste your SimpleSender API key below.';
  $('#ssPrivateState').className = 'state ' + (p.ready ? 'ok' : 'muted');
  $('#ssPrivateLowNotice').innerHTML = p.low_notice && p.low_notice.active
    ? `<p class="msg err">\u26a0 ${escapeText(p.low_notice.text)}</p>` : '';
  $('#ssPrivateStatus').innerHTML =
    `<span>My SimpleSender balance</span><b>${escapeText(p.balance_words || '— (test your key)')}</b>` +
    `<span>My private number</span><b>${escapeText(p.number || 'not picked yet')}</b>` +
    `<span>My key</span><b>${escapeText(p.masked_key || 'not saved')}</b>` +
    (p.last_error ? `<span>Last problem</span><b>${escapeText(p.last_error)}</b>` : '');
  $('#ssPrivateKey').value = '';
  $('#ssPrivateKey').placeholder = p.has_key ? '(saved ' + (p.masked_key || '') + ' — paste a new key to change it)' : 'paste your SimpleSender API key';
  const pick = $('#ssPrivateNumberPick');
  pick.innerHTML = '<option value="">Pick after testing your key</option>' +
    (p.numbers || []).map(n => `<option value="${escapeText(n.phoneNumber)}">${escapeText(n.phoneNumber)}${n.name ? ' — ' + escapeText(n.name) : ''}${n.isDefault ? ' (default there)' : ''}</option>`).join('');
  pick.value = (p.numbers || []).some(n => n.phoneNumber === p.number) ? p.number : '';
  $('#ssPrivateNumbers').innerHTML = (p.numbers || []).length
    ? (p.numbers || []).map(n => `<div class="ssnumber"><span><b>${escapeText(n.phoneNumber)}</b>${n.name ? ' — ' + escapeText(n.name) : ''}${n.isDefault ? ' <span class="muted">(default there)</span>' : ''}${p.number === n.phoneNumber ? ' <span class="state ok">people text this one \u2713</span>' : ''}</span><button type="button" class="small" data-ssprivnumber="${escapeText(n.phoneNumber)}">Use this number</button></div>`).join('')
    : '<p class="muted small">No numbers yet — test + save your key and your SimpleSender numbers show here.</p>';
  for (const b of document.querySelectorAll('[data-ssprivnumber]')) b.onclick = () => {
    $('#ssPrivateNumberPick').value = b.dataset.ssprivnumber;
    msg($('#ssPrivateMsg'), 'Number chosen — press Test + save to use it.', true);
  };
  $('#ssPrivateEnabled').checked = p.enabled !== false;
  $('#ssPrivateLow').value = p.low_threshold ?? 100;
  $('#ssWhoCanText').value = p.who_can_text === 'anyone' ? 'anyone' : 'list';
  $('#ssWhoWords').textContent = p.who_can_text === 'anyone'
    ? '⚠ Anyone who texts your number gets assistant replies — on YOUR SimpleSender credits. Each number gets its own separate guest history (never yours); rate limits still apply. Saved with Test + save below.'
    : 'Only your own phone and the specific list below may text your number. Saved with Test + save below.';
  $('#ssCreditsLeft').textContent = p.has_key
    ? 'Credits left on your SimpleSender account: ' + (p.balance_words || 'not read yet') + (p.credits_checked_at ? ' · checked ' + new Date(p.credits_checked_at).toLocaleString() : '')
    : 'Credits left: connect your key first.';
  $('#ssCreditsLeft').className = 'state ' + (p.balance_value > 0 ? 'ok' : 'muted');
  $('#ssUnknownWrap').classList.toggle('hidden', p.who_can_text === 'anyone');
  $('#ssPrivateUnknown').value = p.unknown_mode || 'reply_once';
  $('#ssUnknownWords').textContent = 'Your choice for a number not on your list. Saved with Test + save below.';
  $('#ssPrivateWebhookUrl').textContent = p.webhook_url || 'Save your key first — your private webhook address appears here.';
  $('#ssPrivateWebhookSecret').textContent = p.webhook_secret || '—';
  $('#ssAllowList').innerHTML = (p.allowlist || []).length
    ? (p.allowlist || []).map(a => `<div class="accrow"><div class="grow"><b>${escapeText(a.label || a.phone)}</b><div class="muted small">${escapeText(a.phone)} · ${escapeText(a.words || '')}</div></div><button class="ghost small" data-ssallowrm="${a.id}" type="button">Remove</button></div>`).join('')
    : '<p class="muted small">Nobody added yet. Your own phone can always text your private number.</p>';
  for (const b of document.querySelectorAll('[data-ssallowrm]')) b.onclick = (e) => busy(e.currentTarget, 'Removing\u2026', async () => {
    try {
      const r = await api('POST', `/api/u/simplesender/allowlist/${b.dataset.ssallowrm}/remove`);
      if (ME) ME.simplesender = r.simplesender; showSimplesenderUser(r.simplesender);
      msg($('#ssAllowMsg'), 'Removed \u2713 That number can no longer text your private number. Its past history is kept.', true);
      showResult('Removed \u2713', 'That number can no longer text your private number.', true);
    } catch (er) { msg($('#ssAllowMsg'), er.message); showResult('Could not remove', er.message, false); }
  });
  const off = !!p.admin_disabled;
  for (const id of ['#ssPrivateKey', '#ssPrivateNumberPick', '#ssPrivateEnabled', '#ssPrivateLow', '#ssPrivateUnknown', '#ssWhoCanText', '#ssRefreshCredits', '#ssPrivateSave', '#ssAllowPhone', '#ssAllowLabel', '#ssAllowAdd'])
    { const n = $(id); if (n) n.disabled = off; }
}
async function loadSimplesenderUser() {
  try { const r = await api('GET', '/api/u/simplesender'); if (ME) ME.simplesender = r.simplesender; showSimplesenderUser(r.simplesender); } catch {}
}
function ssPrivateResult(r, fallback) {
  if (ME) ME.simplesender = r.simplesender;
  showSimplesenderUser(r.simplesender);
  const t = r.simplesender && r.simplesender.test;
  const text = t ? (t.ok ? t.message : t.error) : fallback;
  msg($('#ssPrivateMsg'), text, !t || t.ok);
  showResult(t && !t.ok ? 'SimpleSender test failed' : 'Saved \u2713', text, !t || t.ok);
}
$('#ssPrivateSave').onclick = (e) => busy(e.currentTarget, 'Testing + saving\u2026', async () => {
  try {
    const body = { number: $('#ssPrivateNumberPick').value, enabled: $('#ssPrivateEnabled').checked,
      low_threshold: $('#ssPrivateLow').value, unknown_mode: $('#ssPrivateUnknown').value, who_can_text: $('#ssWhoCanText').value };
    if ($('#ssPrivateKey').value.trim()) body.api_key = $('#ssPrivateKey').value.trim();
    const r = await api('POST', '/api/u/simplesender', body);
    ssPrivateResult(r, 'Saved \u2713 Your private SimpleSender settings are saved.');
  } catch (er) { msg($('#ssPrivateMsg'), er.message); showResult('Could not save', er.message, false); }
});
$('#ssPrivateTest').onclick = (e) => busy(e.currentTarget, 'Testing\u2026', async () => {
  try { ssPrivateResult(await api('POST', '/api/u/simplesender/test'), 'Tested \u2713'); }
  catch (er) { msg($('#ssPrivateMsg'), er.message); showResult('SimpleSender test failed', er.message, false); }
});
$('#ssRefreshCredits').onclick = (e) => busy(e.currentTarget, 'Refreshing\u2026', async () => {
  try { ssPrivateResult(await api('POST', '/api/u/simplesender/refresh-credits'), 'Credits refreshed \u2713'); }
  catch (er) { msg($('#ssPrivateMsg'), er.message); showResult('Could not refresh credits', er.message, false); }
});
$('#ssPrivateDisconnect').onclick = (e) => {
  if (!confirm('Disconnect your private SimpleSender? Your key and webhook secret are removed from this server. Your number choice and allowed list stay for if you reconnect.')) return;
  busy(e.currentTarget, 'Disconnecting\u2026', async () => {
    try {
      const r = await api('POST', '/api/u/simplesender/disconnect');
      if (ME) ME.simplesender = r.simplesender; showSimplesenderUser(r.simplesender);
      msg($('#ssPrivateMsg'), 'Disconnected. Your key was removed from this server.', true);
      showResult('Disconnected', 'Your private SimpleSender key was removed from this server.', true);
    } catch (er) { msg($('#ssPrivateMsg'), er.message); showResult('Could not disconnect', er.message, false); }
  });
};
$('#ssPrivateSecretBtn').onclick = (e) => busy(e.currentTarget, 'Generating\u2026', async () => {
  try {
    const r = await api('POST', '/api/u/simplesender/webhook-secret');
    if (ME) ME.simplesender = r.simplesender; showSimplesenderUser(r.simplesender);
    const words = 'New private webhook URL + secret generated \u2713 Paste the new URL into your SimpleSender dashboard now — the old one no longer works.';
    msg($('#ssPrivateMsg'), words, true); showResult('New webhook address \u2713', words, true);
  } catch (er) { msg($('#ssPrivateMsg'), er.message); showResult('Could not generate', er.message, false); }
});
$('#ssAllowAdd').onclick = (e) => busy(e.currentTarget, 'Adding\u2026', async () => {
  try {
    const r = await api('POST', '/api/u/simplesender/allowlist', { phone: $('#ssAllowPhone').value, label: $('#ssAllowLabel').value });
    $('#ssAllowPhone').value = ''; $('#ssAllowLabel').value = '';
    if (ME) ME.simplesender = r.simplesender; showSimplesenderUser(r.simplesender);
    const words = 'Allowed \u2713 That number can now text your private number and get assistant replies on your SimpleSender credits.';
    msg($('#ssAllowMsg'), words, true); showResult('Allowed \u2713', words, true);
  } catch (er) { msg($('#ssAllowMsg'), er.message); showResult('Could not add', er.message, false); }
});
for (const b of document.querySelectorAll('#ssCard [data-copy]')) b.onclick = async () => {
  const n = document.getElementById(b.dataset.copy);
  const text = n ? n.textContent.trim() : '';
  try { await navigator.clipboard.writeText(text); b.textContent = 'Copied \u2713'; }
  catch { b.textContent = 'Select + copy'; }
  setTimeout(() => { b.textContent = 'Copy'; }, 2000);
};

// 1.1.25: the Login section — own password, PIN state, Google link state
function fillLoginPage() {
  if (!ME) return;
  const L = ME.login || LOGIN;
  // 1.1.26: only the sign-in ways the admin allows get a card here
  $('#pwCard').classList.toggle('hidden', !L.password);
  $('#pinCard').classList.toggle('hidden', !L.otp);
  $('#googleLoginCard').classList.toggle('hidden', !(L.google || L.google_linked));
  $('#loginPhone').textContent = ME.phone || '';
  $('#pwState').textContent = !L.password ? 'Password sign-in is turned off by the admin.' + (L.password_set ? ' Your password is saved and will work again if the admin turns it back on.' : '')
    : L.password_set ? 'You have a password. Sign in with your phone number + password — no PIN needed.'
    : 'No password yet. Set one and you can sign in with your phone number + password, no PIN needed.';
  $('#pwForm').classList.toggle('hidden', !L.password);
  $('#pwCurrentWrap').classList.toggle('hidden', !L.password_set);
  $('#pwSet').textContent = L.password_set ? 'Change my password' : 'Set my password';
  $('#pwRemove').classList.toggle('hidden', !L.password_set);
  $('#pinState').textContent = L.otp ? 'On: sign in with a 6-digit PIN — sent only to a channel you connected' + ([ME.whatsapp && ME.whatsapp.connected ? 'WhatsApp' : '', ME.juliet && ME.juliet.connected ? 'Juliet' : ''].filter(Boolean).length ? ' (' + ['text', ME.whatsapp && ME.whatsapp.connected ? 'WhatsApp' : '', ME.juliet && ME.juliet.connected ? 'Juliet' : ''].filter(Boolean).join(' / ') + ' — you pick when you sign in).' : ' (text).')
    : 'Off: the admin turned PIN sign-in off.';
  $('#googleLoginState').textContent = L.google_linked ? 'Linked ✓' + (L.google_email ? ' (' + L.google_email + ')' : '') + ' Sign in with Google takes you straight to this account.'
    : !L.google_enabled ? 'Off: the admin turned Google sign-in off.'
    : !L.google_key_ready ? 'Not ready yet: the admin still needs to save the one-time Google key.'
    : 'Not linked yet. Link it once (you prove your number), then Sign in with Google takes you straight in.';
  $('#googleLinkBtn').classList.toggle('hidden', !(!L.google_linked && L.google));
  // 1.1.31: credits + email cards — only when the admin allows them
  const cr = ME.credits;
  $('#creditsCard').classList.toggle('hidden', !cr);
  if (cr) {
    $('#creditsSub').textContent = ME.simplesender && ME.simplesender.system && ME.simplesender.system.number
      ? 'For texting ' + ME.simplesender.system.number : "For texting the assistant's number";
    $('#creditsBalance').textContent = cr.exempt ? 'Admin — no credits used' : cr.balance + ' credits';
    $('#creditsWords').textContent = cr.exempt ? 'Your number does not use credits.'
      : `Each text segment in or out costs ${cr.per_segment} credit${cr.per_segment === 1 ? '' : 's'} (a short text is 1 segment); a picture costs ${cr.mms_cost}. Text BALANCE to check — free. The admin adds credits for you.`;
    $('#creditsRecent').innerHTML = (cr.recent || []).slice(0, 8).map(r =>
      `${new Date(r.ts).toLocaleDateString()} · ${r.delta > 0 ? '+' : ''}${r.delta} (${escapeText(r.kind)}) → ${r.balance_after}`).join('<br>');
  }
  const em = ME.email;
  $('#emailCard').classList.toggle('hidden', !em);
  if (em) {
    $('#emailState').textContent = em.address
      ? em.address + (em.verified ? ' — verified ✓ You can sign in with this email.' : ' — not verified yet. Type the code we emailed you.')
      : 'No email linked yet. Link one and you can also sign in with email.';
    if (document.activeElement !== $('#myEmail')) $('#myEmail').value = em.address || '';
    $('#emailRemoveBtn').classList.toggle('hidden', !em.address);
    $('#emailVerifyWrap').classList.toggle('hidden', !(em.address && !em.verified));
  }
}
$('#emailLinkBtn').onclick = (e) => busy(e.currentTarget, 'Sending code…', async () => {
  try { const r = await api('POST', '/api/u/email', { email: $('#myEmail').value });
    ME = await api('GET', '/api/u/me'); fillLoginPage(); msg($('#loginPageMsg'), r.message, true); }
  catch (er) { msg($('#loginPageMsg'), er.message); }
});
$('#emailVerifyBtn').onclick = (e) => busy(e.currentTarget, 'Checking…', async () => {
  try { const r = await api('POST', '/api/u/email/verify', { code: $('#myEmailCode').value });
    $('#myEmailCode').value = ''; ME = await api('GET', '/api/u/me'); fillLoginPage(); msg($('#loginPageMsg'), r.message, true); }
  catch (er) { msg($('#loginPageMsg'), er.message); }
});
$('#emailRemoveBtn').onclick = (e) => busy(e.currentTarget, 'Removing…', async () => {
  if (!confirm('Remove this email? You will sign in with your phone number only.')) return;
  try { await api('POST', '/api/u/email/remove'); ME = await api('GET', '/api/u/me'); fillLoginPage();
    msg($('#loginPageMsg'), 'Email removed.', true); }
  catch (er) { msg($('#loginPageMsg'), er.message); }
});
$('#pwSet').onclick = async () => {
  try {
    await api('POST', '/api/u/password', { password: $('#pwNew').value, current: $('#pwCurrent').value });
    $('#pwNew').value = ''; $('#pwCurrent').value = '';
    ME = await api('GET', '/api/u/me'); fillLoginPage();
    msg($('#loginPageMsg'), 'Your password is set. Next time, sign in with your phone number + password.', true);
  } catch (er) { msg($('#loginPageMsg'), er.message); }
};
$('#pwRemove').onclick = async () => {
  if (!confirm('Remove your password? You will sign in with a one-time PIN instead.')) return;
  try {
    await api('POST', '/api/u/password/remove', { current: $('#pwCurrent').value });
    $('#pwCurrent').value = '';
    ME = await api('GET', '/api/u/me'); fillLoginPage();
    msg($('#loginPageMsg'), 'Your password is removed.', true);
  } catch (er) { msg($('#loginPageMsg'), er.message); }
};
$('#googleLinkBtn').onclick = async () => {
  try { const r = await api('POST', '/api/u/login/google'); location.href = r.url; }
  catch (er) { msg($('#loginPageMsg'), er.message); }
};


// ---------------- 1.1.27: multiple chats + My stuff ----------------
function renderChats() {
  const box = $('#chatList'); if (!box) return;
  box.innerHTML = CHATS.map(c => `<div class="chatrow ${c.id === currentChat ? 'on' : ''}" data-chat="${c.id}">
    <button type="button" class="chatname" data-open="${c.id}">${escapeText(c.title)}${c.is_default ? ' <span class="chip approved">Default — text &amp; WhatsApp</span>' : ''}</button>
    <span class="chatacts">
      ${c.is_default ? '' : `<button type="button" class="ghost small" data-default="${c.id}" title="Make this the chat your texts and WhatsApp use">Make default</button>`}
      <button type="button" class="ghost small" data-rename="${c.id}">Rename</button>
      ${c.is_default ? '' : `<button type="button" class="ghost small" data-del="${c.id}">Delete</button>`}
    </span></div>`).join('');
  for (const b of box.querySelectorAll('[data-open]')) b.onclick = () => switchChat(Number(b.dataset.open));
  for (const b of box.querySelectorAll('[data-default]')) b.onclick = async () => {
    try { const r = await api('POST', `/api/u/chats/${b.dataset.default}/default`); CHATS = r.chats; renderChats();
      msg($('#chatMsg'), 'Done — your texts and WhatsApp now go to "' + r.chat.title + '".', true); }
    catch (er) { msg($('#chatMsg'), er.message); }
  };
  for (const b of box.querySelectorAll('[data-rename]')) b.onclick = async () => {
    const c = CHATS.find(x => x.id === Number(b.dataset.rename));
    const title = prompt('Chat name', c ? c.title : ''); if (!title) return;
    try { const r = await api('POST', `/api/u/chats/${b.dataset.rename}/rename`, { title }); CHATS = r.chats; renderChats(); }
    catch (er) { msg($('#chatMsg'), er.message); }
  };
  for (const b of box.querySelectorAll('[data-del]')) b.onclick = async () => {
    const c = CHATS.find(x => x.id === Number(b.dataset.del));
    if (!confirm('Delete the chat "' + (c ? c.title : '') + '"? It leaves your list.')) return;
    try { const r = await api('POST', `/api/u/chats/${b.dataset.del}/delete`); CHATS = r.chats;
      if (currentChat === Number(b.dataset.del)) switchChat((CHATS.find(x => x.is_default) || CHATS[0] || {}).id);
      else renderChats(); }
    catch (er) { msg($('#chatMsg'), er.message); }
  };
}
function switchChat(id) {
  if (!id || id === currentChat) { renderChats(); return; }
  currentChat = id; items.clear(); last = 0; first = true; firstTs = 0; oldest = 0;
  $('#chat').querySelectorAll('.row,.daysep,.empty,.pending').forEach(n => n.remove());
  renderChats(); load();
}
$('#newChat').onclick = async () => {
  const title = prompt('Name for the new chat (e.g. Trip, Work, Recipes)', '');
  if (title === null) return;
  try {
    const r = await api('POST', '/api/u/chats', { title: title.trim() || 'New chat' });
    CHATS = r.chats; switchChat(r.chat.id);
    msg($('#chatMsg'), 'New chat "' + r.chat.title + '" — it lives in the app. Press Make default if your texts and WhatsApp should go there.', true);
  } catch (er) { msg($('#chatMsg'), er.message); }
};
async function loadStuff() {
  let r; try { r = await api('GET', '/api/u/stuff'); } catch (er) { msg($('#stuffMsg'), er.message); return; }
  // only allowed options are shown: no sites card when sites are off for this person
  $('#stuffSitesCard').classList.toggle('hidden', !r.sites_allowed);
  const siteRows = (r.sites || []).map(x => `<div class="accrow"><span class="dot ok"></span><div class="grow"><b>${escapeText(x.name)}</b>
    <div class="muted small">Published site · ${escapeText(x.size || '')} · updated ${new Date(x.updated).toLocaleDateString()}</div></div>
    <a class="ghost small stuffopen" href="${escapeText(x.url)}" target="_blank" rel="noopener">Open</a></div>`).join('');
  const publishedNames = new Set((r.sites || []).map(x => x.name));
  const projRows = (r.projects || []).filter(x => !publishedNames.has(x.name)).map(x => `<div class="accrow"><span class="dot"></span><div class="grow"><b>${escapeText(x.name)}</b>
    <div class="muted small">Project (not published yet) · ${escapeText(x.size || '')}</div></div></div>`).join('');
  $('#stuffSites').innerHTML = siteRows + projRows || '<p class="muted small">No sites yet. Ask the assistant to build one — for example "build me a site for my bakery".</p>';
  const icon = { image: '🖼', audio: '🎵', video: '🎬', pdf: '📄', file: '📎' };
  $('#stuffMedia').innerHTML = (r.media || []).map(m => {
    const whenText = new Date(m.created).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const dir = 'Assistant made';   // 1.1.41: My stuff = assistant-made only
    const thumb = m.kind === 'image' && m.url ? `<a href="${m.url}" target="_blank" rel="noopener"><img class="stuffthumb" src="${m.url}" alt="${escapeText(m.name)}" loading="lazy"></a>`
      : `<div class="stuffthumb stufficon" aria-hidden="true">${icon[m.kind] || '📎'}</div>`;
    const player = m.kind === 'audio' && m.url ? `<div><audio class="chataudio" controls preload="metadata" src="${m.url}"></audio></div>`
      : m.kind === 'video' && m.url ? `<div><video class="chatvideo" controls preload="metadata" src="${m.url}"></video></div>` : '';
    const open = m.url ? `<a class="ghost small stuffopen" href="${m.url}" target="_blank" rel="noopener" download>Open / download</a>`
      : '<span class="muted small">File expired (kept 7 days) — ask the assistant to send it again</span>';
    return `<div class="stuffitem">${thumb}<div class="grow"><b>${escapeText(m.name)}</b>
      <div class="muted small">${dir} · ${whenText}</div>${player}<div>${open}</div></div></div>`;
  }).join('') || '<p class="muted small">Nothing yet. Pictures, audio and files the assistant makes for you will show here.</p>';
  $('#stuffNote').textContent = r.note || '';
}

// ---------------- terms popup: on LOGIN (first login after account creation, re-agree, existing un-agreed) ----------------
let termsPopupDone = null;
async function termsPopup(done) {
  try {
    const t = await api('GET', '/api/u/terms');
    $('#termsModalVersion').textContent = 'Version ' + t.version + '.';
    $('#termsModalText').textContent = t.terms_text + '\n\n' + t.privacy_text;
    termsPopupDone = done;
    $('#termsModal').classList.remove('hidden');
  } catch { done(); }
}
async function maybeTermsPopup() {
  if (!ME || !ME.terms || !ME.terms.needs_agree) return;
  termsPopup(async () => {
    try { ME.terms = await api('POST', '/api/u/terms/agree'); }
    catch (er) { msg($('#termsModalMsg'), er.message); }
  });
}
$('#termsAgree').onclick = () => { $('#termsModal').classList.add('hidden'); if (termsPopupDone) termsPopupDone(); };
$('#termsDecline').onclick = async () => { $('#termsModal').classList.add('hidden'); await api('POST', '/api/u/logout').catch(() => {}); CSRF = ''; ME = null; showLogin(); applyLoginMethods(); msg($('#loginMsg'), 'You need to agree to the Terms and Privacy Policy to use the assistant.'); };
