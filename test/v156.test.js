// 1.1.42: Google full management, no Gmail (FLS 2026-12-15: leave Gmail out;
// "I need a system to be able to handle everything" — contacts, YouTube
// upload/download/search, tasks, calendar, drive, sheets, docs; not read-only).
// Fake Google here: exact scopes, every read tool, every write gated by the
// person's YES (server executes), reconnect prompt for old read-only grants.
import http from 'node:http';
const FULL = 'openid email profile https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/contacts https://www.googleapis.com/auth/tasks https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/documents';
const calls = [];
const fakeG = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const u = new URL(req.url, 'http://x');
  const j = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  calls.push({ method: req.method, path: u.pathname, body: body.toString('utf8').slice(0, 4000) });
  if (u.pathname === '/token') {
    const f = new URLSearchParams(body.toString());
    if (f.get('grant_type') === 'authorization_code') {
      const scope = f.get('code') === 'old-code' ? 'openid email https://www.googleapis.com/auth/calendar.readonly' : FULL;
      return j({ access_token: 'ya29.fake156', refresh_token: '1//fake156', expires_in: 3600, scope, token_type: 'Bearer' });
    }
    return j({ access_token: 'ya29.fake156', expires_in: 3600 });
  }
  if (u.pathname === '/userinfo') return j({ email: 'moshe@example.com', sub: 'sub156', name: 'Moshe' });
  if (u.pathname === '/revoke') return j({});
  const p = u.pathname, m = req.method;
  if (p === '/calendar/v3/calendars/primary/events' && m === 'GET') return j({ items: [{ id: 'ev1', summary: 'Dentist', start: { dateTime: '2026-12-20T10:00:00+02:00' }, end: { dateTime: '2026-12-20T11:00:00+02:00' } }] });
  if (p === '/calendar/v3/calendars/primary/events' && m === 'POST') return j({ id: 'ev2', summary: JSON.parse(body).summary, start: JSON.parse(body).start });
  if (p === '/calendar/v3/calendars/primary/events/ev1' && m === 'PATCH') return j({ id: 'ev1', summary: JSON.parse(body).summary || 'Dentist' });
  if (p === '/calendar/v3/calendars/primary/events/ev1' && m === 'DELETE') { res.writeHead(204); return res.end(); }
  if (p === '/drive/v3/files' && m === 'GET') return j({ files: [{ id: 'f1', name: 'Lease.pdf', mimeType: 'application/pdf', modifiedTime: '2026-12-01T00:00:00Z', size: '1234' }] });
  if (p === '/drive/v3/files/f1' && m === 'GET' && u.searchParams.get('alt') === 'media') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(Buffer.from('%PDF-fake-lease')); }
  if (p === '/drive/v3/files/f1' && m === 'GET') return j({ id: 'f1', name: 'Lease.pdf', mimeType: 'application/pdf', size: '1234' });
  if (p === '/drive/v3/files/f1' && m === 'PATCH') return j({ id: 'f1', trashed: true });
  if (p === '/drive/v3/files' && m === 'POST') return j({ id: 'folder1', name: JSON.parse(body).name });
  if (p === '/upload/drive/v3/files') return j({ id: 'up1', name: 'note.txt' });
  if (p === '/people/v1/people:searchContacts') return j({ results: [{ person: { resourceName: 'people/c1', names: [{ displayName: 'David Levi' }], phoneNumbers: [{ value: '050-1234567' }] } }] });
  if (p === '/people/v1/people:createContact') return j({ resourceName: 'people/c2', names: [{ displayName: JSON.parse(body).names[0].givenName }] });
  if (p === '/people/v1/people/c1' && m === 'GET') return j({ resourceName: 'people/c1', etag: 'etag1', names: [{ displayName: 'David Levi' }] });
  if (p === '/people/v1/people/c1:updateContact') return j({ resourceName: 'people/c1', names: [{ displayName: 'David Levi' }] });
  if (p === '/tasks/v1/users/@me/lists') return j({ items: [{ id: 'L1', title: 'My Tasks' }] });
  if (p === '/tasks/v1/lists/L1/tasks' && m === 'GET') return j({ items: [{ id: 't1', title: 'Buy milk', status: 'needsAction' }] });
  if (p === '/tasks/v1/lists/L1/tasks' && m === 'POST') return j({ id: 't2', title: JSON.parse(body).title });
  if (p === '/tasks/v1/lists/L1/tasks/t1' && m === 'PATCH') return j({ id: 't1', title: 'Buy milk', status: 'completed' });
  if (p === '/tasks/v1/lists/L1/tasks/t1' && m === 'DELETE') { res.writeHead(204); return res.end(); }
  if (p === '/youtube/v3/search') return j({ items: [{ id: { videoId: 'v1' }, snippet: { title: 'A Shiur', channelTitle: 'Torah Channel', publishedAt: '2026-12-01T00:00:00Z' } }] });
  if (p === '/youtube/v3/channels') return j({ items: [{ id: 'ch1', snippet: { title: 'My Channel' }, statistics: { subscriberCount: '42', videoCount: '7', viewCount: '1000' }, contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] });
  if (p === '/youtube/v3/playlistItems') return j({ items: [{ snippet: { title: 'My Video' }, contentDetails: { videoId: 'mv1', videoPublishedAt: '2026-11-01T00:00:00Z' } }] });
  if (p === '/upload/youtube/v3/videos') return j({ id: 'newvid', snippet: { title: 'Uploaded Shiur' } });
  if (p === '/sheets/v4/spreadsheets/S1' && m === 'GET') return j({ properties: { title: 'Expenses' }, sheets: [{ properties: { title: 'Sheet1' } }] });
  if (p.startsWith('/sheets/v4/spreadsheets/S1/values/') && m === 'GET') return j({ range: 'Sheet1!A1:B2', values: [['date', 'item'], ['2026-12-15', 'milk']] });
  if (p.startsWith('/sheets/v4/spreadsheets/S1/values/') && m === 'POST') return j({ updates: { updatedRows: 1 } });
  if (p.startsWith('/sheets/v4/spreadsheets/S1/values/') && m === 'PUT') return j({ updatedCells: 2 });
  if (p === '/docs/v1/documents/D1' && m === 'GET') return j({ title: 'Notes', body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Hello doc\n' } }] } }] } });
  if (p === '/docs/v1/documents' && m === 'POST') return j({ documentId: 'D2', title: JSON.parse(body).title });
  if (p.endsWith(':batchUpdate')) return j({});
  j({ error: { message: 'no fake route ' + m + ' ' + p } }, 404);
});
await new Promise(r => fakeG.listen(0, '127.0.0.1', r));
const GB = `http://127.0.0.1:${fakeG.address().port}`;
import { setupEnv, until } from './helpers.js';
setupEnv('v156', { MSA_ADMIN_PHONE: '+16465550156', MSA_PUBLIC_URL: 'https://msg.example.com',
  MSA_GOOGLE_AUTH_URL: GB + '/auth', MSA_GOOGLE_TOKEN_URL: GB + '/token', MSA_GOOGLE_API_URL: GB,
  MSA_GOOGLE_USERINFO_URL: GB + '/userinfo', MSA_GOOGLE_REVOKE_URL: GB + '/revoke' });
import test from 'node:test';
import assert from 'node:assert/strict';
const { main } = await import('../src/server.js');
const { MockChannel } = await import('../src/channels/mock.js');
const db = await import('../src/db.js');
const users = await import('../src/users.js');
const INTEG = await import('../src/integrations.js');
const { execTool, declarations } = await import('../src/tools/index.js');
const { handleIncoming } = await import('../src/router.js');
const { saveMedia } = await import('../src/sites.js');

const ch = new MockChannel();
const app = await main({ channel: ch, port: 0 });
test.after(async () => { await app.stop(); fakeG.close(); });
const u = users.approve(users.arrive({ phone: '+17185550156', name: 'Moshe', text: 'hi' }).user.id, 'test');
const ctx = () => ({ userId: u.id, files: [], pics: [], channel: 'text', chatId: null });
const writes = () => calls.filter(c => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.method) && !['/token'].includes(c.path));

test('exact full-manage scopes, no Gmail, APIs list', () => {
  assert.deepEqual(INTEG.CONNECT_SCOPES, FULL.split(' '));
  assert.ok(!INTEG.CONNECT_SCOPES.some(s => /gmail|readonly/.test(s)));
  assert.deepEqual(INTEG.googleSetup().apis, ['Google Calendar API', 'Google Drive API', 'People API',
    'Google Tasks API', 'YouTube Data API v3', 'Google Sheets API', 'Google Docs API']);
  INTEG.setGoogleClient({ client_id: '123456-test.apps.googleusercontent.com', client_secret: 'test-secret-156' });
  const { url } = INTEG.startGoogle(u.id);
  assert.equal(new URL(url).searchParams.get('scope'), FULL);
});

test('connect, then every read tool answers', async () => {
  const st = db.get('SELECT * FROM oauth_states ORDER BY created DESC LIMIT 1');
  const fin = await INTEG.finishGoogle({ code: 'good', state: st.state });
  assert.equal(fin.account, 'moshe@example.com');
  assert.equal(INTEG.googleNeedsReconnect(u.id), false);
  const names = declarations(undefined, users.userById(u.id)).map(t => t.name);
  for (const n of ['google_calendar_create', 'drive_upload', 'contacts_add', 'tasks_add', 'youtube_upload', 'sheets_append', 'docs_create'])
    assert.ok(names.includes(n), n + ' offered');
  assert.ok(!names.includes('gmail_recent'), 'no Gmail tool');
  assert.equal((await execTool('google_calendar_upcoming', {}, ctx())).events[0].id, 'ev1');
  assert.equal((await execTool('drive_find', { name: 'Lease' }, ctx())).files[0].id, 'f1');
  const c2 = ctx();
  const dl = await execTool('drive_download', { file_id: 'f1' }, c2);
  assert.equal(dl.sent_as_attachment, 'Lease.pdf'); assert.equal(c2.files.length, 1, 'file attached, not a link');
  assert.equal((await execTool('contacts_search', { query: 'David' }, ctx())).contacts[0].phones[0], '050-1234567');
  assert.equal((await execTool('tasks_lists', {}, ctx())).lists[0].id, 'L1');
  assert.equal((await execTool('tasks_list', {}, ctx())).tasks[0].title, 'Buy milk');
  assert.equal((await execTool('youtube_search_api', { query: 'shiur' }, ctx())).videos[0].title, 'A Shiur');
  assert.equal((await execTool('youtube_channel', {}, ctx())).channel.subscribers, '42');
  assert.equal((await execTool('youtube_my_videos', {}, ctx())).videos[0].id, 'mv1');
  assert.equal((await execTool('sheets_read', { spreadsheet_id: 'S1' }, ctx())).title, 'Expenses');
  assert.deepEqual((await execTool('sheets_read', { spreadsheet_id: 'S1', range: 'Sheet1!A1:B2' }, ctx())).values[1], ['2026-12-15', 'milk']);
  assert.match((await execTool('docs_read', { document_id: 'D1' }, ctx())).text, /Hello doc/);
});

test('every write waits for YES: tool asks, nothing changes, YES executes, NO cancels', async () => {
  saveMedia(Buffer.from('hello drive'), { userId: u.id, ext: 'txt', name: 'note.txt' });
  saveMedia(Buffer.from('fake-video-bytes'), { userId: u.id, ext: 'mp4', name: 'shiur.mp4', mime: 'video/mp4' });
  const cases = [
    ['google_calendar_create', { title: 'Dentist', start: '2026-12-20T10:00:00+02:00', end: '2026-12-20T11:00:00+02:00' }, /Event added/],
    ['google_calendar_update', { event_id: 'ev1', title: 'Dentist moved' }, /Event updated/],
    ['google_calendar_delete', { event_id: 'ev1', title: 'Dentist' }, /Event deleted/],
    ['drive_upload', { file_name: 'note.txt' }, /Uploaded to your Google Drive/],
    ['drive_create_folder', { name: 'Receipts' }, /Folder created/],
    ['drive_delete', { file_id: 'f1', name: 'Lease.pdf' }, /Moved to Drive trash/],
    ['contacts_add', { name: 'David Levi', phone: '050-1234567' }, /Contact added/],
    ['contacts_update', { resource_name: 'people/c1', phone: '050-9999999' }, /Contact updated/],
    ['tasks_add', { title: 'Buy milk' }, /Task added/],
    ['tasks_complete', { list_id: 'L1', task_id: 't1', title: 'Buy milk' }, /Task completed/],
    ['tasks_delete', { list_id: 'L1', task_id: 't1', title: 'Buy milk' }, /Task deleted/],
    ['youtube_upload', { file_name: 'shiur.mp4', title: 'Uploaded Shiur', privacy: 'private' }, /Video uploaded to your YouTube/],
    ['sheets_append', { spreadsheet_id: 'S1', range: 'Sheet1!A1', values: '[["2026-12-15","milk",3]]' }, /Added 1 row/],
    ['sheets_update', { spreadsheet_id: 'S1', range: 'Sheet1!A1:B1', values: '[["date","item"]]' }, /Sheet updated/],
    ['docs_create', { title: 'New Notes', text: 'first line' }, /Google Doc created/],
    ['docs_append', { document_id: 'D1', text: 'more text', title: 'Notes' }, /Text added/],
  ];
  for (const [tool, args, done] of cases) {
    const before = writes().length;
    const r = await execTool(tool, args, ctx());
    assert.match(r.note || '', /Confirmation question sent/, tool + ' ' + JSON.stringify(r));
    assert.equal(writes().length, before, tool + ': nothing changed before YES');
    const pending = INTEG.pendingGoogleFor(u.id);
    assert.ok(pending, tool + ' pending');
    const decided = await INTEG.decideGoogle(users.userById(u.id), true);
    assert.match(decided.resultText, done, tool);
    assert.ok(writes().length > before, tool + ': executed after YES');
  }
  // NO cancels, nothing runs
  const before = writes().length;
  await execTool('tasks_delete', { list_id: 'L1', task_id: 't1', title: 'Buy milk' }, ctx());
  const no = await INTEG.decideGoogle(users.userById(u.id), false);
  assert.match(no.resultText, /cancelled/);
  assert.equal(writes().length, before, 'NO: nothing changed');
  // audit trail
  assert.ok(db.get("SELECT COUNT(*) AS n FROM audit WHERE action='google.done'").n >= cases.length);
});

test('router: a texted YES executes the pending Google change and reports it', async () => {
  await execTool('tasks_add', { title: 'Call the bank' }, ctx());
  const before = writes().length;
  const r = await handleIncoming({ phone: u.phone, text: 'YES', extId: 'v156-yes-1', channel: 'text' });
  assert.equal(r.action, 'google_done');
  assert.ok(writes().length > before);
  await until(() => ch.sent.some(s => /Task added: "Call the bank"/.test(s.text || '')), 5000, 'result text');
});

test('old read-only connection: plain reconnect prompt, tools blocked', async () => {
  const old = users.approve(users.arrive({ phone: '+17185550157', name: 'Old', text: 'hi' }).user.id, 'test');
  const { url } = INTEG.startGoogle(old.id);
  const st = new URL(url).searchParams.get('state');
  await INTEG.finishGoogle({ code: 'old-code', state: st });
  assert.equal(INTEG.googleNeedsReconnect(old.id), true);
  const listed = INTEG.list(old.id).find(c => c.provider === 'google');
  assert.equal(listed.needs_reconnect, true);
  assert.ok(listed.missing_scopes.includes('https://www.googleapis.com/auth/youtube.upload'));
  const r = await execTool('tasks_list', {}, { userId: old.id, files: [], channel: 'text' });
  assert.match(r.error, /old read-only permissions/);
  assert.match(r.error, /reconnect Google on your page/);
  const w = await execTool('youtube_upload', { file_name: 'x.mp4', title: 'X' }, { userId: old.id, files: [], channel: 'text' });
  assert.match(w.error, /reconnect/);
  assert.equal(INTEG.pendingGoogleFor(old.id), null, 'no confirmation asked for a blocked change');
});
