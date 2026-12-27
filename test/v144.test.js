// 1.1.30: designed drop-downs everywhere, designed incorrect-PIN popup, /admin
// choice-first (Admin OR User, one form at a time), and the WhatsApp live fix:
// real Meta shapes ({messages:[{from,id,type,text:{body}}]}, send {to,type,text:{body}},
// media upload-then-reference, status {message_id,status:'read'}). FLS's first real
// token did not respond because the old parser dropped every real message silently.
import { setupEnv, until, sleep, client } from './helpers.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---- fake WhatsApp agent API, REAL shapes only ----
const agents = new Map();
const agentOf = (tok) => {
  if (!agents.has(tok)) agents.set(tok, { seq: 0, messages: [], sent: [], statuses: [], uploads: [], polls: [] });
  return agents.get(tok);
};
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!tok || tok.startsWith('bad-token')) return json(401, { error: { message: 'Invalid OAuth access token', code: 190 } });
  const a = agentOf(tok);
  const body = await new Promise(r => { let d = ''; req.on('data', c => d += c); req.on('end', () => r(d)); });
  let b = {}; try { b = body ? JSON.parse(body) : {}; } catch {}
  if (req.method === 'GET' && url.pathname === '/agent/v1/updates') {
    a.polls.push(url.searchParams.get('offset'));
    const off = Number(url.searchParams.get('offset') || 0);
    const fresh = a.messages.filter(u => u.seq > off);
    if (!fresh.length) { res.writeHead(204); return res.end(); }
    return json(200, { object: 'whatsapp_business_account', entry: [{ id: '999', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: '1' }, contacts: [{ wa_id: 'user:50972923564215' }], messages: fresh.map(u => u.obj), statuses: [] } }] }], next_offset: fresh[fresh.length - 1].seq });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/media') {
    a.uploads.push(body);
    if (!/messaging_product/.test(body)) return json(400, { error: { message: 'messaging_product missing', code: 131009 } });
    return json(200, { id: 'media-up-1' });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/messages') {
    // 1.1.31 LIVE EVIDENCE: real Meta refuses sends without messaging_product (400, code 131009)
    if (b.messaging_product !== 'whatsapp')
      return json(400, { error: { message: "Your request has violated JSON schema constraint 'required' for the JSON field 'messaging_product', please check the JSON schema", code: 131009 } });
    // 1.1.32 LIVE EVIDENCE #2: 'to' is required on EVERY send too (same 131009)
    if (!b.to)
      return json(400, { error: { message: "Your request has violated JSON schema constraint 'required' for the JSON field 'to', please check the JSON schema", code: 131009 } });
    // 1.1.33 LIVE EVIDENCE #3: 'to' must be "<type>:<int id>" (agent|user) — bare phone refused
    if (!/^(agent|user):\d+$/.test(String(b.to)))
      return json(400, { error: { message: 'Invalid participant format; expected "<type>:<int id>", where type = agent|user', code: 131009 } });
    if (b.to !== 'user:50972923564215')
      return json(400, { error: { message: 'Invalid participant: not the creator of this agent', code: 131009 } });
    if (b.type === 'text' && !(b.text && typeof b.text.body === 'string'))
      return json(400, { error: { message: 'text.body missing', code: 131009 } });
    if (a.delayMs) await new Promise(r => setTimeout(r, a.delayMs));
    if (a.failSend) return json(400, { error: { message: a.failSend, code: 131009 } });
    a.sent.push(b);
    return json(200, { messages: [{ id: 'wamid.out' + a.sent.length }], contacts: [{ wa_id: 'user:50972923564215' }] });
  }
  if (req.method === 'POST' && url.pathname === '/agent/v1/statuses') {
    if (b.messaging_product !== 'whatsapp')
      return json(400, { error: { message: "Your request has violated JSON schema constraint 'required' for the JSON field 'messaging_product'", code: 131009 } });
    a.statuses.push(b); return json(200, { success: true }); }
  return json(404, { error: { message: 'unknown path ' + url.pathname, code: 100 } });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const pushReal = (tok, obj) => { const a = agentOf(tok); a.messages.push({ seq: ++a.seq, obj }); };

const ADMIN = '+16465550144';
setupEnv('v144', { MSA_MOCK_MODULE: path.join(HERE, 'mock-model.js'), MSA_ADMIN_PHONE: ADMIN,
  MSA_WHATSAPP_BASE: `http://127.0.0.1:${stub.address().port}/agent/v1`,
  MSA_WHATSAPP_POLL_SECONDS: '1', MSA_WHATSAPP_POLL_GAP_MS: '20', MSA_WHATSAPP_BACKOFF_MS: '50' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const WA = await import('../src/whatsapp.js');
const db = await import('../src/db.js');
const { approveAndWelcome } = await import('../src/router.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); stub.close(); });
const A = '+17185550444';
auth.setPassword('admin-pass-144', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-144' });

test('parseUpdate: real Meta shapes (the 1.1.29 silent-drop root cause)', () => {
  const t = WA.parseUpdate({ from: 'user:50972923564215', id: 'wamid.1', timestamp: '1760000000', type: 'text', text: { body: 'hi there' } });
  assert.equal(t.text, 'hi there'); assert.equal(t.from, 'user:50972923564215'); assert.equal(t.id, 'wamid.1');
  const img = WA.parseUpdate({ from: 'user:1', id: 'wamid.2', type: 'image', image: { id: 'm9', mime_type: 'image/jpeg', caption: 'look' } });
  assert.equal(img.mediaId, 'm9'); assert.equal(img.text, 'look'); assert.equal(img.mime, 'image/jpeg');
  const vn = WA.parseUpdate({ from: 'user:1', id: 'wamid.3', type: 'audio', audio: { id: 'm10', mime_type: 'audio/ogg', voice: true } });
  assert.equal(vn.mediaId, 'm10');
  assert.equal(WA.parseUpdate({ id: 'wamid.4', status: 'delivered', recipient_id: 'user:1' }), null, 'receipts are not messages');
  assert.equal(WA.parseUpdate({ type: 'reaction', reaction: { message_id: 'wamid.1', emoji: '👍' } }), null);
});

test('WhatsApp real-shape round trip: hi before connect is answered, reply shape + read tick correct', async () => {
  ch.inject({ phone: A, text: 'hi' });
  const ua = await until(() => users.userByPhone(A));
  approveAndWelcome(ua.id);
  // sign in as A
  db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
  const c = client(base);
  const before = ch.sent.length;
  await c.post('/api/u/login/code', { phone: A, via: 'text' });
  const t = await until(() => ch.sent.slice(before).find(s => /web chat code is \d{6}/.test(s.text || '')), 5000, 'PIN');
  await c.post('/api/u/login/verify', { phone: A, code: /(\d{6})/.exec(t.text)[1] });
  const TOK = 'wa-real-token-144';
  // FLS's exact case: he said hi in the agent chat, then/while connecting — retained message must be answered
  pushReal(TOK, { from: 'user:50972923564215', id: 'wamid.hi1', timestamp: String(Math.floor(Date.now() / 1000)),
    type: 'text', text: { body: 'hello whatsapp' } });
  const r = await c.post('/api/u/whatsapp', { token: '  ' + TOK + '\n' });   // pasted whitespace tolerated
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(agentOf(TOK).sent.some(s => s.type === 'text' && /Connected/.test(s.text.body)), 'confirmation message sent on token save');
  assert.equal(r.data.whatsapp.test.ok, true, 'test result shown plainly');
  const sent = await until(() => agentOf(TOK).sent.find(s => s.type === 'text' && /echo:/.test(s.text.body)), 8000, 'WhatsApp reply');
  assert.equal(sent.text.body, 'echo: hello whatsapp');
  assert.equal(sent.to, 'user:50972923564215', 'reply addressed to the creator id Meta gave us');
  assert.equal(sent.messaging_product, 'whatsapp', '1.1.31: messaging_product on every send (live 131009)');
  assert.ok(agentOf(TOK).sent.every(x => x.messaging_product === 'whatsapp'), 'confirmation + reply both carry it');
  assert.ok(agentOf(TOK).sent.every(x => !!x.to), '1.1.32: every send carries to (live 131009 #2)');
  assert.ok(agentOf(TOK).statuses.some(s => s.message_id === 'wamid.hi1' && s.status === 'read'), 'read tick, real shape');
  const st = (await c.get('/api/u/whatsapp')).data.whatsapp;
  assert.equal(st.state, 'connected');
  assert.ok(st.last_message_at, 'last message time visible on the account page');
  assert.ok(st.last_poll_at && st.last_sent_at, 'last poll/send visible');
  assert.ok(!JSON.stringify(st).includes(TOK));
  const audit = db.all('SELECT action FROM audit').map(x => x.action).join('\n');
  assert.match(audit, /whatsapp\.message_received/, 'Activity shows the message arrived');
  // media send = upload first, then reference by id
  const pic = path.join(fs.mkdtempSync(path.join(HERE, '.tmp-wa-')), 'pic.png');
  fs.writeFileSync(pic, Buffer.from([137, 80, 78, 71]));
  await WA.sendMedia(ua.id, pic, 'pic.png', 'a picture');
  const mediaSend = agentOf(TOK).sent.find(s => s.type === 'image' && s.image?.caption === 'a picture');   // 1.1.40: contact icon precedes
  assert.equal(mediaSend.image.id, 'media-up-1');
  assert.equal(mediaSend.image.caption, 'a picture');
  assert.ok(agentOf(TOK).uploads.length >= 1, 'bytes were uploaded to /media first');
  fs.rmSync(path.dirname(pic), { recursive: true, force: true });
});

test('WhatsApp test button dedupes Connected hi (1.1.37); bad token refused plainly', async () => {
  const c = client(base);
  db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
  const before = ch.sent.length;
  await c.post('/api/u/login/code', { phone: A, via: 'text' });
  const t = await until(() => ch.sent.slice(before).find(s => /web chat code is \d{6}/.test(s.text || '')), 5000, 'PIN');
  await c.post('/api/u/login/verify', { phone: A, code: /(\d{6})/.exec(t.text)[1] });
  const TOK = 'wa-real-token-144';
  const n0 = agentOf(TOK).sent.filter(s => /Connected/.test(s.text?.body || '')).length;
  const r = await c.post('/api/u/whatsapp/test');
  assert.equal(r.data.whatsapp.test.ok, true);
  assert.equal(agentOf(TOK).sent.filter(s => /Connected/.test(s.text?.body || '')).length, n0, '1.1.37: Connected hi once per connect — test does not re-send');
  const bad = await c.post('/api/u/whatsapp', { token: 'bad-token-144' });
  assert.equal(bad.data.whatsapp.test.ok, false);
  assert.match(bad.data.whatsapp.test.error, /refused the token \(401\)/);
  assert.equal(bad.data.whatsapp.state, 'error');
  const audit = db.all('SELECT action FROM audit').map(x => x.action).join('\n');
  assert.match(audit, /whatsapp\.test_ok/); assert.match(audit, /whatsapp\.test_failed/);
});

test('admin PIN toggle: off hides + refuses, on restores', async () => {
  await adm.post('/api/settings', { admin_code_enabled: '0' });
  const methods = (await client(base).get('/api/u/me')).data.login;
  assert.equal(methods.admin_code, false, 'login page told not to show Get text message');
  const refused = await client(base).post('/api/login/code', { phone: ADMIN });
  assert.equal(refused.status, 403);
  await adm.post('/api/settings', { admin_code_enabled: '1' });
  assert.equal((await client(base).get('/api/u/me')).data.login.admin_code, true);
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /data-s="admin_code_enabled"/);
  assert.match(html, /Admin sign-in by texted 6-digit PIN/);
  assert.match(html, /id="adminCodeLink"/); assert.match(html, /id="adminPinModal"/);
});

test('markup: custom drop-downs, designed error popup, /admin choice first', async () => {
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /dropdown\.js/, 'designed drop-down component loaded');
  assert.match(html, /id="adminChoice"/);
  assert.match(html, /id="chooseAdmin"/); assert.match(html, /id="chooseUser"/);
  assert.match(html, /Get text message/, 'texted-PIN option explains itself');
  assert.match(html, /id="loginAlertTitle"/); assert.match(html, /Try again/);
  const me = await (await fetch(base + '/me')).text();
  assert.match(me, /dropdown\.js/); assert.match(me, /id="loginAlertTitle"/);
  const css = await (await fetch(base + '/style.css')).text();
  assert.match(css, /\.dd-list/); assert.match(css, /\.dd-item\.on/); assert.match(css, /\.loginalerticon/);
});

const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
test('browser: /admin choice, error popup design, custom drop-down open/select/keyboard',
  { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 180000 }, async () => {
    const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
    const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
    const errors = [];
    const shots = path.join(HERE, '..', '..', '..', 'screenshots-1.1.30');
    fs.mkdirSync(shots, { recursive: true });
    try {
      for (const [w, h, mobile, tag] of [[1440, 1000, false, 'desktop'], [360, 800, true, 'mobile']]) {
        const ctx = await b.newContext({ viewport: { width: w, height: h }, isMobile: mobile, hasTouch: mobile });
        const p = await ctx.newPage();
        p.on('pageerror', e => errors.push(e.message));
        // /admin: choice first, neither form visible until chosen
        await p.goto(base + '/admin');
        await p.waitForSelector('#adminChoice:not(.hidden)');
        assert.equal(await p.evaluate(() => document.querySelector('#adminAsAdmin').classList.contains('hidden')), true);
        assert.equal(await p.evaluate(() => document.querySelector('#adminAsUser').classList.contains('hidden')), true);
        await p.screenshot({ path: path.join(shots, tag + '-admin-choice.png') });
        // wrong admin password -> designed popup, fully on screen
        await p.click('#chooseAdmin');
        await p.waitForSelector('#adminAsAdmin:not(.hidden)');
        assert.equal(await p.evaluate(() => document.querySelector('#adminAsUser').classList.contains('hidden')), true, 'only one form at a time');
        await p.fill('#lPass', 'wrong-pass');
        await p.click('#fPass button[type=submit]');
        await p.waitForSelector('#loginAlert:not(.hidden)');
        const alert = await p.evaluate(() => {
          const r = document.querySelector('.loginalertbody').getBoundingClientRect();
          return { title: document.querySelector('#loginAlertTitle').textContent,
            text: document.querySelector('#loginAlertText').textContent,
            onScreen: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth };
        });
        assert.equal(alert.title, 'Incorrect password');
        assert.match(alert.text, /Incorrect username or password/);
        assert.equal(alert.onScreen, true, tag + ': error popup fully on screen');
        await p.screenshot({ path: path.join(shots, tag + '-incorrect-password.png') });
        await p.click('#loginAlertOk');
        // back to choice, then admin sign-in works
        await p.click('#adminAsAdmin [data-admin-choice-back]');
        await p.waitForSelector('#adminChoice:not(.hidden)');
        await p.click('#chooseAdmin');
        await p.fill('#lPass', 'admin-pass-144');
        await p.click('#fPass button[type=submit]');
        await p.waitForSelector('#v-home:not(.hidden)');
        // settings: menu first (1.1.41); open a subpage, custom drop-down in the sticky bar switches section
        await p.click('#nav button[data-v="settings"]');
        await p.waitForSelector('#v-settings:not(.hidden)');
        await p.waitForSelector('#setMenu:not(.hidden)');
        await p.click('[data-setpage="accountsCard"]');
        await p.waitForSelector('#accountsCard:not(.hidden)');
        await p.waitForSelector('.setbar .dd-btn');
        const nativeHidden = await p.evaluate(() => {
          const s = document.querySelector('#setJump');
          return getComputedStyle(s).opacity === '0' && !!document.querySelector('.setbar .dd-btn .dd-value');
        });
        assert.equal(nativeHidden, true, 'native select replaced by designed drop-down');
        await p.click('.setbar .dd-btn');
        await p.waitForSelector('.dd-list:not(.hidden) .dd-item');
        await p.screenshot({ path: path.join(shots, tag + '-dropdown-open.png') });
        await p.evaluate(() => [...document.querySelectorAll('.dd-item')].find(i => i.dataset.value === 'brainCard').click());
        await p.waitForFunction(() => document.querySelector('#setJump').value === 'brainCard');
        await p.waitForFunction(() => {
          const r = document.querySelector('#brainCard').getBoundingClientRect();
          return !document.querySelector('#brainCard').classList.contains('hidden')
            && document.querySelector('#accountsCard').classList.contains('hidden')
            && r.top >= 100 && r.top < innerHeight;
        }, null, { timeout: 10000 });
        assert.equal(await p.evaluate(() => document.querySelector('.dd-list').classList.contains('hidden')), true, 'list closes after pick');
        // keyboard: focus button, ArrowDown opens, Escape closes
        await p.evaluate(() => window.scrollTo(0, 0));
        await p.focus('.setbar .dd-btn');
        await p.keyboard.press('ArrowDown');
        await p.waitForSelector('.dd-list:not(.hidden)');
        await p.keyboard.press('Escape');
        await p.waitForFunction(() => document.querySelector('.dd-list').classList.contains('hidden'));
        // broadcast popup drop-down (inside a modal) opens and selects
        await p.evaluate(() => window.scrollTo(0, 0)); await sleep(250);
        await p.waitForFunction(() => {
          const btn = document.querySelector('#nav button[data-v="home"]');
          const r = btn.getBoundingClientRect();
          const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return el && btn.contains(el);
        }, null, { timeout: 10000 });
        await p.evaluate(() => document.querySelector('#nav button[data-v="home"]').click());   // hit-test above proves it is tappable; Playwright scroll-into-view fights the fixed nav
        await p.waitForSelector('#v-home:not(.hidden)');
        await p.evaluate(() => document.querySelector('[data-tile="alert"]').scrollIntoView({ block: 'center' }));
        await sleep(250);
        await p.click('[data-tile="alert"]');
        await p.waitForSelector('#bulkCard:not(.hidden)');
        await p.click('#bulkCard .dd-btn');
        await p.waitForSelector('.dd-list:not(.hidden) .dd-item');
        const overflow = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(overflow <= 0, tag + ': no sideways scrolling with drop-down open');
        await p.keyboard.press('Escape');
        await p.keyboard.press('Escape');
        await ctx.close();
      }
      assert.deepEqual(errors, []);
    } finally { await b.close(); }
  });

// 1.1.31 (FLS): "when I press test connection nothing happened" — pressing it must
// immediately show it is working, then pop the result up. Mobile card: full-width buttons.
test('browser: WhatsApp Test connection shows working state, then result popup (ok + failure); mobile card',
  { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 180000 }, async () => {
    // reconnect the good token (the bad-token test replaced it)
    const c = client(base);
    db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
    const before = ch.sent.length;
    await c.post('/api/u/login/code', { phone: A, via: 'text' });
    const t = await until(() => ch.sent.slice(before).find(s => /web chat code is \d{6}/.test(s.text || '')), 5000, 'PIN');
    await c.post('/api/u/login/verify', { phone: A, code: /(\d{6})/.exec(t.text)[1] });
    const TOK = 'wa-real-token-144';
    assert.equal((await c.post('/api/u/whatsapp', { token: TOK })).data.whatsapp.test.ok, true);

    const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
    const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
    const shots = path.join(HERE, '..', '..', '..', 'screenshots-1.1.31');
    fs.mkdirSync(shots, { recursive: true });
    try {
      const ctx = await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
      const p = await ctx.newPage();
      const errors = []; p.on('pageerror', e => errors.push(e.message));
      await p.goto(base + '/me');
      await p.waitForSelector('#lPhone');
      db.run('DELETE FROM user_codes'); db.run("DELETE FROM attempts WHERE kind LIKE 'u%'");
      const before2 = ch.sent.length;
      await p.fill('#lPhone', A);
      await p.click('#fPhone button[type=submit]');
      // WhatsApp is connected, so login offers WhatsApp-or-text first — pick text
      await p.waitForSelector('#pinChoose:not(.hidden)', { timeout: 8000 }).catch(() => {});
      if (await p.evaluate(() => !document.querySelector('#pinChoose').classList.contains('hidden')))
        await p.click('#pinChooseBtns button[data-otp-channel="text"]'); // 1.1.49 dynamic picker
      const t2 = await until(() => ch.sent.slice(before2).find(s => /web chat code is \d{6}/.test(s.text || '')), 8000, 'PIN2');
      await p.waitForSelector('#fCode:not(.hidden)');
      await p.fill('#lCode', /(\d{6})/.exec(t2.text)[1]);
      await p.click('#fCode button[type=submit]');
      await p.waitForSelector('#app:not(.hidden)');
      // terms popup may show on login — agree if present
      if (await p.evaluate(() => { const n = document.querySelector('#termsModal'); return n && !n.classList.contains('hidden'); }))
        await p.click('#termsAgree');
      await p.click('#meNav button[data-v="accounts"]');
      await p.waitForSelector('#waCard');
      await p.waitForFunction(() => !document.querySelector('#waTest').classList.contains('hidden'));
      await p.evaluate(() => document.querySelector('#waCard').scrollIntoView());
      await sleep(300);
      const layout = await p.evaluate(() => {
        const card = document.querySelector('#waCard').getBoundingClientRect();
        const btn = document.querySelector('#waTest').getBoundingClientRect();
        return { overflow: document.documentElement.scrollWidth - innerWidth,
          btnFullWidth: btn.width > card.width * 0.8, btnTall: btn.height >= 44 };
      });
      assert.ok(layout.overflow <= 0, 'no sideways scrolling on mobile');
      assert.equal(layout.btnFullWidth, true, 'Test connection full-width on mobile');
      assert.equal(layout.btnTall, true, 'Test connection tappable height');
      await p.screenshot({ path: path.join(shots, 'mobile-whatsapp-card.png') });

      // slow Meta: working state must be visible right after the press
      agentOf(TOK).delayMs = 900;
      await p.click('#waTest');
      await p.waitForFunction(() => {
        const btn = document.querySelector('#waTest');
        return btn.disabled && btn.classList.contains('busy') && /Testing/.test(btn.textContent);
      }, null, { timeout: 3000 });
      await p.screenshot({ path: path.join(shots, 'mobile-whatsapp-testing.png') });
      await p.waitForSelector('#loginAlert:not(.hidden)', { timeout: 10000 });
      let pop = await p.evaluate(() => ({ title: document.querySelector('#loginAlertTitle').textContent,
        text: document.querySelector('#loginAlertText').textContent }));
      assert.match(pop.title, /Connected/);
      assert.match(pop.text, /Connected/);
      await p.screenshot({ path: path.join(shots, 'mobile-whatsapp-connected-popup.png') });
      await p.click('#loginAlertOk');
      agentOf(TOK).delayMs = 0;

      // Meta refuses: popup shows the FULL plain reason, not truncated
      // (1.1.37 hi dedupe: clear the once-per-connect flag so this press attempts the send)
      db.run('UPDATE users SET whatsapp_hi_sent_at=NULL WHERE phone=?', A);
      agentOf(TOK).failSend = "Your request has violated JSON schema constraint 'required' for the JSON field 'messaging_product', please check the JSON schema";
      await p.click('#waTest');
      await p.waitForSelector('#loginAlert:not(.hidden)', { timeout: 10000 });
      pop = await p.evaluate(() => ({ title: document.querySelector('#loginAlertTitle').textContent,
        text: document.querySelector('#loginAlertText').textContent }));
      assert.match(pop.title, /failed/i);
      assert.match(pop.text, /messaging_product/, 'full reason in the popup');
      assert.match(pop.text, /please check the JSON schema/, 'reason not truncated');
      await p.screenshot({ path: path.join(shots, 'mobile-whatsapp-failed-popup.png') });
      await p.click('#loginAlertOk');
      agentOf(TOK).failSend = null;
      assert.deepEqual(errors, []);
      await ctx.close();
    } finally { await b.close(); }
  });
