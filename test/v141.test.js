// 1.1.27: empty-chat greeting bug fix (shown once, never repeated by polling),
// multiple chats per person (default = text & WhatsApp, changeable, AI tools too),
// My stuff (own media + sites/projects only), detailed analytics (active users
// today / 7 / 30 days etc.), and the admin Settings top navigation redesign.
// Live WhatsApp/Google routes remain untested live, as before.
import { setupEnv, until, client, sleep } from './helpers.js';
setupEnv('v141');
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const db = await import('../src/db.js');
const auth = await import('../src/adminauth.js');
const users = await import('../src/users.js');
const router = await import('../src/router.js');
const portal = await import('../src/portal.js');
const chats = await import('../src/chats.js');
const analytics = await import('../src/analytics.js');
const sites = await import('../src/sites.js');
const { execTool } = await import('../src/tools/index.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
const base = `http://127.0.0.1:${app.port}`;
test.after(async () => { await app.stop(); });
function approved(phone, name) { return users.approve(users.arrive({ phone, name, text: 'hi' }).user.id, 'test'); }
const ua = approved('+17185550701', 'Ay');
const ub = approved('+17185550702', 'Bee');
auth.setPassword('admin-pass-141', 'admin');
const adm = client(base);
await adm.post('/api/login/password', { username: 'admin', password: 'admin-pass-141' });

// a signed-in user client (own cookie + CSRF, like the /me page)
async function userClient(u) {
  const s = portal.openSession(u, '127.0.0.1', 'test');
  const c = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Cookie: 'msa_uid=' + s.id, 'X-CSRF-Token': s.csrf }, body: body ? JSON.stringify(body) : undefined });
    const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
    return { status: r.status, data };
  };
  c.get = (p) => c('GET', p); c.post = (p, b = {}) => c('POST', p, b);
  return c;
}
const uc = await userClient(ua);

test('existing history is the first/default chat; nothing lost', () => {
  users.addMessage(ua.id, 'user', 'old question');
  users.addMessage(ua.id, 'assistant', 'old answer');
  const list = chats.listChats(ua.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].is_default, true);
  assert.equal(list[0].title, 'Main chat');
  assert.deepEqual(users.history(ua.id, 10).map(m => m.text), ['old question', 'old answer']);
  assert.deepEqual(portal.chat(ua.id).map(m => m.text), ['old question', 'old answer']);
});

test('multiple chats: create, switch, rename, default change, delete — histories stay apart', async () => {
  const created = await uc.post('/api/u/chats', { title: 'Trip' });
  assert.equal(created.status, 200);
  const trip = created.data.chat;
  assert.equal(trip.is_default, false);
  users.addMessage(ua.id, 'user', 'trip question', null, trip.id);
  assert.deepEqual(portal.chat(ua.id, 0, 200, 0, trip.id).map(m => m.text), ['trip question']);
  assert.ok(!portal.chat(ua.id).some(m => m.text === 'trip question'), 'default chat does not show the Trip chat');
  const renamed = await uc.post(`/api/u/chats/${trip.id}/rename`, { title: 'Trip to Israel' });
  assert.equal(renamed.data.chat.title, 'Trip to Israel');
  // another person's chat is never reachable
  const other = chats.createChat(ub.id, 'Bee private');
  assert.equal((await uc.post(`/api/u/chats/${other.id}/rename`, { title: 'hacked' })).status, 404);
  assert.equal(chats.chatOf(ub.id, other.id).title, 'Bee private');
  // make Trip the default: text/WhatsApp now land there
  const def = await uc.post(`/api/u/chats/${trip.id}/default`);
  assert.equal(def.data.chat.is_default, true);
  assert.equal(chats.defaultChatId(ua.id), trip.id);
  assert.equal(chats.listChats(ua.id).filter(c => c.is_default).length, 1, 'exactly one default');
  // the default cannot be deleted
  const delDef = await uc.post(`/api/u/chats/${trip.id}/delete`);
  assert.equal(delDef.status, 400); assert.match(delDef.data.error, /default chat/);
  // switch back, then delete Trip (archive)
  const main1 = chats.listChats(ua.id).find(c => c.title === 'Main chat');
  await uc.post(`/api/u/chats/${main1.id}/default`);
  assert.equal((await uc.post(`/api/u/chats/${trip.id}/delete`)).status, 200);
  assert.ok(!chats.listChats(ua.id).some(c => c.id === trip.id), 'deleted chat leaves the list');
  assert.ok(db.get('SELECT 1 FROM messages WHERE chat_id=?', trip.id), 'history rows are kept (archive, not wipe)');
});

test('text and WhatsApp land in the default chat; app chat lands in the chosen chat', async () => {
  const work = chats.createChat(ua.id, 'Work');
  chats.setDefaultChat(ua.id, work.id);
  const r1 = await router.handleIncoming({ phone: ua.phone, text: 'by text', extId: 'v141-t1' });
  assert.equal(r1.action, 'run');
  assert.equal(db.get("SELECT chat_id FROM messages WHERE user_id=? AND text='by text'", ua.id).chat_id, work.id);
  assert.equal(db.get('SELECT chat_id FROM jobs WHERE id=?', r1.jobId).chat_id, work.id);
  const r2 = await router.handleIncoming({ userId: ua.id, channel: 'whatsapp', text: 'by whatsapp', extId: 'v141-w1' });
  assert.equal(db.get("SELECT chat_id FROM messages WHERE user_id=? AND text='by whatsapp'", ua.id).chat_id, work.id);
  const main1 = chats.listChats(ua.id).find(c => c.title === 'Main chat');
  const r3 = await router.handleWebText(users.userById(ua.id), 'from the app, main chat', main1.id);
  assert.equal(db.get("SELECT chat_id FROM messages WHERE user_id=? AND text='from the app, main chat'", ua.id).chat_id, main1.id);
  assert.equal(db.get('SELECT chat_id FROM jobs WHERE id=?', r3.jobId).chat_id, main1.id);
  // brain context is that chat only
  assert.ok(!users.history(ua.id, 50, null, main1.id).some(m => m.text === 'by text'));
  assert.ok(users.history(ua.id, 50, null, work.id).some(m => m.text === 'by text'));
  chats.setDefaultChat(ua.id, main1.id);
});

test('NEW CHAT by text creates a new default and keeps the old chat', async () => {
  const before = chats.listChats(ua.id).length;
  const r = await router.handleIncoming({ phone: ua.phone, text: 'NEW CHAT', extId: 'v141-nc' });
  assert.equal(r.action, 'new_chat');
  assert.equal(chats.listChats(ua.id).length, before + 1);
  assert.equal(chats.defaultChatId(ua.id), r.chat.id);
  assert.ok(chats.listChats(ua.id).some(c => c.title === 'Main chat'), 'old chat kept');
  const main1 = chats.listChats(ua.id).find(c => c.title === 'Main chat');
  chats.setDefaultChat(ua.id, main1.id);
  chats.archiveChat(ua.id, r.chat.id);
});

test('the AI can manage chats: list, create, set default, rename', async () => {
  const ctx = { userId: ua.id, channel: 'text' };
  const list1 = await execTool('chat_list', {}, ctx);
  assert.ok(list1.chats.some(c => c.default && c.title === 'Main chat'));
  const made = await execTool('chat_create', { title: 'Recipes', make_default: true }, ctx);
  assert.equal(made.created.default, true);
  assert.equal(chats.defaultChatId(ua.id), made.created.id);
  assert.match(made.note, /texts and WhatsApp now go to "Recipes"/);
  const back = await execTool('chat_set_default', { chat: 'Main' }, ctx);
  assert.equal(back.default_now.title, 'Main chat');
  const ren = await execTool('chat_rename', { chat: 'Recipes', title: 'Food' }, ctx);
  assert.equal(ren.renamed.title, 'Food');
  const missing = await execTool('chat_set_default', { chat: 'no such chat xyz' }, ctx);
  assert.match(missing.error, /No chat like that/);
  assert.equal(chats.listChats(ua.id).find(c => c.is_default).title, 'Main chat', 'failed switch changed nothing');
});

test('My stuff: only own media and sites/projects; expired files labeled, not linked', async () => {
  sites.saveMedia(Buffer.from('png-bytes'), { userId: ua.id, ext: 'png', name: 'cat.png' });
  sites.saveMedia(Buffer.from('mp3-bytes'), { userId: ua.id, ext: 'mp3', name: 'song.mp3', direction: 'out' });
  sites.saveMedia(Buffer.from('voice'), { userId: ua.id, ext: 'mp3', name: 'voice-note.mp3', kind: 'audio', direction: 'in' });
  sites.saveMedia(Buffer.from('secret'), { userId: ub.id, ext: 'png', name: 'bee-only.png' });
  const old = sites.saveMedia(Buffer.from('old'), { userId: ua.id, ext: 'pdf', name: 'old.pdf' });
  db.run('UPDATE media SET expires=? WHERE token=?', Date.now() - 1000, old.token);
  sites.writeFile(ua.id, 'bakery', 'index.html', '<h1>Bakery</h1>');
  db.run("INSERT INTO sites(user_id, name, public_name, project, bytes, created, updated) VALUES(?,?,?,?,?,?,?)",
    ua.id, 'bakery', 'ay-bakery', 'bakery', 1234, Date.now(), Date.now());
  const stuff = portal.myStuff(ua.id);
  const names = stuff.media.map(m => m.name);
  assert.ok(names.includes('cat.png') && names.includes('song.mp3'));
  assert.ok(!names.includes('voice-note.mp3'), '1.1.41: incoming voice note is NOT My stuff');
  assert.ok(!names.includes('bee-only.png'), "another person's media never shows");
  assert.equal(stuff.media.find(m => m.name === 'cat.png').kind, 'image');
  assert.ok(stuff.media.every(m => m.direction !== 'in'), 'My stuff = assistant-made only');
  const expired = stuff.media.find(m => m.name === 'old.pdf');
  assert.equal(expired.expired, true); assert.equal(expired.url, null, 'no dead link');
  assert.ok(stuff.sites.some(s => s.name === 'bakery' && /ay-bakery/.test(s.url)));
  assert.equal(stuff.sites_allowed, true);
  // through the API, as the signed-in person
  const viaApi = await uc.get('/api/u/stuff');
  assert.equal(viaApi.status, 200);
  assert.ok(viaApi.data.media.length >= 3);
  // sites off for everyone → no sites section data (only allowed options shown)
  db.setSetting('sites_mode', 'off');
  const off = portal.myStuff(ua.id);
  assert.equal(off.sites_allowed, false); assert.deepEqual(off.sites, []);
  db.setSetting('sites_mode', 'all');
});

test('analytics: active today/7/30, new vs returning, hours, key split, people counts', () => {
  const day = (offset) => users.today(Date.now() - offset * 86400000);
  const seed = (uid, offset, messages, calls) =>
    db.run('INSERT INTO usage(user_id, day, messages, replies, model_calls) VALUES(?,?,?,?,?) ON CONFLICT(user_id, day) DO UPDATE SET messages=messages+excluded.messages, model_calls=model_calls+excluded.model_calls',
      uid, day(offset), messages, messages, calls);
  const uc1 = approved('+17185550703', 'Cee');       // active today only, account made today (new)
  const ud = approved('+17185550704', 'Dee');        // active 5 days ago
  const ue = approved('+17185550705', 'Ee');         // active 20 days ago
  db.run('UPDATE users SET created=? WHERE id IN (?,?,?)', Date.now() - 90 * 86400000, ua.id, ud.id, ue.id);
  seed(ua.id, 0, 3, 4); seed(uc1.id, 0, 2, 2); seed(ud.id, 5, 5, 6); seed(ue.id, 20, 7, 8);
  // recorded AI calls: one own-key, one system-key (exact flags from 1.1.27)
  db.run("INSERT INTO jobs(user_id, status, text, created, updated, channel, timing) VALUES(?, 'done', 'x', ?, ?, 'text', ?)",
    ua.id, Date.now(), Date.now(), JSON.stringify({ calls: [{ key: 'My Gemini', key_id: 99, own: true }, { key: 'System Groq', key_id: 98, own: false }] }));
  db.run("UPDATE users SET whatsapp_status='connected' WHERE id=?", ua.id);
  const a = analytics.analytics('7');
  assert.equal(a.active.today, 2, 'Ay + Cee today');
  assert.equal(a.active.last7, 3, 'Ay + Cee + Dee in 7 days');
  assert.equal(a.active.last30, 4, '+ Ee in 30 days');
  assert.ok(a.new_users.today >= 1 && a.new_users.last30 >= 1);
  const nr = Object.fromEntries(a.new_vs_returning.map(x => [x.label, x.value]));
  assert.equal(nr['New users'], 1, 'Cee is new in the 7-day window');
  assert.equal(nr['Returning users'], 2);
  assert.ok(a.busiest_hours.length >= 1 && a.busiest_hours.every(h => /^\d+:00$/.test(h.label)));
  const split = Object.fromEntries(a.key_split.map(x => [x.label, x.value]));
  assert.equal(split["People's own keys"], 1);
  assert.equal(split['System keys'], 1);
  assert.equal(a.per_day.length, 7, 'every day in range, zero days included');
  assert.ok(a.top_users_by_ai.length >= 1 && a.top_users_by_ai[0].model_calls >= a.top_users_by_ai.at(-1).model_calls);
  assert.equal(a.people.whatsapp_connected, 1);
  assert.ok(a.agreement.length === 2);
  assert.ok(a.notes.some(n => /1\.1\.27/.test(n)), 'since-version labeling present');
  // through the admin API
  return adm.get('/api/analytics?range=30').then(r => {
    assert.equal(r.status, 200);
    assert.equal(r.data.active.last30, 4);
    assert.equal(r.data.per_day.length, 30);
  });
});

test('admin Settings: menu + subpages, every control still reachable', async () => {
  const html = await (await fetch(base + '/')).text();
  // 1.1.41: Settings is a menu; each section opens as its own subpage (back + drop-down + Save bar)
  assert.match(html, /id="setMenu"/); assert.match(html, /id="setBack"/);
  assert.match(html, /<div class="setbar hidden" id="setBar" role="navigation" aria-label="Settings sections">/);
  assert.match(html, /<select id="setJump"[^>]*>/);
  for (const [value, label] of [['accountsCard', 'People &amp; accounts'], ['brainCard', 'Brain'], ['whatsappCard', 'WhatsApp'],
    ['googleCard', 'Google'], ['setForm', 'Assistant'], ['updCard', 'Updates'], ['adminPwCard', 'Admin password'],
    ['termsCard', 'Terms &amp; privacy'], ['activityCard', 'Activity']])
    assert.ok(html.includes(`<option value="${value}">`) && html.includes(label), value + ' ' + label);
  assert.doesNotMatch(html, /People &amp; accounts — who can join/, '1.1.29: short drop-down labels, descriptions on the cards');
  for (const id of ['accountsCard', 'brainCard', 'whatsappCard', 'googleCard', 'setForm', 'speedCard', 'updCard', 'usrcCard', 'adminPwCard', 'termsCard', 'activityCard',
    'adminPhones', 'tempSet', 'waEnabled', 'gSave', 'saveSettings', 'termsPublish'])
    assert.ok(html.includes(`id="${id}"`), id + ' still reachable');
  const css = await (await fetch(base + '/style.css')).text();
  assert.match(css, /\.setbar \{ position:sticky/);
  assert.doesNotMatch(css, /\.setnav/);
  const me = await (await fetch(base + '/me')).text();
  assert.match(me, /id="chatList"/); assert.match(me, /id="newChat"/);
  assert.match(me, /data-v="stuff"/); assert.match(me, /My stuff/);
});

// ---- browser: the greeting bug, in real Chromium ----
const canRun = process.env.MSA_PLAYWRIGHT_PATH && process.env.MSA_CHROMIUM && fs.existsSync(process.env.MSA_CHROMIUM);
test('browser: empty chat shows the greeting ONCE through several polls; settings nav fits a phone',
  { skip: canRun ? false : 'no Playwright/Chromium here', timeout: 180000 }, async () => {
    const empty = approved('+17185550709', 'Empty');
    portal.setTempPassword('temp-141-pass', 10, 'test');
    const pw = await import(process.env.MSA_PLAYWRIGHT_PATH);
    const b = await (pw.chromium ? pw : pw.default).chromium.launch({ executablePath: process.env.MSA_CHROMIUM, args: ['--no-sandbox'] });
    const errors = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      const p = await ctx.newPage();
      p.on('pageerror', e => errors.push(e.message));
      await p.goto(base + '/admin');   // 1.1.28: temporary PIN sits with the admin login, "Sign in as user"
      await p.waitForSelector('#adminLogin:not(.hidden)');
      await p.click('#chooseUser');   // 1.1.30: choice first
      await p.fill('#tPhone', empty.phone);
      await p.fill('#tPass', 'temp-141-pass');
      await p.click('#fUserTemp button[type=submit]');
      await p.waitForSelector('#app:not(.hidden)');
      await p.waitForSelector('#chatList .chatrow');
      await sleep(7000);   // several 3-second polls with an empty chat
      const greetings = await p.evaluate(() => document.querySelectorAll('#chat .empty').length);
      assert.equal(greetings, 1, 'exactly one greeting after several polls (was: one more every poll)');
      const rows = await p.evaluate(() => document.querySelectorAll('#chat .row').length);
      assert.equal(rows, 0);
      // chat switcher is visible with the default marked
      const listText = await p.evaluate(() => document.querySelector('#chatList').textContent);
      assert.match(listText, /Main chat/); assert.match(listText, /Default — text & WhatsApp/);
      // My stuff opens
      await p.click('#meNav button[data-v="stuff"]');
      await p.waitForSelector('#v-stuff:not(.hidden)');
      // admin settings top nav on a phone: cards, no sideways scroll
      const p2 = await (await b.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })).newPage();
      p2.on('pageerror', e => errors.push(e.message));
      await p2.goto(base + '/');
      await p2.waitForSelector('#login:not(.hidden)');
      await p2.evaluate(async () => {
        await fetch('/api/login/password', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'admin-pass-141' }) });
      });
      await p2.goto(base + '/#settings');
      await p2.reload();
      await p2.waitForSelector('#v-settings:not(.hidden)', { timeout: 15000 }).catch(async () => {
        await p2.click('#nav button[data-v="settings"]');
        await p2.waitForSelector('#v-settings:not(.hidden)');
      });
      const nav = await p2.evaluate(() => ({
        options: document.querySelectorAll('#setJump option').length,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        first: document.querySelector('#setJump option')?.textContent,
        sticky: getComputedStyle(document.querySelector('.setbar')).position,
      }));
      assert.equal(nav.options, 12, '1.1.45: + Image & video section'); // was 11, '1.1.31: + SimpleSender + Email sections');
      assert.match(nav.first, /People & accounts/);
      assert.equal(nav.sticky, 'sticky');
      assert.ok(nav.overflow <= 0, 'no sideways scrolling: ' + nav.overflow);
      assert.deepEqual(errors, []);
    } finally { await b.close(); portal.cancelTempPassword('test'); }
  });
