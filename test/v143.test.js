// 1.1.29: admin design polish. Settings is one calm column in drop-down order
// (the desktop two-column grid scrambled card order), the sticky section
// drop-down is a slim bar with short labels, broadcast / temporary PIN / terms
// editor are popups, and dashboard tiles open them directly. Behavior unchanged.
import { setupEnv, client, sleep } from './helpers.js';
const ADMIN = '+16465550143';
setupEnv('v143', { MSA_ADMIN_PHONE: ADMIN });
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
function approved(phone, name) { return users.approve(users.arrive({ phone, name, text: 'hi' }).user.id, 'test'); }
approved(ADMIN, 'Boss'); approved('+17185550143', 'Ay'); approved('+17185550144', 'Moshe');
auth.setPassword('admin-pass-143', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-143' });

test('markup: broadcast/temp/terms are popups; short drop-down labels; every control reachable', async () => {
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /id="bulkCard" class="modal hidden" role="dialog" aria-modal="true"/, 'broadcast is a popup');
  assert.match(html, /id="tempModal" class="modal hidden" role="dialog"/, 'temporary PIN is a popup');
  assert.match(html, /id="termsAdminModal" class="modal hidden" role="dialog"/, 'terms editor is a popup');
  assert.match(html, /id="tempOpen"/); assert.match(html, /id="termsOpen"/);
  // drop-down labels are short (no truncation on a phone); descriptions live on the cards
  for (const label of ['People &amp; accounts', 'Brain', 'WhatsApp', 'Google', 'Assistant', 'Updates', 'Admin password', 'Terms &amp; privacy', 'Activity'])
    assert.ok(html.includes('>' + label + '</option>'), 'short option: ' + label);
  assert.doesNotMatch(html, /People &amp; accounts — who can join/, 'long option labels are gone');
  for (const id of ['accountsCard', 'brainCard', 'whatsappCard', 'googleCard', 'setForm', 'speedCard', 'updCard', 'usrcCard',
    'adminPwCard', 'termsCard', 'activityCard', 'adminPhones', 'tempSet', 'tempPass', 'waEnabled', 'gSave',
    'saveSettings', 'termsPublish', 'termsText', 'privacyText', 'bulkText', 'bulkChannel', 'bulkPreview', 'bulkSend', 'bulkRecent'])
    assert.ok(html.includes(`id="${id}"`), id + ' still reachable');
  const css = await (await fetch(base + '/style.css')).text();
  assert.match(css, /\.setbar \{ position:sticky/);
  assert.match(css, /#v-settings:not\(\.hidden\) \{ display:block; \}/, 'settings is one column, order = drop-down order');
  assert.match(css, /label\.check input\[type=checkbox\]/, 'toggle switch rows');
});

const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
test('browser: dashboard order, broadcast popup send, temp + terms popups, sticky bar, no overflow',
  { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 180000 }, async () => {
    const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
    const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
    const errors = [];
    try {
      for (const [w, h, mobile] of [[1440, 1000, false], [360, 800, true]]) {
        const ctx = await b.newContext({ viewport: { width: w, height: h }, isMobile: mobile, hasTouch: mobile });
        const p = await ctx.newPage();
        p.on('pageerror', e => errors.push(e.message));
        p.on('dialog', d => d.accept());
        await p.goto(base + '/admin');
        await p.waitForSelector('#adminLogin:not(.hidden)');
        await p.click('#chooseAdmin');   // 1.1.30: choice first
        await p.fill('#lUser', 'admin'); await p.fill('#lPass', 'admin-pass-143');
        await p.click('#fPass button[type=submit]');
        await p.waitForSelector('#v-home:not(.hidden)');
        await p.waitForFunction(() => document.querySelector('#tilePeople').textContent.length > 0);
        // tiles come before the status cards
        const order = await p.evaluate(() => {
          const y = (sel) => document.querySelector(sel).getBoundingClientRect().top + window.scrollY;
          return { tiles: y('#dashTiles'), conn: y('#homeConn'), overflow: document.documentElement.scrollWidth - innerWidth };
        });
        assert.ok(order.tiles < order.conn, `${w}: dashboard tiles first`);
        assert.ok(order.overflow <= 0, `${w}: no sideways scrolling`);
        // broadcast popup: tile opens it, preview, send (fake/mock channel), result in popup
        const sentBefore = ch.sent.length;
        await p.evaluate(() => document.querySelector('[data-tile="alert"]').scrollIntoView({ block: 'center' }));
        await sleep(250);
        await p.click('[data-tile="alert"]');
        await p.waitForSelector('#bulkCard:not(.hidden)');
        await p.waitForFunction(() => document.activeElement && document.activeElement.id === 'bulkText');
        await p.fill('#bulkText', 'Hello everyone, update tonight.');
        await p.click('#bulkPreview');
        await p.waitForSelector('#bulkPreviewBox:not(.hidden)');
        const preview = await p.evaluate(() => document.querySelector('#bulkPreviewWords').textContent);
        assert.match(preview, /2 approved user/, 'preview count in popup: ' + preview);
        await p.click('#bulkSend');
        await p.waitForFunction(() => /Queued for 2/.test(document.querySelector('#bulkMsg').textContent), null, { timeout: 10000 });
        // 1.1.31: result pops up too — dismiss it
        await p.waitForSelector('#loginAlert:not(.hidden)');
        assert.match(await p.evaluate(() => document.querySelector('#loginAlertTitle').textContent), /queued/i);
        await p.click('#loginAlertOk');
        await sleep(600);
        assert.ok(ch.sent.slice(sentBefore).some(s => /Hello everyone/.test(s.text || '')), 'bulk text went out on the mock channel');
        await p.keyboard.press('Escape');
        await p.waitForFunction(() => document.querySelector('#bulkCard').classList.contains('hidden'));
        // temporary PIN popup from its tile
        await p.evaluate(() => window.scrollTo(0, 0));
        await p.click('[data-tile="temp"]');
        await p.waitForSelector('#tempModal:not(.hidden)');
        await p.fill('#tempPass', 'temp-pin-143');
        await p.click('#tempSet');
        await p.waitForFunction(() => /Set/.test(document.querySelector('#tempMsg').textContent));
        await p.click('#tempCancel');
        await p.waitForFunction(() => /Cancelled/.test(document.querySelector('#tempMsg').textContent));
        await p.click('#tempClose');
        await p.waitForFunction(() => document.querySelector('#tempModal').classList.contains('hidden'));
        // settings: menu order = drop-down order (1.1.41 subpages); open one, sticky bar while scrolled
        await p.click('#nav button[data-v="settings"]');
        await p.waitForSelector('#v-settings:not(.hidden)');
        await p.waitForSelector('#setMenu:not(.hidden)');
        const menuOrder = await p.evaluate(() => [...document.querySelectorAll('#setMenu [data-setpage]')].map(b => b.dataset.setpage));
        const dropOrder = await p.evaluate(() => [...document.querySelectorAll('#setJump option')].map(o => o.value));
        assert.deepEqual(menuOrder, dropOrder, `${w}: settings menu in drop-down order`);
        await p.click('[data-setpage="accountsCard"]');
        await p.waitForSelector('#accountsCard:not(.hidden)');
        await p.evaluate(() => window.scrollTo(0, 2600));
        await sleep(450);
        const bar = await p.evaluate(() => {
          const r = document.querySelector('.setbar').getBoundingClientRect();
          return { top: r.top, height: r.height, position: getComputedStyle(document.querySelector('.setbar')).position,
            overflow: document.documentElement.scrollWidth - innerWidth };
        });
        assert.equal(bar.position, 'sticky');
        assert.ok(bar.top >= 55 && bar.top < 100, `${w}: slim bar stays under header ` + JSON.stringify(bar));
        assert.ok(bar.height < 84, `${w}: bar is slim ` + JSON.stringify(bar));
        assert.ok(bar.overflow <= 0, `${w}: settings no sideways scrolling`);
        // terms editor popup from the card; toggle inside works
        await p.evaluate(() => { const s = document.querySelector('#setJump'); s.value = 'termsCard'; s.dispatchEvent(new Event('change', { bubbles: true })); });
        await p.waitForFunction(() => {
          const r = document.querySelector('#termsCard').getBoundingClientRect();
          return !document.querySelector('#termsCard').classList.contains('hidden') && r.top >= 100 && r.top < innerHeight;
        }, null, { timeout: 10000 });
        await p.click('#termsOpen');
        await p.waitForSelector('#termsAdminModal:not(.hidden)');
        const beforeChecked = await p.evaluate(() => document.querySelector('#termsReagree').checked);
        await p.evaluate(() => { const mb = document.querySelector('#termsAdminModal .modalbody'); mb.scrollTop = mb.scrollHeight; });
        await sleep(250);
        await p.evaluate(() => document.querySelector('#termsReagree').click());   // modal scrolled to it above; Playwright scroll-into-view fights the inner modal scroll
        assert.notEqual(await p.evaluate(() => document.querySelector('#termsReagree').checked), beforeChecked, 'terms toggle works in popup');
        await p.evaluate(() => document.querySelector('#termsCancel').click());
        await p.waitForFunction(() => document.querySelector('#termsAdminModal').classList.contains('hidden'));
        await ctx.close();
      }
      assert.deepEqual(errors, []);
    } finally { await b.close(); }
  });
