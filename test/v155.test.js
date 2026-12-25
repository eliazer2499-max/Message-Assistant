// 1.1.41: public Privacy Policy + Terms pages for Google sign-in setup (FLS
// 2026-12-15: "I want to set up the client ID for sign with Google, but we need
// for that the privacy policy page"). /privacy, /terms and /privacy-policy were
// 404 live; Google's OAuth consent screen requires a public privacy URL.
// Also: admin Google card shows every exact value to paste into Google Cloud.
import { setupEnv, client } from './helpers.js';
import fs from 'node:fs';
setupEnv('v155', { MSA_PUBLIC_URL: 'https://msg.soft-tech.net', MSA_ADMIN_PHONE: '+16465550155' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const db = await import('../src/db.js');
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
auth.setPassword('admin-pass-155', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-155' });

test('public /privacy and /terms: 200 without login, designed, default text', async () => {
  for (const [p, title, needle] of [
    ['/privacy', 'Privacy Policy', /Sign in with Google uses only your Google account email/],
    ['/terms', 'Terms of Use', /Provided as-is, no responsibility/],
  ]) {
    const r = await fetch(base + p);   // no cookie at all
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const html = await r.text();
    assert.match(html, new RegExp(`<title>${title} — Message Assistant</title>`));
    assert.match(html, /name="viewport"/, 'mobile');
    assert.match(html, /href="\/style\.css\?v=/, 'app design');
    assert.match(html, /Version 1/);
    assert.match(html, needle);
    assert.match(html, /href="\/privacy"/); assert.match(html, /href="\/terms"/);
  }
  const priv = await (await fetch(base + '/privacy')).text();
  assert.match(priv, /phone number and name/);
  assert.match(priv, /long-term memory/);
  assert.match(priv, /sealed \(encrypted\) in the secure vault/);
  assert.match(priv, /not sold/);
  // Google verification disclosure: exact data, read-only, Limited Use
  assert.match(priv, /Google Calendar \(see, add, change and delete events\)/);
  assert.match(priv, /Google Drive \(find, download, upload/);
  assert.match(priv, /Google Contacts/); assert.match(priv, /Google Tasks/);
  assert.match(priv, /YouTube/); assert.match(priv, /Google Sheets/); assert.match(priv, /Google Docs/);
  assert.match(priv, /Gmail is not accessed/);
  assert.match(priv, /only after you confirm it by replying YES/);
  assert.match(priv, /used only to answer you/);
  assert.match(priv, /never sold, never shared/);
  assert.match(priv, /Google API Services User Data Policy, including the Limited Use requirements/);
  assert.match(priv, /tokens are stored sealed \(encrypted\)/);
  assert.match(priv, /myaccount\.google\.com\/permissions/, 'revocation instructions');
  // aliases + HEAD
  const alias = await fetch(base + '/privacy-policy', { redirect: 'manual' });
  assert.equal(alias.status, 302); assert.equal(alias.headers.get('location'), '/privacy');
  const about = await fetch(base + '/about');
  assert.equal(about.status, 200, 'public /about for Google verification');
  const aboutHtml = await about.text();
  assert.match(aboutHtml, /multi-user AI assistant/);
  assert.match(aboutHtml, /Why Google access is requested/);
  assert.match(aboutHtml, /Gmail is not accessed/); assert.match(aboutHtml, /replies YES/);
  assert.match(aboutHtml, /href="\/privacy"/);
  const head = await fetch(base + '/privacy', { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
});

test('public pages serve the admin-edited text (same source as the popup), escaped', async () => {
  db.setSetting('smtp_from', 'help@example.com');
  const cur = (await adm.get('/api/terms')).data;
  const v = (await adm.post('/api/terms', {
    terms_text: cur.terms_text + '\n\n8. Admin marker terms <script>alert(1)</script> for the public page.',
    privacy_text: cur.privacy_text + '\n\n10. Admin marker privacy for the public page.',
    require_reagree: false,
  })).data;
  assert.ok(v.updated_at > 0, 'publish stamps updated_at');
  const priv = await (await fetch(base + '/privacy')).text();
  assert.match(priv, /Admin marker privacy for the public page/);
  assert.match(priv, /Version 2/); assert.match(priv, /Last updated \d{4}-\d{2}-\d{2}/);
  assert.match(priv, /mailto:help@example\.com/, 'contact from settings');
  const terms = await (await fetch(base + '/terms')).text();
  assert.match(terms, /Admin marker terms/);
  assert.doesNotMatch(terms, /<script>alert/, 'admin text is escaped, never raw HTML');
  assert.match(terms, /&lt;script&gt;/);
});

test('admin Google setup values are exact for the public address', async () => {
  const { google: g } = (await adm.get('/api/integrations')).data;
  assert.equal(g.homepage_url, 'https://msg.soft-tech.net/');
  assert.equal(g.privacy_url, 'https://msg.soft-tech.net/privacy');
  assert.equal(g.terms_url, 'https://msg.soft-tech.net/terms');
  assert.equal(g.javascript_origin, 'https://msg.soft-tech.net');
  assert.equal(g.redirect_uri, 'https://msg.soft-tech.net/oauth/google/callback',
    'ONE redirect URI for sign-in and connect');
  assert.deepEqual(g.signin_scopes, ['openid', 'email', 'profile']);
  assert.deepEqual(g.connect_scopes, ['openid', 'email', 'profile',
    'https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/contacts', 'https://www.googleapis.com/auth/tasks',
    'https://www.googleapis.com/auth/youtube', 'https://www.googleapis.com/auth/youtube.upload',
    'https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/documents']);
  assert.deepEqual(g.apis, ['Google Calendar API', 'Google Drive API', 'People API', 'Google Tasks API',
    'YouTube Data API v3', 'Google Sheets API', 'Google Docs API']);
  const home = await (await fetch(base + '/')).text();
  for (const id of ['gHome', 'gPrivacy', 'gTerms', 'gOrigin', 'gRedirect'])
    assert.match(home, new RegExp(`id="${id}"`), id);
  assert.ok((home.match(/data-copy=/g) || []).length >= 10, 'Copy buttons: setup values + APIs + scopes + webhook');
  for (const id of ['gApiCal', 'gApiDrive', 'gApiPeople', 'gApiTasks', 'gApiYt', 'gApiSheets', 'gApiDocs', 'gScopesSignin', 'gScopesConnect'])
    assert.match(home, new RegExp(`id="${id}"`), id);
  assert.match(home, /People API/); assert.match(home, /YouTube Data API v3/); assert.doesNotMatch(home, /id="gApiGmail"/);
  assert.match(home, /Testing mode works now/);
  assert.match(home, /sensitive[\s\S]{0,80}verification/);
  assert.match(home, /Google verification — checklist/);
  assert.match(home, /CASA security assessment/);
  for (const id of ['gJustCal', 'gJustDrive', 'gJustContacts', 'gJustTasks', 'gJustYt', 'gJustYtUp', 'gJustSheets', 'gJustDocs'])
    assert.match(home, new RegExp(`id="${id}"`), id);
  assert.match(home, /Demo video script/);
  assert.match(home, /href="\/privacy"/, 'sign-in page links the public pages');
});

test('real Chromium: /privacy on a phone + admin Google card copy rows', { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 120000 }, async () => {
  const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    await p.goto(base + '/privacy');
    await p.waitForSelector('.legalcard h1');
    assert.equal(await p.textContent('.legalcard h1'), 'Privacy Policy');
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, 'no sideways scroll');
    // admin: sign in, Settings, Google card shows exact values + copy feedback
    await p.goto(base + '/admin');
    await p.waitForSelector('#login:not(.hidden)');
    await p.click('#chooseAdmin');
    await p.fill('#lUser', 'admin'); await p.fill('#lPass', 'admin-pass-155');
    await p.click('#fPass button[type=submit]'); await p.waitForSelector('#app:not(.hidden)');
    await p.click('#nav button[data-v="settings"]'); await p.waitForSelector('#v-settings:not(.hidden)');
    await p.waitForSelector('#setMenu:not(.hidden)');
    assert.equal(await p.evaluate(() => document.querySelectorAll('#setMenu [data-setpage]').length), 13, 'Settings menu sections (1.1.48: + Juliet)');
    assert.equal(await p.evaluate(() => document.querySelector('#googleCard').classList.contains('hidden')), true, 'no section open on the menu');
    await p.click('[data-setpage="googleCard"]');
    await p.waitForSelector('#googleCard:not(.hidden)');
    assert.equal(await p.evaluate(() => document.querySelector('#simplesenderCard').classList.contains('hidden')), true, 'only Google open');
    assert.equal(await p.evaluate(() => document.querySelector('#setMenu').classList.contains('hidden')), true, 'menu closed in subpage');
    await p.waitForFunction(() => document.querySelector('#gPrivacy')?.textContent === 'https://msg.soft-tech.net/privacy');
    assert.match(await p.textContent('#gScopesConnect'), /auth\/calendar(\s|$)/);
    assert.match(await p.textContent('#gScopesConnect'), /youtube\.upload/);
    assert.doesNotMatch(await p.textContent('#gScopesConnect'), /gmail/);
    assert.equal(await p.textContent('#gHome'), 'https://msg.soft-tech.net/');
    assert.equal(await p.textContent('#gTerms'), 'https://msg.soft-tech.net/terms');
    assert.equal(await p.textContent('#gOrigin'), 'https://msg.soft-tech.net');
    assert.equal(await p.textContent('#gRedirect'), 'https://msg.soft-tech.net/oauth/google/callback');
    await p.click('[data-copy="gPrivacy"]');
    await p.waitForFunction(() => document.querySelector('[data-copy="gPrivacy"]').textContent.includes('Copied'));
    // back to menu, then SimpleSender subpage: only SimpleSender, complete environment
    await p.click('#setBack'); await p.waitForSelector('#setMenu:not(.hidden)');
    await p.click('[data-setpage="simplesenderCard"]');
    await p.waitForSelector('#simplesenderCard:not(.hidden)');
    assert.equal(await p.evaluate(() => document.querySelector('#googleCard').classList.contains('hidden')), true, 'only SimpleSender open');
    for (const sel of ['#ssEnabled', '#ssKey', '#ssSave', '#ssTest', '#ssNumbers', '#ssNumberPick', '#ssStatus',
      '#ssWebhookUrl', '#ssSecretBtn', '#ssStart', '#ssPerSeg', '#ssMms', '#ssSeeUsers', '#simplesenderCard [data-s="otp_source"]'])
      assert.ok(await p.$(sel), 'SimpleSender control ' + sel);
    assert.match(await p.textContent('#ssWebhookUrl'), /\/webhooks\/simplesender/);
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, 'no sideways scroll in subpage');
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally { await b.close(); }
});

test('Settings subpages: menu markup, no setting lost, SimpleSender credits per person work', async () => {
  const home = await (await fetch(base + '/')).text();
  assert.match(home, /id="setMenu"/); assert.match(home, /id="setBack"/);
  assert.equal((home.match(/data-setpage=/g) || []).length, 13, 'thirteen menu sections (1.1.48: + Juliet)');
  for (const id of ['accountsCard', 'brainCard', 'whatsappCard', 'simplesenderCard', 'emailCard', 'googleCard',
    'setForm', 'speedCard', 'updCard', 'usrcCard', 'adminPwCard', 'termsCard', 'activityCard'])
    assert.ok(home.includes(`id="${id}"`), id + ' still there');
  const controls = [...home.matchAll(/data-s="([a-z_]+)"/g)].map(m => m[1]);
  for (const k of ['create_account_enabled', 'new_accounts_approval', 'login_otp_enabled', 'login_password_enabled',
    'login_google_enabled', 'email_login_enabled', 'email_phone_verify_required', 'otp_source', 'admin_code_enabled',
    'vault_enabled', 'brain_key_policy', 'allow_own_ai_keys', 'whatsapp_connect_enabled', 'whatsapp_contact_icon',
    'google_connect_enabled', 'assistant_name', 'timezone', 'waiting_text', 'welcome_text', 'busy_text',
    'daily_limit', 'max_parallel', 'max_steps', 'tool_rounds', 'fast_chat', 'reactions', 'expired_text', 'model',
    'browser_enabled', 'browser_job_seconds', 'portal_enabled', 'update_notify', 'alert_webhook', 'connection_texts'])
    assert.ok(controls.includes(k), 'setting not lost: ' + k);
  assert.equal(controls.filter(k => k === 'otp_source').length, 1, 'OTP source once, in SimpleSender');
  const ss = home.slice(home.indexOf('id="simplesenderCard"'), home.indexOf('id="emailCard"'));
  for (const id of ['ssEnabled', 'ssKey', 'ssSave', 'ssTest', 'ssNumbers', 'ssNumberPick', 'ssNumber', 'ssStatus',
    'ssWebhookUrl', 'ssSecretBtn', 'ssStart', 'ssPerSeg', 'ssMms', 'ssCreditsSave', 'ssSeeUsers', 'ssPeople'])
    assert.ok(ss.includes(`id="${id}"`), 'SimpleSender environment: ' + id);
  assert.match(ss, /data-s="otp_source"/, 'OTP source choice inside SimpleSender');
  // per-person credits add/set (the API the subpage buttons call)
  const users = await import('../src/users.js');
  const u = users.approve(users.arrive({ phone: '+17185550955', name: 'Credit Person', text: 'hi' }).user.id, 'test');
  const added = await adm.post(`/api/users/${u.id}/credits`, { add: 50 });
  assert.equal(added.status, 200); assert.ok(added.data.balance >= 50);
  const set = await adm.post(`/api/users/${u.id}/credits`, { set: 7 });
  assert.equal(set.data.balance, 7);
  const list = (await adm.get('/api/users')).data.users.find(x => x.id === u.id);
  assert.equal(list.credits, 7, 'balance shows in the See users list source');
});

test('My stuff = assistant-made only; chat media playable inline', async () => {
  const users = await import('../src/users.js');
  const sites = await import('../src/sites.js');
  const portal = await import('../src/portal.js');
  const db2 = await import('../src/db.js');
  const u = users.approve(users.arrive({ phone: '+17185550956', name: 'Media Person', text: 'hi' }).user.id, 'test');
  const inVn = sites.saveMedia(Buffer.from('fake-mp3-in'), { userId: u.id, ext: 'mp3', name: 'my-voice-note.mp3', kind: 'audio', mime: 'audio/mpeg', direction: 'in' });
  const outAudio = sites.saveMedia(Buffer.from('fake-mp3-out'), { userId: u.id, ext: 'mp3', name: 'assistant-song.mp3', kind: 'audio', mime: 'audio/mpeg', direction: 'out' });
  const stuff = portal.myStuff(u.id);
  assert.ok(!stuff.media.some(m => m.name === 'my-voice-note.mp3'), 'incoming voice note not in My Stuff');
  assert.ok(stuff.media.some(m => m.name === 'assistant-song.mp3'), 'assistant-made audio in My Stuff');
  // chat: incoming message + assistant outbox row carrying the audio
  const chats = await import('../src/chats.js');
  const cid = chats.defaultChatId(u.id);
  const mid = Number(db2.run("INSERT INTO messages(user_id, role, text, ts, chat_id) VALUES(?,?,?,?,?)",
    u.id, 'user', '🎤 voice note', Date.now(), cid).lastInsertRowid);
  db2.run('UPDATE media SET message_id=? WHERE token=?', mid, inVn.token);
  db2.run("INSERT INTO outbox(user_id, to_phone, text, kind, status, created, media_url, chat_id) VALUES(?,?,?,?,?,?,?,?)",
    u.id, u.phone, 'Here is your song', 'reply', 'sent', Date.now() + 1000, outAudio.url, cid);
  const items = portal.chat(u.id);
  const mine = items.find(i => i.who === 'me' && i.media?.length);
  assert.ok(mine, 'incoming bubble carries media');
  assert.equal(mine.media[0].kind, 'audio');
  assert.match(mine.media[0].url, /my-voice-note\.mp3$/);
  const bot = items.find(i => i.who === 'bot' && i.media?.length);
  assert.ok(bot, 'assistant bubble carries media');
  assert.equal(bot.media[0].kind, 'audio');
  assert.match(bot.media[0].url, /assistant-song\.mp3$/);
  // the file itself serves inline as audio (playable), with range support
  const r = await fetch(base + bot.media[0].url);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /audio\/mpeg/);
  assert.equal(r.headers.get('content-disposition'), null, 'inline, not attachment');
  const ranged = await fetch(base + bot.media[0].url, { headers: { Range: 'bytes=0-3' } });
  assert.equal(ranged.status, 206);
  assert.equal((await ranged.arrayBuffer()).byteLength, 4);
  // me.js renders an inline audio player in bubbles
  const meJs = await (await fetch(base + '/me.js')).text();
  assert.match(meJs, /<audio class="chataudio" controls/);
  assert.match(meJs, /<video class="chatvideo" controls/);
});

test('real Chromium: chat audio element is playable inline in /me', { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 120000 }, async () => {
  const users = await import('../src/users.js');
  const sites = await import('../src/sites.js');
  const portal = await import('../src/portal.js');
  const db2 = await import('../src/db.js');
  const chats = await import('../src/chats.js');
  const u = users.approve(users.arrive({ phone: '+17185550957', name: 'Play Person', text: 'hi' }).user.id, 'test');
  // a real 1-second WAV the browser can actually decode
  const sr = 8000, n = sr, wav = Buffer.alloc(44 + n * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(n * 2, 40);
  const saved = sites.saveMedia(wav, { userId: u.id, ext: 'wav', name: 'assistant-voice.wav', kind: 'audio', mime: 'audio/wav', direction: 'out' });
  db2.run("INSERT INTO outbox(user_id, to_phone, text, kind, status, created, media_url, chat_id) VALUES(?,?,?,?,?,?,?,?)",
    u.id, u.phone, 'Listen to this', 'reply', 'sent', Date.now(), saved.url, chats.defaultChatId(u.id));
  const sess = portal.openSession(u, '127.0.0.1', 'test');
  const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await ctx.addCookies([{ name: 'msa_uid', value: sess.id, url: base }]);
    const p = await ctx.newPage();
    await p.goto(base + '/me');
    await p.waitForSelector('#chat audio.chataudio', { timeout: 15000 });
    const playable = await p.evaluate(async () => {
      const a = document.querySelector('#chat audio.chataudio');
      await new Promise((res, rej) => { a.onloadedmetadata = res; a.onerror = rej; setTimeout(res, 4000); if (a.readyState >= 1) res(); });
      return { controls: a.controls, duration: a.duration, readyState: a.readyState, src: a.getAttribute('src') };
    });
    assert.equal(playable.controls, true);
    assert.ok(playable.duration > 0.5, 'real duration decoded: ' + playable.duration);
    assert.match(playable.src, /assistant-voice\.wav$/);
    await ctx.close();
  } finally { await b.close(); }
});

test('attach + voice note from /me composer enter the incoming-media pipeline', async () => {
  const users = await import('../src/users.js');
  const portal = await import('../src/portal.js');
  const u = users.approve(users.arrive({ phone: '+17185550958', name: 'Attach Person', text: 'hi' }).user.id, 'test');
  const sess = portal.openSession(u, '127.0.0.1', 'test');
  const send = (body) => fetch(base + '/api/u/send', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'msa_uid=' + sess.id, 'X-CSRF-Token': sess.csrf },
    body: JSON.stringify(body) });
  const r1 = await send({ text: 'here is a file', media: [{ name: 'notes.txt', mime: 'text/plain',
    data: Buffer.from('hello attachment').toString('base64') }] });
  assert.equal(r1.status, 200);
  const r2 = await send({ text: '', media: [{ name: 'voice-note.webm', mime: 'audio/webm',
    data: Buffer.from('fake-webm-audio').toString('base64') }] });
  assert.equal(r2.status, 200, 'voice note alone sends');
  const items = portal.chat(u.id);
  const withFile = items.find(i => i.media?.some(m => m.name === 'notes.txt'));
  assert.ok(withFile, 'attached file on the chat bubble');
  const withVn = items.find(i => i.media?.some(m => m.name === 'voice-note.webm' && m.kind === 'audio'));
  assert.ok(withVn, 'voice note on the chat bubble as audio');
  const stuff = portal.myStuff(u.id);
  assert.ok(!stuff.media.some(m => m.name === 'notes.txt' || m.name === 'voice-note.webm'),
    'person-sent media is not My Stuff');
  const empty = await send({ text: '', media: [] });
  assert.equal(empty.status, 400);
});

test('real Chromium: attach a file + record with fake microphone; permission denied is plain', { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 120000 }, async () => {
  const users = await import('../src/users.js');
  const portal = await import('../src/portal.js');
  const u = users.approve(users.arrive({ phone: '+17185550959', name: 'Record Person', text: 'hi' }).user.id, 'test');
  const sess = portal.openSession(u, '127.0.0.1', 'test');
  const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const chromium = (pw.chromium ? pw : pw.default).chromium;
  const b = await chromium.launch({ executablePath: process.env.MSA_CHROMIUM,
    args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      permissions: ['microphone'] });
    await ctx.addCookies([{ name: 'msa_uid', value: sess.id, url: base }]);
    const p = await ctx.newPage();
    await p.goto(base + '/me');
    await p.waitForSelector('#attachBtn', { timeout: 15000 });
    // attach a file: chip shows, send puts it in the chat
    await p.setInputFiles('#attachInput', { name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('attached hello') });
    await p.waitForSelector('#attachBar .attachchip');
    assert.match(await p.textContent('#attachBar'), /hello\.txt/);
    await p.click('#sendBtn');
    await p.waitForFunction(() => document.querySelector('#chat')?.textContent.includes('hello.txt'), null, { timeout: 15000 });
    // record a voice note with the fake microphone
    await p.click('#micBtn');
    await p.waitForSelector('#recordBar:not(.hidden)', { timeout: 10000 });
    await p.waitForTimeout(1200);
    await p.click('#recordStop');
    await p.waitForSelector('#attachBar .attachchip audio', { timeout: 10000 });
    assert.match(await p.textContent('#attachBar'), /voice-note\./);
    await p.click('#sendBtn');
    await p.waitForFunction(() => document.querySelector('#chat audio.chataudio'), null, { timeout: 15000 });
    await ctx.close();
    // permission denied: plain words, no crash
    const ctx2 = await b.newContext({ viewport: { width: 390, height: 844 } });
    await ctx2.addCookies([{ name: 'msa_uid', value: sess.id, url: base }]);
    const p2 = await ctx2.newPage();
    await p2.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
    });
    await p2.goto(base + '/me');
    await p2.waitForSelector('#micBtn', { timeout: 15000 });
    await p2.click('#micBtn');
    await p2.waitForFunction(() => /Microphone permission was not given/.test(document.querySelector('#sendMsg')?.textContent || ''), null, { timeout: 10000 });
    await ctx2.close();
  } finally { await b.close(); }
});
