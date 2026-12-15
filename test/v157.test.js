// 1.1.43: Google domain verification HTML support (FLS 2026-12-15:
// "How do I add the html for Google verification?"). Google proves domain
// ownership via an HTML file google<hash>.html at the root with exact
// content, or a google-site-verification meta tag on the homepage (or DNS
// TXT in Cloudflare). Admin pastes what Google gave him in Settings ->
// Google; the server serves it without login. Removable, audited.
import { setupEnv, client } from './helpers.js';
import fs from 'node:fs';
setupEnv('v157', { MSA_PUBLIC_URL: 'https://msg.soft-tech.net', MSA_ADMIN_PHONE: '+16465550157' });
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
auth.setPassword('admin-pass-157', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-157' });

test('HTML file: saved by admin, served exact at root without login', async () => {
  const name = 'googlea1b2c3d4e5.html';
  const content = 'google-site-verification: googlea1b2c3d4e5.html';
  const r = await adm.post('/api/integrations/google/verification', { file_name: name, file_content: content });
  assert.equal(r.status, 200);
  assert.equal(r.data.domain_verification.file_name, name);
  assert.equal(r.data.domain_verification.file_url, 'https://msg.soft-tech.net/' + name, 'test URL shown');
  assert.equal(r.data.google.domain_verification.file_name, name, 'setup answer carries it too');
  const f = await fetch(base + '/' + name);   // no cookie: Google fetches it
  assert.equal(f.status, 200);
  assert.match(f.headers.get('content-type'), /text\/html/);
  assert.equal(await f.text(), content, 'exact content, nothing added');
  const head = await fetch(base + '/' + name, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  // audit line exists, code content not needed in it
  const act = db.all("SELECT * FROM audit WHERE action='google.domain_verification'");
  assert.ok(act.length >= 1); assert.match(act[act.length - 1].detail, /googlea1b2c3d4e5\.html/);
});

test('file name alone fills the standard content; full address paste is trimmed', async () => {
  const r = await adm.post('/api/integrations/google/verification',
    { file_name: 'https://msg.soft-tech.net/googlezz99.html', file_content: '' });
  assert.equal(r.status, 200);
  assert.equal(r.data.domain_verification.file_name, 'googlezz99.html');
  assert.equal(await (await fetch(base + '/googlezz99.html')).text(),
    'google-site-verification: googlezz99.html');
  const old = await fetch(base + '/googlea1b2c3d4e5.html');
  assert.equal(old.status, 404, 'replaced file no longer served');
});

test('invalid filename / content refused, nothing changes', async () => {
  for (const bad of [
    { file_name: 'verify.html', file_content: 'x' },
    { file_name: 'googlea1.html', file_content: 'google-site-verification: googleOTHER.html' },
    { file_name: 'googlea1.php', file_content: 'x' },
    { file_name: 'googlea1.html', file_content: '<script>alert(1)</script>' },
    { file_name: '', file_content: 'no file name here' },
  ]) {
    const r = await adm.post('/api/integrations/google/verification', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.match(r.data.error, /Nothing was saved/);
  }
  assert.equal((await fetch(base + '/googlezz99.html')).status, 200, 'previous verification untouched');
});

test('meta tag: whole tag or bare code, present on homepage head', async () => {
  const code = 'AbC123_xYz-456defGHIjklMNOpqrSTUvwxYZ0123456789';
  let r = await adm.post('/api/integrations/google/verification',
    { meta: `<meta name="google-site-verification" content="${code}">` });
  assert.equal(r.status, 200);
  assert.equal(r.data.domain_verification.meta_code, code, 'code extracted from the whole tag');
  assert.equal(r.data.domain_verification.meta_tag,
    `<meta name="google-site-verification" content="${code}">`);
  let home = await (await fetch(base + '/')).text();   // no login
  assert.match(home, new RegExp(`<meta name="google-site-verification" content="${code}">`));
  assert.ok(home.indexOf('google-site-verification') < home.indexOf('</head>'), 'in the head');
  // bare code works too, and the file saved earlier is untouched (partial save)
  r = await adm.post('/api/integrations/google/verification', { meta: 'bareCode_123-ABC' });
  assert.equal(r.data.domain_verification.meta_code, 'bareCode_123-ABC');
  assert.equal(r.data.domain_verification.file_name, 'googlezz99.html', 'meta-only save keeps the file');
  home = await (await fetch(base + '/')).text();
  assert.match(home, /content="bareCode_123-ABC"/);
  assert.doesNotMatch(home, new RegExp(code));
  const bad = await adm.post('/api/integrations/google/verification', { meta: 'not a code!!' });
  assert.equal(bad.status, 400);
});

test('removal: file 404s and meta leaves the homepage', async () => {
  const r = await adm.post('/api/integrations/google/verification', { file_name: '', file_content: '', meta: '' });
  assert.equal(r.status, 200);
  assert.equal(r.data.domain_verification.file_name, '');
  assert.equal(r.data.domain_verification.meta_code, '');
  assert.equal((await fetch(base + '/googlezz99.html')).status, 404);
  const home = await (await fetch(base + '/')).text();
  assert.doesNotMatch(home, /<meta name="google-site-verification"/);
  // admin card is in the page with plain steps + DNS alternative
  for (const id of ['gVerifyName', 'gVerifyContent', 'gVerifyMeta', 'gVerifySave', 'gVerifyRemove', 'gVerifyState', 'gVerifyUrl'])
    assert.match(home, new RegExp(`id="${id}"`), id);
  assert.match(home, /Google domain verification/);
  assert.match(home, /Cloudflare/, 'DNS TXT alternative named');
  assert.match(home, /press <b>Verify<\/b> in Google/);
});

test('real Chromium: admin Google subpage verification card saves with popup', { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 120000 }, async () => {
  const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
  const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(String(e)));
    await p.goto(base + '/admin');
    await p.waitForSelector('#login:not(.hidden)');
    await p.click('#chooseAdmin');
    await p.fill('#lUser', 'admin'); await p.fill('#lPass', 'admin-pass-157');
    await p.click('#fPass button[type=submit]');
    await p.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
    await p.evaluate(() => { document.querySelector('[data-tile="google"]').click(); });
    await p.waitForSelector('#googleCard:not(.hidden)', { timeout: 10000 });
    await p.fill('#gVerifyName', 'googlephone123.html');
    await p.fill('#gVerifyContent', 'google-site-verification: googlephone123.html');
    await p.fill('#gVerifyMeta', '<meta name="google-site-verification" content="phoneMetaCode_123-ABC">');
    await p.click('#gVerifySave');
    await p.waitForSelector('#loginAlert:not(.hidden)', { timeout: 10000 });
    const popup = await p.textContent('#loginAlertText');
    assert.match(popup, /googlephone123\.html/);
    assert.match(popup, /press Verify/);
    await p.click('#loginAlertOk');
    assert.match(await p.textContent('#gVerifyState'), /HTML file saved/);
    assert.match(await p.textContent('#gVerifyUrl'), /msg\.soft-tech\.net\/googlephone123\.html/);
    assert.deepEqual(errors, []);
    // and Google's fetch (no login) sees both
    assert.equal(await (await fetch(base + '/googlephone123.html')).text(),
      'google-site-verification: googlephone123.html');
    assert.match(await (await fetch(base + '/')).text(), /content="phoneMetaCode_123-ABC"/);
  } finally { await b.close(); }
});
