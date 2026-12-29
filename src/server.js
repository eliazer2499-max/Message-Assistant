// Message Assistant: the admin dashboard (HTTP on 127.0.0.1:8788 behind Caddy) and the service itself.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { cfg, VERSION, APP_DIR, PRODUCT, isHttps } from './config.js';
import { all, get, run, now, setting, setSetting, allSettings, audit, log, redact } from './db.js';
import * as aikeys from './aikeys.js';
import { PRESETS } from './presets.js';
import { testKeyById } from './models.js';
import * as users from './users.js';
import * as auth from './adminauth.js';
import { approveAndWelcome } from './router.js';
import { listAlerts, clearAlerts } from './alerts.js';
import { queueStats } from './agent.js';
import { pending as outboxPending, recent as outboxRecent } from './outbox.js';
import * as B from './browser.js';
import { startApp, channel as appChannel, STATE_WORDS } from './app.js';
import { backup } from './scheduler.js';
import * as upd from './updates.js';
import * as SITES from './sites.js';
import { serveSite, serveTree, notFoundPage, SANDBOX } from './siteserve.js';
import { adminDecide, adminUnpublish } from './siteflow.js';
import * as portal from './portal.js';
import * as INTEG from './integrations.js';
import * as VAULT from './vault.js';
import * as WA from './whatsapp.js';   // 1.1.24
import * as JULIET from './juliet.js';   // 1.1.48: Juliet agent channel
import * as BULK from './bulk.js';       // 1.1.26: message all users
import * as ANALYTICS from './analytics.js';   // 1.1.26: dashboard charts
import * as MONITOR from './monitor.js';
import * as SECURITY from './security.js';   // 1.1.44: WAF / hacker protection
import * as TERMS from './terms.js';     // 1.1.26: terms + privacy agreement
import { handleWebText } from './router.js';
import * as CHATS from './chats.js';   // 1.1.27: multiple chats per person
import * as SS from './simplesender.js';   // 1.1.31: SimpleSender texting + credits
import * as MAIL from './mail.js';         // 1.1.31: outgoing email
import * as CREDITS from './credits.js';
import * as GEN from './generate.js';   // 1.1.45 image + video generator
import * as YV from './yiddishvoice.js';   // 1.1.53 Avremi Yiddish voice
import * as LB from './localbrain.js';   // 1.1.54 small local brain for simple tasks
import { saveMedia } from './sites.js';   // 1.1.31: per-person credits
import * as GB from './guestbrowser.js';   // 1.1.50: user's own guest browser

let CH = null;
const PUBLIC = path.join(APP_DIR, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const EDITABLE = ['assistant_name', 'timezone', 'waiting_text', 'welcome_text', 'busy_text', 'daily_limit', 'max_steps', 'job_minutes', 'history_messages', 'max_parallel',
  'browser_enabled', 'browser_job_seconds', 'browser_parallel', 'alert_webhook', 'model', 'update_notify', 'portal_enabled',
  'expired_text', 'tool_rounds', 'fast_chat', 'google_client_id', 'connection_texts', 'google_connect_enabled', 'allow_own_ai_keys', 'reactions', 'new_accounts_approval', 'whatsapp_connect_enabled', 'whatsapp_contact_icon', 'juliet_enabled',
  'brain_key_policy', 'login_otp_enabled', 'login_password_enabled', 'login_google_enabled',
  'vault_enabled', 'vault_card_enabled', 'juliet_otp_enabled', 'simplesender_show_main_number', 'security_enabled', 'security_fail_limit', 'security_block_minutes', 'security_rate_per_min', 'create_account_enabled', 'admin_code_enabled', 'email_login_enabled', 'email_phone_verify_required', 'otp_source',
  'guest_browser_enabled', 'guest_browser_assistant_help', 'guest_browser_max', 'guest_browser_idle_minutes',   // 1.1.50
  'gen_image_enabled', 'gen_video_enabled', 'gen_provider_order', 'gen_pollinations', 'gen_image_model', 'gen_video_seconds', 'gen_video_aspect', 'gen_voiceover', 'gen_music', 'gen_tts_voice', 'gen_tts_order', 'gen_yiddish_voice', 'gen_yiddish_speed',
  'local_brain_enabled', 'local_brain_routing', 'local_brain_model', 'local_brain_threads', 'local_brain_context', 'local_brain_max_tokens', 'local_brain_timeout_seconds', 'local_brain_concurrency', 'local_brain_exclude_own_keys',   // 1.1.54
  'gen_video_scenes', 'gen_canvas_fallback', 'gen_real_video_order', 'gen_real_max_clips', 'gen_real_confirm', 'gen_real_clip_seconds', 'gen_real_resolution', 'gen_real_scene_image',
  'gen_video_free_only', 'gen_free_video_order', 'gen_free_hfwan', 'gen_free_browser_flow', 'gen_free_browser_kling', 'gen_free_browser_pixverse', 'gen_free_canvas_fallback', 'gen_local_video_enabled']; // 1.1.47 free real scenes   // 1.1.46 real motion scenes (provider keys/models save via the tested keys endpoint)   // 1.1.45 Image & Video (external keys save via their own tested endpoint)   // 1.1.31: email + OTP source (SimpleSender/mail secrets save via their own tested endpoints)   // 1.1.25: Brain policy + login-method switches; 1.1.26: vault + create-account switches

function send(res, status, body, headers = {}) {
  const h = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
    ...(isHttps() ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}), ...headers };   // 1.1.44 security headers
  if (Buffer.isBuffer(body)) { res.writeHead(status, h); return res.end(body); }
  if (typeof body === 'string') { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...h }); return res.end(body); }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...h });
  res.end(JSON.stringify(body));
}
function cookies(req) { const o = {}; for (const p of String(req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } return o; }
function clientIp(req) {
  const ra = req.socket.remoteAddress || '';
  if (/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(ra) && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim().slice(0, 64);
  return ra;
}
const url_path_is_webhook = (req) => String(req.url || '').startsWith('/webhooks/');
async function body(req, limit = 64 * 1024) {
  let n = 0; const chunks = [];
  for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error('Too much data'), { status: 413 }); chunks.push(c); }
  if (!n) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  req.__rawBody = raw;   // 1.1.48: exact bytes for the Juliet webhook HMAC
  const ct = String(req.headers['content-type'] || '');
  if (ct.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw));
  try { return JSON.parse(raw); } catch {
    if (url_path_is_webhook(req)) return { _raw: raw.slice(0, 4000) };   // 1.1.31: unknown webhook shape is logged, not refused
    throw Object.assign(new Error('Bad JSON'), { status: 400 });
  }
}
const cookieFlags = () => `Path=/; HttpOnly; SameSite=Strict${isHttps() ? '; Secure' : ''}`;
function setSession(res, s) { return { 'Set-Cookie': `msa_sid=${s.id}; Max-Age=${Math.floor(auth.SESSION_TTL / 1000)}; ${cookieFlags()}` }; }

function messagesStatus() {
  const s = CH ? CH.status() : { state: 'not_started' };
  return { ...s, words: STATE_WORDS[s.state] || s.state, outbox_waiting: outboxPending() };
}

const routes = [];
const on = (method, re, fn, { open = false, user = false } = {}) => routes.push({ method, re, fn, open, user });

// ---------- public ----------
on('GET', /^\/healthz$/, async () => ({ ok: true, version: VERSION }), { open: true });
on('GET', /^\/api\/me$/, async (req, { session }) => ({ signed_in: !!session, csrf: session ? session.csrf : null, version: VERSION, product: setting('assistant_name') || PRODUCT,
  password_login: auth.hasPassword(), phone_login: users.adminPhones().length > 0 }), { open: true });
on('POST', /^\/api\/login\/code$/, async (req, { b }) => {
  if (setting('admin_code_enabled') === '0') throw Object.assign(new Error('Admin sign-in by texted PIN is turned off. Use username + password.'), { status: 403 });
  return auth.requestCode(b.phone, clientIp(req), CH ? CH.status().state : 'stopped');
}, { open: true });
on('POST', /^\/api\/login\/verify$/, async (req, { b }) => {
  if (setting('admin_code_enabled') === '0') throw Object.assign(new Error('Admin sign-in by texted PIN is turned off. Use username + password.'), { status: 403 });
  const s = auth.verifyCode(b.phone, b.code, clientIp(req), req.headers['user-agent']); return { __headers: setSession(null, s), ok: true, csrf: s.csrf };
}, { open: true });
on('POST', /^\/api\/login\/password$/, async (req, { b }) => { const s = auth.passwordLogin(b.username, b.password, clientIp(req), req.headers['user-agent']); return { __headers: setSession(null, s), ok: true, csrf: s.csrf }; }, { open: true });
on('POST', /^\/api\/logout$/, async (req, { sid }) => { auth.endSession(sid); return { __headers: { 'Set-Cookie': `msa_sid=; Max-Age=0; ${cookieFlags()}` }, ok: true }; }, { open: true });

// ---------- overview ----------
on('GET', /^\/api\/overview$/, async () => ({
  version: VERSION, messages: messagesStatus(), alerts: listAlerts(true),
  people: { pending: get("SELECT COUNT(*) AS n FROM users WHERE status='pending'").n, approved: get("SELECT COUNT(*) AS n FROM users WHERE status='approved'").n, blocked: get("SELECT COUNT(*) AS n FROM users WHERE status='blocked'").n },
  keys: aikeys.listKeys().map(k => ({ id: k.id, name: k.name, status: k.status })), queue: queueStats(), browser: B.stats(),
  sites: { waiting: SITES.waitingForAdmin().length, published: get('SELECT COUNT(*) AS n FROM sites').n }, update: upd.badge(),
  google: (() => { const g = INTEG.googleSetup(); return { ready: g.ready, connected: g.connected, enabled: INTEG.googleEnabled() }; })(),     // 1.1.1: Home warns when Connect accounts was never set up
  today: get('SELECT COALESCE(SUM(messages),0) AS messages, COALESCE(SUM(replies),0) AS replies, COALESCE(SUM(model_calls),0) AS model_calls FROM usage WHERE day=?', users.today()),
  // 1.1.28: dashboard tile numbers — recorded data only
  active_today: get('SELECT COUNT(DISTINCT user_id) AS n FROM usage WHERE day=? AND messages>0', users.today()).n,
  whatsapp: { connected: WA.adminList().filter(u => u.state === 'connected').length, enabled: WA.enabled() },
  juliet: { connected: JULIET.adminList().filter(u => u.state === 'connected').length, waiting: JULIET.adminList().filter(u => u.state === 'waiting').length, problem: JULIET.adminList().filter(u => u.state === 'error' || u.state === 'disabled').length, enabled: JULIET.enabled() },   // 1.1.48
  simplesender: (() => { const x = SS.status(); return { enabled: x.enabled, mode: x.mode, ready: x.ready, number: x.number,
    credits_left: x.credits ? (x.credits.creditsRemaining ?? null) : null, last_error: x.last_error,
    private_count: x.private_count, private_ready: (x.private_users || []).filter(u => u.ready).length,
    low_notice: x.low_notice }; })(),
  email: { enabled: portal.emailAllowed(), configured: MAIL.configured(), method: MAIL.method() },
  terms: { version: TERMS.current().version },
  temp: portal.tempStatus(),
  monitor: { running: queueStats().running, queued: queueStats().queued,
    active_now: get('SELECT COUNT(*) AS n FROM users WHERE last_seen>=?', now() - 5 * 60000).n },   // 1.1.44 tile
}));
on('POST', /^\/api\/alerts\/clear$/, async (req, { b }) => { clearAlerts(b.id || null); return { ok: true }; });
on('GET', /^\/api\/activity$/, async () => ({ items: all('SELECT id, ts, actor, action, detail FROM audit ORDER BY id DESC LIMIT 200'), outbox: outboxRecent(30).map(({ text, ...o }) => o) }));     // 1.1.0: what was sent to people stays private

// ---------- people ----------
// 1.1.0: the first text of a person is shown to the admin only while the person waits for approval (to decide); after that it is private
const hideFirst = (u) => (u && u.status !== 'pending' ? { ...u, first_text: '' } : u);
on('GET', /^\/api\/users$/, async (req, { url }) => ({ users: users.listUsers(url.searchParams.get('status') || null).map(hideFirst) }));
on('GET', /^\/api\/users\/(\d+)$/, async (req, { m }) => {
  const u = users.userById(m[1]); if (!u) throw Object.assign(new Error('Not found'), { status: 404 });
  return { user: hideFirst(users.publicUser(u)), brain: aikeys.brainStatus(u.id), today: users.usageOf(u.id), total: users.usageTotals(u.id), limit: users.dailyLimit(u),
    credits: CREDITS.statusFor(u), simplesender_enabled: SS.enabled() && SS.modeAllowsSystem(),
    temp_pin: portal.userTempPinStatus(u.id),   // 1.1.52: status only, never the PIN
    notes: all('SELECT id, fact, ts FROM memory WHERE user_id=? ORDER BY id DESC', u.id),
    reminders: all('SELECT id, text, due, every_minutes FROM reminders WHERE user_id=? AND active=1 ORDER BY due', u.id) };     // 1.1.0: a person's chat is private: the admin does not read it here
});
on('POST', /^\/api\/users\/(\d+)\/approve$/, async (req, { m }) => ({ user: users.publicUser(approveAndWelcome(Number(m[1]))) }));
on('POST', /^\/api\/users\/(\d+)\/block$/, async (req, { m }) => ({ user: users.publicUser(users.block(Number(m[1]))) }));
on('POST', /^\/api\/users\/(\d+)\/remove$/, async (req, { m }) => { B.forgetUser(Number(m[1])); GB.forgetUser(Number(m[1])); return users.remove(Number(m[1])); });
on('POST', /^\/api\/users\/(\d+)$/, async (req, { m, b }) => ({ user: users.publicUser(users.updateUser(Number(m[1]), b)) }));
// 1.0.8: access until a date: { months: 1 } | { until: 'YYYY-MM-DD' } | { until: null } (no end)
on('POST', /^\/api\/users\/(\d+)\/access$/, async (req, { m, b }) => ({ user: users.publicUser(users.setAccessUntil(Number(m[1]), b || {})) }));
// 1.1.31: admin assigns credits (add a number, or set the exact balance)
on('POST', /^\/api\/users\/(\d+)\/credits$/, async (req, { m, b }) => {
  const bal = b.set !== undefined && b.set !== '' && b.set !== null
    ? CREDITS.setCredits(Number(m[1]), b.set, 'admin')
    : CREDITS.addCredits(Number(m[1]), b.add, 'admin');
  return { credits: CREDITS.statusFor(users.userById(Number(m[1]))), balance: bal };
});
// 1.1.52: admin-set temporary sign-in PIN for ONE person (regular sign-in, no
// sent OTP). A generated PIN is returned once here; a typed PIN never is.
on('POST', /^\/api\/users\/(\d+)\/temp-pin$/, async (req, { m, b }) =>
  portal.setUserTempPin(Number(m[1]), { pin: b.pin || '', generate: !!b.generate, expiry: b.expiry || '24h', one_time: !!b.one_time }, 'admin'));
on('POST', /^\/api\/users\/(\d+)\/temp-pin\/remove$/, async (req, { m }) =>
  portal.removeUserTempPin(Number(m[1]), 'admin'));
on('GET', /^\/api\/integrations$/, async () => ({ google: INTEG.googleSetup(), google_enabled: INTEG.googleEnabled(),
  google_login_enabled: INTEG.googleLoginEnabled(), google_login_ready: INTEG.googleLoginReady(),
  google_login_shown: portal.loginMethods().google, email_allowed: portal.emailAllowed() }));   // 1.1.25; 1.1.31 shown = email on + mail + key
on('POST', /^\/api\/integrations\/google$/, async (req, { b }) => ({ google: INTEG.setGoogleClient(b || {}) }));
on('POST', /^\/api\/integrations\/google\/verification$/, async (req, { b }) => (() => { const domain_verification = INTEG.setGoogleDomainVerification(b || {}); return { google: INTEG.googleSetup(), domain_verification }; })());   // 1.1.43
// 1.1.0: no "My chats" from the dashboard. The admin's own chats are reached only by signing in with his phone number
// (a code by text); the password sign-in opens the dashboard and nothing private.
// 1.0.8: speed — where the time of the last replies went
on('GET', /^\/api\/speed$/, async () => {
  const rows = all("SELECT id, user_id, created, updated, steps, timing FROM jobs WHERE status='done' AND timing IS NOT NULL ORDER BY id DESC LIMIT 30").map(r => ({ ...r, timing: JSON.parse(r.timing || '{}') }));
  const sent = all("SELECT created, sent_at FROM outbox WHERE status='sent' AND kind='reply' AND sent_at IS NOT NULL ORDER BY id DESC LIMIT 30");
  const avg = (a) => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null;
  return { jobs: rows, avg_ai_calls: avg(rows.map(r => r.timing.ai_calls || 0)), avg_think_ms: avg(rows.map(r => r.timing.total_ms || 0)), avg_queue_ms: avg(rows.map(r => r.timing.queued_ms || 0)), avg_send_ms: avg(sent.map(r => r.sent_at - r.created)) };
});
on('POST', /^\/api\/users\/(\d+)\/notes\/(\d+)\/delete$/, async (req, { m }) => ({ deleted: run('DELETE FROM memory WHERE id=? AND user_id=?', Number(m[2]), Number(m[1])).changes }));

// ---------- AI keys ----------
on('GET', /^\/api\/keys$/, async () => ({ keys: aikeys.listKeys(), presets: PRESETS, own_ai_allowed: aikeys.ownAiAllowed(),
  brain_key_policy: aikeys.defaultKeyPolicy() }));   // 1.1.25
on('POST', /^\/api\/keys$/, async (req, { b }) => ({ key: aikeys.addKey(b) }));
on('POST', /^\/api\/keys\/reorder$/, async (req, { b }) => ({ keys: aikeys.reorderKeys(b.ids) }));
on('POST', /^\/api\/keys\/(\d+)$/, async (req, { m, b }) => ({ key: aikeys.updateKey(Number(m[1]), b) }));
on('POST', /^\/api\/keys\/(\d+)\/delete$/, async (req, { m }) => { aikeys.removeKey(Number(m[1])); return { ok: true }; });
on('POST', /^\/api\/keys\/(\d+)\/move$/, async (req, { m, b }) => { aikeys.moveKey(Number(m[1]), b.dir); return { keys: aikeys.listKeys() }; });
on('POST', /^\/api\/keys\/(\d+)\/test$/, async (req, { m }) => testKeyById(Number(m[1])));
on('POST', /^\/api\/keys\/(\d+)\/wake$/, async (req, { m }) => ({ key: aikeys.wakeKey(Number(m[1])) }));

// ---------- settings ----------
on('GET', /^\/api\/settings$/, async () => { const s = allSettings(); const o = {}; for (const k of EDITABLE) o[k] = s[k]; return { settings: o, portal_url: cfg.publicUrl + '/me', admin_phones: users.adminPhones(), admin_username: setting('admin_username'), local_brain: LB.localStatus() }; });   // 1.1.54
// 1.1.54: small local brain — download once in background, test, remove
on('GET', /^\/api\/localbrain$/, async () => ({ local_brain: LB.localStatus() }));
on('POST', /^\/api\/localbrain\/download$/, async () => { LB.ensureLocalBrain('admin'); return { local_brain: LB.localStatus() }; });
on('POST', /^\/api\/localbrain\/test$/, async () => { const t = await LB.testLocalBrain('admin'); return { test: { ok: t.ok, words: t.words, answer: t.answer || '', seconds: t.seconds || 0 }, local_brain: LB.localStatus() }; });
on('POST', /^\/api\/localbrain\/remove$/, async (req, { b }) => ({ local_brain: b && b.model ? await LB.removeLocalModel(String(b.model), 'admin') : await LB.removeLocalBrain('admin') }));
on('POST', /^\/api\/settings$/, async (req, { b }) => {
  // 1.1.8: the on/off toggles (Google connect, own AI keys) post { settings: { … } } — the shape GET returns.
  // This handler only ever read flat keys, so a toggle showed "on/off" in green and saved NOTHING; on the
  // next visit it was back where it started ("I toggle it on and it's not getting saved"). Accept both shapes.
  if (b.settings && typeof b.settings === 'object') for (const k of Object.keys(b.settings)) if (b[k] === undefined) b[k] = b.settings[k];
  // 1.1.25: validate before saving anything — a bad Brain policy, or turning off the last way
  // people can sign in, must refuse with a clear message and change nothing.
  if (b.brain_key_policy !== undefined && !['system', 'own', 'both'].includes(String(b.brain_key_policy)))
    throw Object.assign(new Error('Unknown choice for whose AI keys answer'), { status: 400 });
  if (b.gen_video_aspect !== undefined && !['16:9', '9:16', '1:1'].includes(String(b.gen_video_aspect)))
    throw Object.assign(new Error('Video shape must be 16:9, 9:16 or 1:1.'), { status: 400 });
  if (b.gen_video_seconds !== undefined && !(Number(b.gen_video_seconds) >= 6 && Number(b.gen_video_seconds) <= 90))
    throw Object.assign(new Error('Video length must be between 6 and 90 seconds.'), { status: 400 });
  if (b.gen_video_scenes !== undefined && !['real_first', 'real_only', 'canvas_only'].includes(String(b.gen_video_scenes)))
    throw Object.assign(new Error('Video scenes must be: real scenes first, real scenes only, or canvas only.'), { status: 400 });
  if (b.gen_real_max_clips !== undefined && !(Number(b.gen_real_max_clips) >= 1 && Number(b.gen_real_max_clips) <= 8))
    throw Object.assign(new Error('Most real clips in one video must be between 1 and 8 (cost guard).'), { status: 400 });
  if (b.gen_real_clip_seconds !== undefined && !(Number(b.gen_real_clip_seconds) >= 3 && Number(b.gen_real_clip_seconds) <= 15))
    throw Object.assign(new Error('Real clip length must be between 3 and 15 seconds.'), { status: 400 });
  if (b.gen_real_resolution !== undefined && !['480p', '720p', '1080p'].includes(String(b.gen_real_resolution)))
    throw Object.assign(new Error('Real clip quality must be 480p, 720p or 1080p.'), { status: 400 });
  if (b.gen_real_video_order !== undefined && !String(b.gen_real_video_order).split(',').map(x => x.trim().toLowerCase()).filter(Boolean)
      .every(x => ['fal', 'gemini', 'replicate', 'custom'].includes(x)))
    throw Object.assign(new Error('Real-scene provider order may only name: fal, gemini, replicate, custom.'), { status: 400 });
  if (b.gen_free_video_order !== undefined && !String(b.gen_free_video_order).split(',').map(x => x.trim().toLowerCase()).filter(Boolean)
      .every(x => ['agnes', 'bigmodel', 'hfspace', 'hfwan', 'flow', 'kling', 'pixverse', 'local'].includes(x)))
    throw Object.assign(new Error('Free-scene order may only name: agnes, bigmodel, hfspace, hfwan, flow, kling, pixverse, local.'), { status: 400 });
  if (b.guest_browser_max !== undefined && !(Number(b.guest_browser_max) >= 1 && Number(b.guest_browser_max) <= 10))
    throw Object.assign(new Error('Guest browsers at the same time must be between 1 and 10.'), { status: 400 });
  if (b.guest_browser_idle_minutes !== undefined && !(Number(b.guest_browser_idle_minutes) >= 1 && Number(b.guest_browser_idle_minutes) <= 240))
    throw Object.assign(new Error('Guest browser idle close must be between 1 and 240 minutes.'), { status: 400 });
  if (b.gen_yiddish_speed !== undefined && !(Number(b.gen_yiddish_speed) >= 0.6 && Number(b.gen_yiddish_speed) <= 1.6))
    throw Object.assign(new Error('Yiddish voice speed must be between 0.6 and 1.6 (1 is normal).'), { status: 400 });
  // 1.1.54: local brain settings, validated before anything saves
  if (b.local_brain_routing !== undefined && !LB.ROUTINGS.includes(String(b.local_brain_routing)))
    throw Object.assign(new Error('Local brain routing must be: simple, more, fallback or off.'), { status: 400 });
  if (b.local_brain_model !== undefined && String(b.local_brain_model) !== '' && !LB.MODELS[String(b.local_brain_model)])
    throw Object.assign(new Error('Local brain model must be Feather (SmolLM2 360M), Mini (Qwen2.5 0.5B), Tiny (1.5B) or Better (3B).'), { status: 400 });
  if (b.local_brain_threads !== undefined && !(Number(b.local_brain_threads) >= 0 && Number(b.local_brain_threads) <= 16))
    throw Object.assign(new Error('Local brain threads must be 0 (auto) to 16. Auto leaves half the CPU for the app/browser/WhatsApp.'), { status: 400 });
  if (b.local_brain_context !== undefined && !(Number(b.local_brain_context) >= 1024 && Number(b.local_brain_context) <= 16384))
    throw Object.assign(new Error('Local brain context must be between 1024 and 16384 tokens.'), { status: 400 });
  if (b.local_brain_max_tokens !== undefined && !(Number(b.local_brain_max_tokens) >= 50 && Number(b.local_brain_max_tokens) <= 1000))
    throw Object.assign(new Error('Local brain answer length must be between 50 and 1000 tokens.'), { status: 400 });
  if (b.local_brain_timeout_seconds !== undefined && !(Number(b.local_brain_timeout_seconds) >= 5 && Number(b.local_brain_timeout_seconds) <= 180))
    throw Object.assign(new Error('Local brain timeout must be between 5 and 180 seconds (then it escalates to the big chain).'), { status: 400 });
  if (b.local_brain_concurrency !== undefined && !(Number(b.local_brain_concurrency) >= 1 && Number(b.local_brain_concurrency) <= 2))
    throw Object.assign(new Error('Local brain answers at the same time must be 1 or 2.'), { status: 400 });
  if (b.otp_source !== undefined && !['google', 'simplesender'].includes(String(b.otp_source)))
    throw Object.assign(new Error('Pick where login PINs are sent: Google Messages or SimpleSender.'), { status: 400 });
  if (['login_otp_enabled', 'login_password_enabled', 'login_google_enabled', 'email_login_enabled'].some(k => b[k] !== undefined)) {
    const pick = (k) => b[k] !== undefined ? String(b[k]) === '1' : setting(k) === '1';
    const emailWorks = pick('email_login_enabled') && MAIL.configured();
    const googleWorks = pick('login_google_enabled') && INTEG.googleSetup().ready && emailWorks;
    if (!pick('login_otp_enabled') && !pick('login_password_enabled') && !googleWorks)
      throw Object.assign(new Error(pick('login_google_enabled')
        ? 'Google sign-in is on, but it needs email sign-in on, outgoing email set up, and the one-time Google key before anyone can use it — so keep PIN or password sign-in on until then.'
        : 'Keep at least one way to sign in turned on (PIN, password, or Google), or nobody can get in.'), { status: 400 });
  }
  for (const k of EDITABLE) if (b[k] !== undefined) {
    let v = String(b[k] ?? '').slice(0, 2000);
    if (k === 'alert_webhook' && v && !/^https:\/\/[^\s]+$/.test(v)) throw Object.assign(new Error('The alert address must start with https://'), { status: 400 });
    if (k === 'timezone') { try { new Date().toLocaleString('en-US', { timeZone: v }); } catch { throw Object.assign(new Error('Unknown timezone'), { status: 400 }); } }
    if (k === 'portal_enabled') { portal.setEnabled(v === '1', 'admin'); continue; }
    if (k === 'whatsapp_connect_enabled') { WA.setEnabled(v === '1', 'admin'); continue; }   // 1.1.24: stops/starts the poll loops too
    if (k === 'juliet_enabled') { JULIET.setEnabled(v === '1', 'admin'); continue; }   // 1.1.48: stops/starts Juliet poll loops too
    if (k === 'guest_browser_enabled') { await GB.setEnabled(v === '1', 'admin'); continue; }   // 1.1.50: off closes open guest sessions
    if (k.startsWith('local_brain_')) {   // 1.1.54: model/engine shape changed -> stop; it restarts lazily with the new settings
      const changed = setting(k) !== v;
      setSetting(k, v);
      if (changed && ['local_brain_enabled', 'local_brain_model', 'local_brain_threads', 'local_brain_context', 'local_brain_concurrency'].includes(k))
        await LB.stopLocalServer();
      if (k === 'local_brain_enabled' && v === '1') setSetting('local_brain_paused_until', '0');   // turning it on clears an auto-pause
      continue;
    }
    if (k === 'connection_texts' && !['once', 'off', 'every'].includes(v)) throw Object.assign(new Error('Unknown choice for the connection texts'), { status: 400 });
    setSetting(k, v);
  }
  if (b.admin_phones !== undefined) {
    const list = String(b.admin_phones).split(/[,;\n]+/).map(x => x.trim()).filter(Boolean).map(x => users.normalizePhone(x));
    if (list.some(x => !x)) throw Object.assign(new Error('A phone number is not right; use +1 646 555 0100'), { status: 400 });
    setSetting('admin_phones', list.join(','));
  }
  audit('admin', 'settings.saved', Object.keys(b).join(', '));
  return { ok: true };
});
on('POST', /^\/api\/password$/, async (req, { b }) => {
  if (auth.hasPassword()) { try { auth.passwordLogin(setting('admin_username'), b.current, clientIp(req)); } catch { throw Object.assign(new Error('The current password is not right'), { status: 400 }); } }
  auth.setPassword(b.password, b.username || null);
  return { ok: true, signed_out: true };
});
// 1.1.24: the admin's temporary login password (any number, a few minutes — for when Messages is down)
on('GET', /^\/api\/temp-login$/, async () => ({ temp: portal.tempStatus() }));
on('POST', /^\/api\/temp-login$/, async (req, { b }) => ({ temp: portal.setTempPassword(b.password, b.minutes, 'admin') }));
on('POST', /^\/api\/temp-login\/cancel$/, async () => ({ temp: portal.cancelTempPassword('admin') }));
// 1.1.24: who has WhatsApp connected (status only, never a token)
on('GET', /^\/api\/whatsapp$/, async () => ({ enabled: WA.enabled(), people: WA.adminList() }));
// 1.1.48: who connected Juliet (status/names/masked only, never a key/secret/URL) + per-user disable/test
on('GET', /^\/api\/juliet$/, async () => ({ enabled: JULIET.enabled(), people: JULIET.adminList() }));
on('POST', /^\/api\/juliet\/(\d+)\/disable$/, async (req, { m, b }) => ({ enabled: JULIET.enabled(), people: JULIET.adminSetDisabled(Number(m[1]), !!b.disabled, 'admin') }));
on('POST', /^\/api\/juliet\/(\d+)\/test$/, async (req, { m }) => { const r = await JULIET.adminTest(Number(m[1]), 'admin'); return { enabled: JULIET.enabled(), people: r.people, test: r.test }; });
// 1.1.48: Juliet incoming webhook (open: unguessable per-user URL token routes +
// authenticates; whsec_ HMAC verified inside when the person saved one)
on('POST', /^\/webhooks\/juliet\/([A-Za-z0-9_-]{16,80})$/, async (req, { m, b }) =>
  JULIET.handleWebhook(m[1], b || {}, { rawBody: req.__rawBody || '', headers: req.headers }), { open: true });
// 1.1.31: SimpleSender setup (key tested on entry) + outgoing email setup (tested on entry)
on('GET', /^\/api\/simplesender$/, async () => ({ simplesender: SS.status() }));
on('POST', /^\/api\/simplesender$/, async (req, { b }) => ({ simplesender: await SS.saveConfig(b || {}, 'admin') }));
on('POST', /^\/api\/simplesender\/test$/, async () => { const test = await SS.testConnection('admin'); return { simplesender: { ...SS.status(), test } }; });
on('POST', /^\/api\/simplesender\/webhook-secret$/, async () => ({ simplesender: SS.generateWebhookSecret('admin') }));
// 1.1.46: admin visibility/control of private per-user SimpleSender accounts
on('POST', /^\/api\/simplesender\/private\/(\d+)\/disable$/, async (req, { m, b }) => ({ simplesender: SS.adminSetPrivateDisabled(Number(m[1]), !!b.disabled, 'admin') }));
on('POST', /^\/api\/simplesender\/private\/(\d+)\/test$/, async (req, { m }) => ({ simplesender: await SS.adminTestPrivate(Number(m[1]), 'admin') }));
on('GET', /^\/api\/email$/, async () => ({ email: MAIL.status() }));
on('POST', /^\/api\/email$/, async (req, { b }) => ({ email: await MAIL.saveConfig(b || {}, 'admin') }));
on('POST', /^\/api\/email\/test$/, async (req, { b }) => MAIL.testSend(b.to, 'admin'));
// 1.1.31: SimpleSender incoming webhook (open: the shared secret, when the
// provider sends one, is checked inside; unknown shapes are logged in Activity)
on('POST', /^\/webhooks\/simplesender$/, async (req, { b, url }) => SS.handleWebhook(b || {}, {
  secretCandidate: req.headers['x-webhook-secret'] || url.searchParams.get('secret')
    || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '',
}), { open: true });
// 1.1.46: each private owner gets their own webhook URL (unguessable token in
// the address itself, shown only on their page) — routing + auth in one.
on('POST', /^\/webhooks\/simplesender\/private\/([A-Za-z0-9_-]{16,80})$/, async (req, { m, b, url }) => SS.handleWebhook(b || {}, {
  privateToken: m[1],
  secretCandidate: req.headers['x-webhook-secret'] || url.searchParams.get('secret')
    || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '',
}), { open: true });
on('POST', /^\/api\/backup$/, async () => ({ file: path.basename(backup('manual')) }));
// ---------- updates (1.0.1) ----------
on('GET', /^\/api\/update$/, async () => upd.info());
on('POST', /^\/api\/update\/auto$/, async (req, { b }) => { const on = !!b.on; upd.setAuto(on); audit('admin', 'update.auto', on ? 'on' : 'off'); return upd.info(); });
on('POST', /^\/api\/update\/check$/, async () => upd.info({ fresh: true }));
on('GET', /^\/api\/update\/log$/, async () => ({ log: upd.logTail(40), ...(await upd.info()) }));
// 1.0.3: where updates come from (saved for the root updater too; https only)
on('POST', /^\/api\/update\/source$/, async (req, { b }) => {
  let v; try { v = upd.setSource(b.url); } catch (e) { throw new auth.AuthError(400, e.message); }
  audit('admin', 'update.source', v || 'default'); return { ok: true, ...upd.sourceInfo() };
});
on('POST', /^\/api\/update\/source\/reset$/, async () => { upd.resetSource(); audit('admin', 'update.source', 'default'); return { ok: true, ...upd.sourceInfo() }; });
on('POST', /^\/api\/update\/now$/, async () => { upd.requestNow(); audit('admin', 'update.now', ''); return { ok: true, words: 'Update started. The dashboard reloads by itself in a minute or two.' }; });

// ---------- the person's own web chat (1.0.2): /me — its own cookie, never the admin's ----------
const ucookie = () => `Path=/; HttpOnly; SameSite=Strict${isHttps() ? '; Secure' : ''}`;
const U = (method, re, fn, o = {}) => on(method, re, fn, { user: true, ...o });
// 1.1.28 (FLS's final word, reversing 1.1.26): a people's sign-in — temporary password,
// PIN, own password, Google — is a PEOPLE'S session only, even for the admin's own number.
// It never sets an admin cookie. The Admin option is shown on their page, but clicking it
// goes to /admin, where admin opens only with username + password or the texted admin code.
function userLoginReply(req, s, via) {
  const cookies = [`msa_uid=${s.id}; Max-Age=${Math.floor(portal.SESSION_TTL / 1000)}; ${ucookie()}`];
  return { __headers: { 'Set-Cookie': cookies }, ok: true, csrf: s.csrf, is_admin: false, go: '/me' };
}
U('GET', /^\/api\/u\/me$/, async (req, { usession }) => usession ? portal.me(usession)
  : { signed_in: false, enabled: portal.enabled(), product: setting('assistant_name') || PRODUCT, login: portal.loginMethods() }, { open: true });   // 1.1.25: only the sign-in ways the admin allows are shown
U('POST', /^\/api\/u\/login\/code$/, async (req, { b }) => portal.requestCode(b.phone, clientIp(req), b.via || null, CH ? CH.status().state : 'stopped'), { open: true });
// 1.1.24: create new account (phone + name; approval per the admin switch) and temporary-password login
U('POST', /^\/api\/u\/create-account$/, async (req, { b }) =>
  portal.createAccountWithEmail(b.phone, b.name, clientIp(req), { email: b.email || '', password: b.password || '' }), { open: true });   // 1.1.28 terms on first login; 1.1.31 optional email+password
U('POST', /^\/api\/u\/create-account\/verify$/, async (req, { b }) => {
  const r = portal.verifyCreateAccount(b || {}, clientIp(req), req.headers['user-agent']);
  if (r.id) { const reply = userLoginReply(req, r, 'email account creation'); return { ...reply, message: r.message }; }
  return r;
}, { open: true });
U('POST', /^\/api\/u\/login\/email-password$/, async (req, { b }) => {
  const s = portal.loginWithEmailPassword(b.email, b.password, clientIp(req), req.headers['user-agent']);
  return userLoginReply(req, s, 'email + password');
}, { open: true });
U('POST', /^\/api\/u\/login\/email-code$/, async (req, { b }) => portal.requestEmailCode(b.email, clientIp(req)), { open: true });
U('POST', /^\/api\/u\/login\/email-code\/verify$/, async (req, { b }) => {
  const s = portal.verifyEmailCode(b.email, b.code, clientIp(req), req.headers['user-agent']);
  return userLoginReply(req, s, 'email code');
}, { open: true });
U('POST', /^\/api\/u\/password-reset$/, async (req, { b }) => portal.requestPasswordReset(b.email, clientIp(req)), { open: true });
U('POST', /^\/api\/u\/password-reset\/confirm$/, async (req, { b }) =>
  portal.confirmPasswordReset(b.email, b.code, b.password, clientIp(req)), { open: true });
U('POST', /^\/api\/u\/email$/, async (req, { usession, b }) => portal.linkEmail(usession.user_id, b.email));
U('POST', /^\/api\/u\/email\/verify$/, async (req, { usession, b }) => portal.verifyEmail(usession.user_id, b.code, clientIp(req)));
U('POST', /^\/api\/u\/email\/remove$/, async (req, { usession }) => portal.removeEmail(usession.user_id));
U('POST', /^\/api\/u\/login\/temp$/, async (req, { b }) => {
  const s = portal.loginWithTemp(b.phone, b.password, clientIp(req), req.headers['user-agent']);
  return userLoginReply(req, s, 'temporary password');   // 1.1.28: people's sign-in only, never admin
}, { open: true });
// 1.1.52: regular sign-in with the admin-set per-person temporary PIN (no OTP
// sent). People's session only, never admin — even for the admin's own number.
U('POST', /^\/api\/u\/login\/user-temp-pin$/, async (req, { b }) => {
  const s = portal.loginWithUserTempPin(b.phone, b.pin, clientIp(req), req.headers['user-agent']);
  return userLoginReply(req, s, 'temporary PIN (admin-set)');
}, { open: true });
// 1.1.24: connect WhatsApp with the person's own agent token (sealed, never shown back)
U('GET', /^\/api\/u\/whatsapp$/, async (req, { usession }) => ({ whatsapp: WA.status(usession.user_id) }));
U('GET', /^\/api\/u\/memory$/, async (req, { usession }) => ({ notes: all('SELECT id, fact, ts FROM memory WHERE user_id=? ORDER BY id DESC LIMIT 200', usession.user_id) }));   // 1.1.37: what I remember about you
U('POST', /^\/api\/u\/memory\/(\d+)\/delete$/, async (req, { usession, m }) => ({ deleted: run('DELETE FROM memory WHERE id=? AND user_id=?', Number(m[1]), usession.user_id).changes }));
U('POST', /^\/api\/u\/whatsapp$/, async (req, { usession, b }) => ({ whatsapp: await WA.connect(usession.user_id, b.token) }));
U('POST', /^\/api\/u\/whatsapp\/resume$/, async (req, { usession }) => ({ whatsapp: await WA.checkNow(usession.user_id) }));
U('POST', /^\/api\/u\/whatsapp\/check$/, async (req, { usession }) => ({ whatsapp: await WA.checkNow(usession.user_id) }));
U('POST', /^\/api\/u\/whatsapp\/pair$/, async (req, { usession }) => ({ whatsapp: await WA.pairNow(usession.user_id) }));   // 1.1.35 pairing window
U('POST', /^\/api\/u\/whatsapp\/reread$/, async (req, { usession }) => ({ whatsapp: await WA.reread(usession.user_id) }));
U('POST', /^\/api\/u\/whatsapp\/test$/, async (req, { usession }) => ({ whatsapp: { ...WA.status(usession.user_id), test: await WA.testConnection(usession.user_id) } }));
U('POST', /^\/api\/u\/whatsapp\/disconnect$/, async (req, { usession }) => ({ whatsapp: WA.disconnect(usession.user_id) }));
// 1.1.48: connect Juliet with the person's own jul_ agent key (sealed, tested on entry)
U('GET', /^\/api\/u\/juliet$/, async (req, { usession }) => ({ juliet: JULIET.status(usession.user_id) }));
U('POST', /^\/api\/u\/juliet$/, async (req, { usession, b }) => ({ juliet: await JULIET.connect(usession.user_id, { key: b.key || '', webhookSecret: b.webhook_secret }) }));
U('POST', /^\/api\/u\/juliet\/check$/, async (req, { usession }) => ({ juliet: await JULIET.checkNow(usession.user_id) }));
U('POST', /^\/api\/u\/juliet\/test$/, async (req, { usession }) => ({ juliet: { ...JULIET.status(usession.user_id), test: await JULIET.testConnection(usession.user_id) } }));
U('POST', /^\/api\/u\/juliet\/disconnect$/, async (req, { usession }) => ({ juliet: JULIET.disconnect(usession.user_id) }));
// 1.1.46: own private SimpleSender account (only when the admin mode allows it)
U('GET', /^\/api\/u\/simplesender$/, async (req, { usession }) => ({ simplesender: SS.userStatus(usession.user_id) }));
U('POST', /^\/api\/u\/simplesender$/, async (req, { usession, b }) => ({ simplesender: await SS.savePrivate(usession.user_id, b || {}, 'user#' + usession.user_id) }));
U('POST', /^\/api\/u\/simplesender\/test$/, async (req, { usession }) => ({ simplesender: await SS.testPrivate(usession.user_id, 'user#' + usession.user_id) }));
U('POST', /^\/api\/u\/simplesender\/refresh-credits$/, async (req, { usession }) => ({ simplesender: await SS.refreshPrivateCredits(usession.user_id, 'user#' + usession.user_id) }));   // 1.1.49 live credits left
U('POST', /^\/api\/u\/simplesender\/disconnect$/, async (req, { usession }) => ({ simplesender: SS.disconnectPrivate(usession.user_id, 'user#' + usession.user_id) }));
U('POST', /^\/api\/u\/simplesender\/webhook-secret$/, async (req, { usession }) => ({ simplesender: SS.generatePrivateWebhookSecret(usession.user_id, 'user#' + usession.user_id) }));
U('POST', /^\/api\/u\/simplesender\/allowlist$/, async (req, { usession, b }) => ({ simplesender: SS.addAllowlist(usession.user_id, b || {}, 'user#' + usession.user_id) }));
U('POST', /^\/api\/u\/simplesender\/allowlist\/(\d+)\/remove$/, async (req, { usession, m }) => ({ simplesender: SS.removeAllowlist(usession.user_id, Number(m[1]), 'user#' + usession.user_id) }));
U('POST', /^\/api\/u\/login\/verify$/, async (req, { b }) => {
  const s = portal.verifyCode(b.phone, b.code, clientIp(req), req.headers['user-agent']);
  return userLoginReply(req, s, 'one-time PIN');
}, { open: true });
U('POST', /^\/api\/u\/logout$/, async (req, { usid }) => { portal.endSession(usid); return { __headers: { 'Set-Cookie': `msa_uid=; Max-Age=0; ${ucookie()}` }, ok: true }; }, { open: true });
U('GET', /^\/api\/u\/chat$/, async (req, { usession, url }) => {
  const chatId = CHATS.resolveChatId(usession.user_id, Number(url.searchParams.get('chat')) || null);
  return { items: portal.chat(usession.user_id, Number(url.searchParams.get('after')) || 0, 200, Number(url.searchParams.get('before')) || 0, chatId),
    now: Date.now(), oldest: portal.oldestTs(usession.user_id, chatId), chat_id: chatId, chats: CHATS.listChats(usession.user_id) };
});
// 1.1.27: multiple chats — list, create, rename, make default (text & WhatsApp), delete (archive)
U('GET', /^\/api\/u\/chats$/, async (req, { usession }) => ({ chats: CHATS.listChats(usession.user_id) }));
U('POST', /^\/api\/u\/chats$/, async (req, { usession, b }) => ({ chat: CHATS.publicChat(CHATS.createChat(usession.user_id, b.title || '', { makeDefault: !!b.make_default })), chats: CHATS.listChats(usession.user_id) }));
U('POST', /^\/api\/u\/chats\/(\d+)\/rename$/, async (req, { usession, m, b }) => ({ chat: CHATS.publicChat(CHATS.renameChat(usession.user_id, Number(m[1]), b.title || '')), chats: CHATS.listChats(usession.user_id) }));
U('POST', /^\/api\/u\/chats\/(\d+)\/default$/, async (req, { usession, m }) => ({ chat: CHATS.publicChat(CHATS.setDefaultChat(usession.user_id, Number(m[1]))), chats: CHATS.listChats(usession.user_id) }));
U('POST', /^\/api\/u\/chats\/(\d+)\/delete$/, async (req, { usession, m }) => { CHATS.archiveChat(usession.user_id, Number(m[1])); return { ok: true, chats: CHATS.listChats(usession.user_id) }; });
// 1.1.27: My stuff — their own media + projects/sites, only theirs
U('GET', /^\/api\/u\/stuff$/, async (req, { usession }) => portal.myStuff(usession.user_id));
// 1.0.8: Connect accounts (his own Google…), and "Manage system" for the admin
U('GET', /^\/api\/u\/connections$/, async (req, { usession }) => ({ connections: INTEG.list(usession.user_id), google_ready: INTEG.googleEnabled() && INTEG.googleSetup().ready, google_enabled: INTEG.googleEnabled() }));
U('POST', /^\/api\/u\/connect\/google$/, async (req, { usession }) => INTEG.startGoogle(usession.user_id, '/me'));
U('POST', /^\/api\/u\/connections\/(\d+)\/remove$/, async (req, { usession, m }) => INTEG.disconnect(usession.user_id, m[1]));
// 1.1.25: sign in with phone + own password; set/change/remove it in the Login section
const uSessionCookie = (s) => ({ 'Set-Cookie': `msa_uid=${s.id}; Max-Age=${Math.floor(portal.SESSION_TTL / 1000)}; ${ucookie()}` });
U('POST', /^\/api\/u\/login\/password$/, async (req, { b }) => {
  const s = portal.loginWithPassword(b.phone, b.password, clientIp(req), req.headers['user-agent']);
  return userLoginReply(req, s, 'own password');
}, { open: true });
U('POST', /^\/api\/u\/password$/, async (req, { usession, b }) => portal.setUserPassword(usession.user_id, b.password, b.current));
U('POST', /^\/api\/u\/password\/remove$/, async (req, { usession, b }) => portal.clearUserPassword(usession.user_id, b.current));
// 1.1.25: Sign in with Google (identity first, then linked to a proven phone number)
U('POST', /^\/api\/u\/login\/google$/, async () => {
  if (!portal.emailAllowed()) throw Object.assign(new Error('Google sign-in needs email sign-in turned on and outgoing email set up first.'), { status: 409 });
  return INTEG.startGoogleLogin();
}, { open: true });
U('POST', /^\/api\/u\/login\/google\/link-code$/, async (req, { b, ck }) =>
  portal.requestGoogleLinkCode(ck.msa_glink, b.phone, clientIp(req), b.via || null, CH ? CH.status().state : 'stopped'), { open: true });
U('POST', /^\/api\/u\/login\/google\/link$/, async (req, { b, ck }) => {
  const r = portal.linkGoogle(ck.msa_glink, b || {}, clientIp(req), req.headers['user-agent']);
  const clear = `msa_glink=; Max-Age=0; ${ucookie()}`;
  if (r.pending) return { __headers: { 'Set-Cookie': clear }, ok: true, pending: true, message: r.message };
  const reply = userLoginReply(req, r, 'Google');
  reply.__headers['Set-Cookie'].push(clear);
  return reply;
}, { open: true });
// 1.1.4: a person's own AI keys (the brain) + their secure vault
U('GET', /^\/api\/u\/aikeys$/, async (req, { usession }) => ({ allowed: aikeys.ownAiAllowed(), brain: aikeys.brainStatus(usession.user_id),
  keys: aikeys.listUserKeys(usession.user_id), presets: PRESETS.map(p => ({ id: p.id, label: p.label, help: p.help })) }));
U('POST', /^\/api\/u\/aikeys$/, async (req, { usession, b }) => ({ key: aikeys.addUserKey(usession.user_id, b || {}) }));
U('POST', /^\/api\/u\/aikeys\/(\d+)\/remove$/, async (req, { usession, m }) => aikeys.removeUserKey(usession.user_id, m[1]));
U('GET', /^\/api\/u\/vault$/, async (req, { usession }) => { VAULT.assertVaultEnabled(); return { entries: VAULT.listEntries(usession.user_id), card_enabled: VAULT.cardEnabled() }; });
U('POST', /^\/api\/u\/vault$/, async (req, { usession, b }) => { VAULT.assertVaultEnabled(); return { entry: VAULT.addEntry(usession.user_id, b || {}) }; });
U('POST', /^\/api\/u\/vault\/(\d+)\/remove$/, async (req, { usession, m }) => { VAULT.assertVaultEnabled(); return VAULT.removeEntry(usession.user_id, m[1]); });
U('POST', /^\/api\/u\/vault\/(\d+)\/update$/, async (req, { usession, m, b }) => { VAULT.assertVaultEnabled(); return { entry: VAULT.updateEntry(usession.user_id, m[1], b || {}) }; });   // 1.1.49 edit in the Secure Vault section
U('POST', /^\/api\/u\/vault\/(\d+)\/test$/, async (req, { usession, m }) => { VAULT.assertVaultEnabled(); return { test: VAULT.testEntry(usession.user_id, m[1]) }; });   // 1.1.49 sealed/usable check, never shows the secret
// 1.1.50: the person's own guest browser (own session only, admin switch +
// per-person override). Frame = live screenshot stream; act = their input.
U('GET', /^\/api\/u\/browser$/, async (req, { usession, url }) => ({ browser: await GB.status(usession.user_id, { open: url.searchParams.get('open') === '1', device: { width: Number(url.searchParams.get('w')) || 0, height: Number(url.searchParams.get('h')) || 0, mobile: url.searchParams.get('mobile') === '1' } }) }));   // 1.1.51: render at the looking screen's size
U('GET', /^\/api\/u\/browser\/frame$/, async (req, { usession }) => {
  const jpg = await GB.frame(usession.user_id);
  return { __raw: jpg, __type: 'image/jpeg', __headers: { 'Cache-Control': 'no-store' } };
});
U('POST', /^\/api\/u\/browser\/act$/, async (req, { usession, b }) => ({ browser: await GB.act(usession.user_id, b || {}) }));
U('POST', /^\/api\/u\/browser\/upload$/, async (req, { usession, b }) => ({ browser: await GB.upload(usession.user_id, b || {}) }));
U('POST', /^\/api\/u\/browser\/ask$/, async (req, { usession, b }) => {
  GB.assertAllowed(usession.user_id);
  if (!GB.assistantHelp()) throw Object.assign(new Error('Assistant help in the guest browser is turned off by the admin.'), { status: 403 });
  const text = String(b.text || '').trim().slice(0, 2000);
  if (!text) throw Object.assign(new Error('Ask something about this page first.'), { status: 400 });
  if (!portal.canSend(usession.user_id)) throw Object.assign(new Error('Too many messages in a minute. Wait a moment.'), { status: 429 });
  await GB.openSession(usession.user_id);
  const r = await handleWebText(users.userById(usession.user_id),
    `[Guest browser help — I am looking at my own guest browser tab and asking you to see/help with the page open there. Use guest_browser_see first, then guest_browser_act only as I ask. My request:] ${text}`,
    b.chat_id ? Number(b.chat_id) : null, null);
  return { ok: true, action: r.action, note: 'Asked. The answer comes in Chat — you can watch the page here while the assistant works.' };
});
// 1.1.26: the one-time secure entry link (open: the token IS the proof; it signs nobody in)
// 1.1.26: bulk message (preview + explicit confirm), analytics, terms/privacy.
on('POST', /^\/api\/bulk\/preview$/, async (req, { b }) => BULK.preview(b || {}));
on('POST', /^\/api\/bulk\/send$/, async (req, { b }) => BULK.send(b || {}, 'admin'));
on('GET', /^\/api\/bulk$/, async () => ({ recent: BULK.recent(10) }));
on('GET', /^\/api\/analytics$/, async (req, { url }) => ANALYTICS.analytics(url.searchParams.get('range') || '7'));
// 1.1.44: live monitor — accounts, tasks now, CPU/server, global brain, usage today
on('GET', /^\/api\/monitor$/, async () => MONITOR.monitor({ messages: messagesStatus(), browser: B.stats(), guest_browser: GB.stats() }));
// 1.1.45: Image & Video generator — provider status, external voice/video keys (tested on entry), route test
on('GET', /^\/api\/generate$/, async () => ({ generate: GEN.genAdminStatus() }));
on('POST', /^\/api\/generate\/keys$/, async (req, { b }) => { const r = await GEN.saveGenKeys(b || {}, 'admin'); return { generate: r.status, results: r.results }; });
on('POST', /^\/api\/generate\/test$/, async () => ({ test: await GEN.testPictureRoutes('admin'), generate: GEN.genAdminStatus() }));
on('POST', /^\/api\/generate\/free-test$/, async () => ({ test: await GEN.testFreeRoutes(), generate: GEN.genAdminStatus() }));
// 1.1.53: Yiddish voice (Avremi, local/free) — download once in background, test sample, remove
on('POST', /^\/api\/generate\/yiddish\/download$/, async () => { YV.ensureYiddish('admin'); return { yiddish: YV.yiddishStatus(), generate: GEN.genAdminStatus() }; });
on('POST', /^\/api\/generate\/yiddish\/test$/, async () => {
  const t = await YV.testYiddish('admin');
  let sample = null;
  if (t.ok) { const m = saveMedia(t.buf, { userId: null, ext: t.ext, name: 'yiddish-voice-sample.' + t.ext, kind: 'audio', mime: t.ext === 'mp3' ? 'audio/mpeg' : 'audio/wav', direction: 'out' }); sample = m.url; }
  return { test: { ok: t.ok, words: t.words, seconds: Math.round(t.seconds || 0), sample }, yiddish: YV.yiddishStatus(), generate: GEN.genAdminStatus() };
});
on('POST', /^\/api\/generate\/yiddish\/remove$/, async () => ({ yiddish: YV.removeYiddish('admin'), generate: GEN.genAdminStatus() }));
on('POST', /^\/api\/security\/unblock$/, async (req, { b }) => SECURITY.unblock(String(b.ip || ''), 'admin'));   // 1.1.44
on('GET', /^\/api\/terms$/, async () => TERMS.current());
on('POST', /^\/api\/terms$/, async (req, { b }) => TERMS.publish(b || {}, 'admin'));
U('GET', /^\/api\/u\/terms$/, async () => TERMS.current(), { open: true });   // the create-account popup reads it before sign-in
U('POST', /^\/api\/u\/terms\/agree$/, async (req, { usession }) => TERMS.recordAgree(usession.user_id, 'app'));
on('GET', /^\/api\/vault-entry\/([A-Za-z0-9_-]{20,80})$/, async (req, { m }) => VAULT.entryLinkInfo(m[1]), { open: true });
on('POST', /^\/api\/vault-entry\/([A-Za-z0-9_-]{20,80})$/, async (req, { m, b }) => VAULT.redeemEntryLink(m[1], b || {}), { open: true });
// 1.1.28: Manage system no longer grants admin from a people's session. The Admin option
// on the person's page links to /admin; admin opens only with the admin code / password there.
U('POST', /^\/api\/u\/manage$/, async () => {
  throw Object.assign(new Error('Admin opens only at /admin — sign in there with the admin code or username + password.'), { status: 403, go: '/admin' });
});
on('GET', /^\/oauth\/google\/callback$/, async (req, { url }) => {
  const q = Object.fromEntries(url.searchParams);
  try {
    const r = await INTEG.finishGoogle(q);
    if (r.login) {   // 1.1.25: Sign in with Google — straight in if linked, else prove the number first
      const s = portal.googleLogin(r, clientIp(req), req.headers['user-agent']);
      if (s.needs_phone) return { __raw: Buffer.from(''), __status: 302, __headers: {
        Location: '/me?google=link', 'Set-Cookie': `msa_glink=${s.link_token}; Max-Age=900; ${ucookie()}` } };
      const reply = userLoginReply(req, s, 'Google');
      return { __raw: Buffer.from(''), __status: 302, __headers: {
        Location: '/me', 'Set-Cookie': reply.__headers['Set-Cookie'] } };
    }
    return { __raw: Buffer.from(''), __status: 302, __headers: { Location: r.back + '?connected=google#accounts' } };
  }
  catch (e) { log('google', 'connect/login failed:', redact(e.message));
    return { __raw: Buffer.from(''), __status: 302, __headers: { Location: '/me?connect_error=' + encodeURIComponent(redact(e.message).slice(0, 160)) + '#accounts' } }; }
}, { open: true });
U('POST', /^\/api\/u\/send$/, async (req, { usession, b }) => {
  const text = String(b.text || '').trim().slice(0, 4000);
  // 1.1.41: attach files / recorded voice notes from the /me composer (any type)
  const rawMedia = Array.isArray(b.media) ? b.media.slice(0, 4) : [];
  const media = [];
  for (const m of rawMedia) {
    const data = String(m?.data || '');
    if (!data) continue;
    const bytes = Math.floor(data.length * 3 / 4);
    if (bytes > 15 * 1024 * 1024) throw Object.assign(new Error('That file is too big (15 MB max per file).'), { status: 413 });
    const name = String(m.name || 'attachment').slice(0, 120);
    const mime = String(m.mime || '').slice(0, 80);
    const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio'
      : mime.startsWith('video/') ? 'video' : mime === 'application/pdf' ? 'pdf' : 'file';
    media.push({ data, name, mime, kind });
  }
  if (!text && !media.length) throw Object.assign(new Error('Type a message or attach a file first.'), { status: 400 });
  if (!portal.canSend(usession.user_id)) throw Object.assign(new Error('Too many messages in a minute. Wait a moment.'), { status: 429 });
  const r = await handleWebText(users.userById(usession.user_id), text, b.chat_id ? Number(b.chat_id) : null, media);
  return { ok: true, action: r.action };
});

// ---------- sites (1.0.2) ----------
function sitesPage() {
  const waiting = SITES.waitingForAdmin().map(r => { const u = users.userById(r.user_id); return { id: r.id, user: u ? users.publicUser(u).label : '#' + r.user_id, user_id: r.user_id, site: r.site,
    url: SITES.siteUrl(r.public_name), preview: SITES.previewUrl(r), shot: r.shot_token ? `/m/${r.shot_token}/site.png` : null, since: r.updated }; });
  const people = users.listUsers('approved').map(u => ({ id: u.id, label: u.label, allowed: SITES.allowed(u.id), chosen: (users.userById(u.id).sites_allowed === 1), used: SITES.usageText(u.id) }));
  return { settings: SITES.config(), waiting, sites: SITES.listSites(), people };
}
on('GET', /^\/api\/sites$/, async () => sitesPage());
on('POST', /^\/api\/sites\/settings$/, async (req, { b }) => { SITES.setConfig(b, 'admin'); return sitesPage(); });
on('POST', /^\/api\/sites\/people\/(\d+)$/, async (req, { m, b }) => { SITES.setAllowed(Number(m[1]), !!b.allowed, 'admin'); return sitesPage(); });
on('POST', /^\/api\/sites\/requests\/(\d+)\/(approve|reject)$/, async (req, { m }) => ({ ...(await adminDecide(Number(m[1]), m[2] === 'approve', 'admin (dashboard)')), ...sitesPage() }));
on('POST', /^\/api\/sites\/(\d+)\/unpublish$/, async (req, { m }) => { adminUnpublish(Number(m[1]), 'admin (dashboard)'); return sitesPage(); });

// published sites, private previews, private pictures/files: never the dashboard's own headers or cookies
function serveSitesPaths(req, res, url) {
  const p = url.pathname;
  if (p === '/sites' || p.startsWith('/sites/')) return serveSite(req, res, SITES.dirs.sites());
  let m = /^\/preview\/([A-Za-z0-9_-]{20,40})(\/.*)?$/.exec(p);
  if (m) {
    const r = SITES.requestByPreview(m[1]);
    if (!r || !fs.existsSync(SITES.stagingDir(r.id))) { const b = Buffer.from(notFoundPage(p, null)); res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': b.length, 'Content-Security-Policy': SANDBOX, 'Cache-Control': 'no-store' }); res.end(b); return true; }
    return serveTree(req, res, SITES.stagingDir(r.id), `/preview/${m[1]}/`, m[2]);
  }
  m = /^\/m\/([A-Za-z0-9_-]{20,40})(?:\/[^/]*)?$/.exec(p);
  if (m) {
    const r = SITES.mediaByToken(m[1]);
    if (!r) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return true; }
    const ext = path.extname(r.file).toLowerCase();
    // 1.1.41: pictures, audio/voice notes, video and PDFs play/view inline in the
    // chat (correct type, no attachment); anything else is a plain download.
    const inline = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
      '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav',
      '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.pdf': 'application/pdf' }[ext];
    const buf = fs.readFileSync(r.file);
    const headers = { 'Content-Type': inline || 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': SANDBOX, 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
      'Accept-Ranges': 'bytes',
      ...(inline ? {} : { 'Content-Disposition': `attachment; filename="${String(r.name || 'file.txt').replace(/[^A-Za-z0-9._-]/g, '_')}"` }) };
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range && req.method !== 'HEAD') {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), buf.length - 1) : buf.length - 1;
      if (start > end || start >= buf.length) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${buf.length}` });
      return res.end(buf.subarray(start, end + 1));
    }
    res.writeHead(200, { ...headers, 'Content-Length': buf.length });
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
  }
  return false;
}

// ---------- Google Messages connection (live view) ----------
on('GET', /^\/api\/messages\/status$/, async () => messagesStatus());
on('GET', /^\/api\/messages\/screen$/, async () => { const jpg = CH ? await CH.screen() : null; if (!jpg) return { __raw: Buffer.alloc(0), __status: 204 }; return { __raw: Buffer.from(jpg), __type: 'image/jpeg', __headers: { 'X-MSA-Fields': JSON.stringify(CH.lastFields || {}), 'Cache-Control': 'no-store' } }; });
on('POST', /^\/api\/messages\/input$/, async (req, { b }) => { if (b.type === 'text') audit('admin', 'messages.typed', `${String(b.text || '').length} characters into the Messages browser`); if (b.type === 'pair') audit('admin', 'messages.pair', 'started pairing (QR code)'); return CH.input(b); });
on('POST', /^\/api\/messages\/restart$/, async () => { audit('admin', 'messages.restart', ''); return CH.restart(); });
on('POST', /^\/api\/messages\/signout$/, async () => { audit('admin', 'messages.signout', 'Google sign-in and pairing removed'); return CH.signOut(); });


// 1.1.41: public Privacy Policy + Terms pages (no login). Google's OAuth consent
// screen requires a public privacy policy URL (and a terms URL); these serve the
// same admin-edited text as the agreement popup, so there is one source of truth.
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function legalPage(kind) {
  const cur = TERMS.current();
  const name = setting('assistant_name') || PRODUCT;
  const title = kind === 'privacy' ? 'Privacy Policy' : 'Terms of Use';
  const text = kind === 'privacy' ? cur.privacy_text : cur.terms_text;
  const contact = String(setting('smtp_from') || '').trim();
  const updated = cur.updated_at ? new Date(cur.updated_at).toISOString().slice(0, 10) : null;
  const blocks = String(text).split(/\n{2,}/).map(b => b.trim()).filter(Boolean)
    .filter((b, i) => !(i === 0 && b.toLowerCase() === title.toLowerCase()))
    .map(b => `<p>${escHtml(b).replace(/\n/g, '<br>')}</p>`).join('\n      ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)} — ${escHtml(name)}</title>
<meta name="description" content="${escHtml(title)} for ${escHtml(name)}, an AI assistant you use by text, WhatsApp, or its web page.">
<link rel="icon" href="/icon-192.png">
<link rel="stylesheet" href="/style.css?v=${encodeURIComponent(VERSION)}">
</head>
<body class="legal">
<header><img class="logo" src="/icon-192.png" alt=""><span id="brand">${escHtml(name)}</span></header>
<main class="legalmain">
  <div class="card legalcard">
    <h1>${escHtml(title)}</h1>
    <p class="muted small">${escHtml(name)} · Version ${cur.version}${updated ? ` · Last updated ${updated}` : ''}</p>
      ${blocks}
    ${contact ? `<p>Contact: <a href="mailto:${escHtml(contact)}">${escHtml(contact)}</a></p>` : ''}
    <p class="legalnav"><a href="/">Home</a> · <a href="/about">About</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Use</a></p>
  </div>
</main>
</body>
</html>
`;
}

// 1.1.41: public About page — Google OAuth verification checks that the app
// homepage clearly describes the app and why Google access is requested.
function aboutPage() {
  const name = setting('assistant_name') || PRODUCT;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>About ${escHtml(name)}</title>
<meta name="description" content="${escHtml(name)} is a multi-user AI assistant people use by text, WhatsApp, or its web page.">
<link rel="icon" href="/icon-192.png">
<link rel="stylesheet" href="/style.css?v=${encodeURIComponent(VERSION)}">
</head>
<body class="legal">
<header><img class="logo" src="/icon-192.png" alt=""><span id="brand">${escHtml(name)}</span></header>
<main class="legalmain">
  <div class="card legalcard">
    <h1>About ${escHtml(name)}</h1>
    <p>${escHtml(name)} is a multi-user AI assistant that people use by <b>texting</b> (SMS/RCS), on <b>WhatsApp</b>, or on its web page — built for people who mostly have no internet access, so answers are given in full in the chat. It answers questions, looks things up, keeps notes, long-term memory and reminders, sends pictures and voice notes as files, and — only after the person confirms — places orders for them.</p>
    <h2>Why Google access is requested</h2>
    <p><b>Sign in with Google</b> uses only the person's Google account email address and basic profile to prove who they are and link that identity to their phone-number account.</p>
    <p><b>Connect Google</b> is optional. A person who connects their own Google account can ask the assistant to manage their own <b>Google Calendar</b> (see, add, change, delete events), <b>Google Drive</b> (find, download, upload, folders, trash), <b>Google Contacts</b> (find, add, update), <b>Google Tasks</b> (see, add, complete, delete), <b>YouTube</b> (search, channel, their videos, upload), <b>Google Sheets</b> (read and write) and <b>Google Docs</b> (read, create, add text) — by text or WhatsApp, because many users have no internet or apps. Gmail is not accessed. Every change happens only after that person replies YES to a confirmation question naming exactly what will change. That data is used only for that person, never sold or shared, and they can disconnect at any time.</p>
    <p class="legalnav"><a href="/">Sign in</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Use</a></p>
  </div>
</main>
</body>
</html>
`;
}
function serveLegal(req, res, p) {
  if (p === '/privacy-policy' || p === '/privacy/' || p === '/terms/') {
    res.writeHead(302, { Location: p.startsWith('/privacy') ? '/privacy' : '/terms', 'Cache-Control': 'no-store' }); res.end(); return true;
  }
  if (p !== '/privacy' && p !== '/terms' && p !== '/about') return false;
  let body; try { body = Buffer.from(p === '/about' ? aboutPage() : legalPage(p === '/privacy' ? 'privacy' : 'terms')); }
  catch { return false; }   // database not open yet (first seconds of boot): caller answers "starting"
  send(res, 200, req.method === 'HEAD' ? Buffer.alloc(0) : body,
    { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'public, max-age=300' });
  return true;
}

// 1.1.43: Google domain-verification HTML file (no login — Google fetches it).
// Serves the admin-pasted file name + exact content at the site root.
function serveGoogleVerification(req, res, p) {
  let v; try { v = INTEG.googleDomainVerification(); } catch { return false; }   // DB not open yet (boot)
  if (!v.file_name || p !== '/' + v.file_name) return false;
  const body = Buffer.from(v.file_content);
  send(res, 200, req.method === 'HEAD' ? Buffer.alloc(0) : body,
    { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  return true;
}

// ---------- static ----------
function serveStatic(req, res, p) {
  // 1.1.28: the admin login/dashboard lives at /admin (same page; the page itself shows
  // the admin sign-in there). Assets are relative, so /admin/ redirects to /admin below.
  const rel = p === '/' || p === '/admin' ? 'index.html' : (p === '/me' || p === '/me/') ? 'me.html' : /^\/vault-entry\/[A-Za-z0-9_-]{20,80}$/.test(p) ? 'vault.html' : p === '/favicon.ico' ? 'icon-192.png' : p.slice(1);
  if (!/^[a-z0-9._-]+$/i.test(rel)) return false;
  const f = path.join(PUBLIC, rel);
  if (!fs.existsSync(f)) return false;
  const ext = path.extname(f);
  let body = fs.readFileSync(f);
  // 1.0.3: every page asks for its files with ?v=<version>, so a phone can never mix a new page with an old cached
  // style, script or logo (1.0.2 on a phone showed the old logo full width and an old "Checking…").
  if (ext === '.html' || ext === '.webmanifest' || ext === '.js') body = Buffer.from(body.toString('utf8').replaceAll('__V__', encodeURIComponent(VERSION)));
  // 1.1.43: Google domain-verification meta tag on the homepage head.
  if (rel === 'index.html') {
    try { const code = INTEG.googleDomainVerification().meta_code;
      if (code) body = Buffer.from(body.toString('utf8').replace(/<meta charset="utf-8">/i,
        '<meta charset="utf-8">\n<meta name="google-site-verification" content="' + escHtml(code) + '">'));
    } catch {}   // DB not open yet (boot): homepage still loads, meta appears once booted
  }
  send(res, 200, body, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache' });
  return true;
}

let BOOTED = false;   // 1.1.9: main() opens the port BEFORE startApp runs (see main), so the first seconds answer "starting" instead of nothing
export function handler() {
  return async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let reqBody = null;   // 1.1.44: for security fail accounting (account name only, never the secret)
    try {
      if (!BOOTED) {
        // 1.1.9: while the app is still starting (the Messages browser launch is the slow part), the port is
        // already open: /healthz answers, the dashboard page itself loads, and data calls get a clean
        // "starting" they can retry — instead of the Bad Gateway the proxy showed for the whole launch,
        // on every restart and every update, forever if the launch hung.
        if (url.pathname === '/healthz') return send(res, 200, { ok: true, starting: true, product: PRODUCT, version: VERSION });
        if ((req.method === 'GET' || req.method === 'HEAD') && serveGoogleVerification(req, res, url.pathname)) return;   // 1.1.43
        if ((req.method === 'GET' || req.method === 'HEAD') && serveLegal(req, res, url.pathname)) return;   // 1.1.41: public even while starting
        if (req.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/oauth/') && !/^\/(sites|preview|m)(\/|$)/.test(url.pathname)) { if (serveStatic(req, res, url.pathname)) return; }
        return send(res, 503, { error: 'starting' }, { 'Retry-After': '2' });
      }
      // 1.1.44 cyber-security: blocked IPs, scanner probing, attack payloads, request floods.
      // The temporary-PIN sign-in and /healthz are never IP-blocked (no false lockout of the admin).
      {
        const ip = clientIp(req);
        const exempt = url.pathname === '/api/u/login/temp' || url.pathname === '/healthz';
        if (!exempt && SECURITY.blockedUntil(ip)) return send(res, 403, { error: 'This address is temporarily blocked after too many wrong tries. Try again later, or ask the admin to unblock it.' });
        if (!/^\/(sites|preview|m)(\/|$)/.test(url.pathname) && SECURITY.checkRequest(ip, req.method, url.pathname, req.url))
          return send(res, 403, { error: 'Blocked.' });
      }
      if (/^\/(sites|preview|m)(\/|$)/.test(url.pathname)) {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' }); return res.end('Method not allowed'); }
        if (serveSitesPaths(req, res, url)) return;
        const nf = Buffer.from(notFoundPage(url.pathname, null)); res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': nf.length, 'Content-Security-Policy': SANDBOX }); return res.end(nf);
      }
      if (req.method === 'GET' && url.pathname === '/admin/') { res.writeHead(302, { Location: '/admin', 'Cache-Control': 'no-store' }); return res.end(); }   // 1.1.28
      if ((req.method === 'GET' || req.method === 'HEAD') && serveGoogleVerification(req, res, url.pathname)) return;   // 1.1.43: verification file, no login
      if ((req.method === 'GET' || req.method === 'HEAD') && serveLegal(req, res, url.pathname)) return;   // 1.1.41: /privacy + /terms, no login
      if (req.method === 'GET' && !url.pathname.startsWith('/api/') && url.pathname !== '/healthz' && !url.pathname.startsWith('/oauth/')) { if (serveStatic(req, res, url.pathname)) return; return send(res, 404, 'Not found'); }
      const r = routes.find(x => x.method === req.method && x.re.test(url.pathname));
      if (!r) return send(res, 404, { error: 'Not found' });
      const ck = cookies(req);
      // admin routes read only the admin cookie; the person's web chat (1.0.2) reads only its own cookie
      const sid = r.user ? null : ck.msa_sid, usid = r.user ? ck.msa_uid : null;
      const session = r.user ? null : auth.sessionFrom(sid);
      const usession = r.user ? portal.sessionFrom(usid) : null;
      const who = r.user ? usession : session;
      if (!r.open && !who) return send(res, 401, { error: r.user && !portal.enabled() ? 'The web chat is turned off by the admin.' : 'Please sign in' });
      if (req.method !== 'GET' && !url.pathname.startsWith('/webhooks/')) {   // 1.1.48: provider webhooks carry no Origin/CSRF
        const origin = req.headers.origin;
        if (origin && origin !== 'null' && new URL(origin).host !== req.headers.host && new URL(origin).host !== new URL(cfg.publicUrl).host) return send(res, 403, { error: 'Wrong origin' });
        if (origin === 'null') return send(res, 403, { error: 'Wrong origin' });
        if (!r.open && req.headers['x-csrf-token'] !== who.csrf) return send(res, 403, { error: 'Please reload the page' });
      }
      const b = req.method === 'POST' ? await body(req, url.pathname === '/api/u/send' ? 22 * 1024 * 1024 : url.pathname === '/api/u/browser/upload' ? 12 * 1024 * 1024 : 64 * 1024) : {};   // 1.1.41 attachments; 1.1.50 guest upload (8 MB cap inside)
      reqBody = b;
      const out = await r.fn(req, { m: url.pathname.match(r.re), b, url, session, sid, usession, usid, ck, rawBody: req.__rawBody || '' });
      // 1.1.44: a good sign-in clears the wrong-try count; admin sign-in from a new IP is noted
      if (/^\/api\/(login\/(verify|password)|u\/login\/(verify|password|temp|user-temp-pin|email-password|email-code\/verify))$/.test(url.pathname)) {
        SECURITY.clearFails(clientIp(req));
        if (url.pathname.startsWith('/api/login/')) SECURITY.noteAdminSession(clientIp(req), req.headers['user-agent']);
      }
      if (out && out.__raw) return send(res, out.__status || 200, out.__raw, { 'Content-Type': out.__type || 'application/octet-stream', ...(out.__headers || {}) });
      if (out && out.__status === 204) { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end(); }
      const headers = (out && out.__headers) || {};
      if (out && out.__headers) delete out.__headers;
      send(res, 200, out ?? { ok: true }, headers);
    } catch (e) {
      const status = e.status || (e instanceof auth.AuthError ? e.status : 500);
      // 1.1.44: wrong login/PIN/code tries count toward the IP block (default 10 -> 1 hour)
      if ((status === 401 || status === 403 || status === 429) && /^\/api\/(login\/(verify|password)|u\/login\/(verify|password|temp|user-temp-pin|email-password|email-code\/verify)|u\/password-reset\/confirm)$/.test(url.pathname)) {
        try { SECURITY.recordFail(clientIp(req), url.pathname.includes('verify') || url.pathname.includes('confirm') || url.pathname.includes('pin') ? 'pin/code' : 'login',
          (reqBody && (reqBody.phone || reqBody.email || reqBody.username)) || ''); } catch {}
      }
      if (status >= 500) log('http', req.method, url.pathname, 'failed:', e.stack || e.message);
      send(res, status, { error: redact(status >= 500 ? 'Something went wrong: ' + e.message : e.message) });
    }
  };
}

export async function main({ channel = null, port = cfg.port, host = cfg.host } = {}) {
  // 1.1.13: a stray async error must NEVER take the whole server down. On FLS's server one orphaned
  // filechooser promise (attachAndSend) rejected unhandled and Node killed the process on every media
  // send — systemd restarted it 77+ times, which looked like "the server goes down every few minutes".
  // Log it and keep serving; the line in the log names the culprit for a real fix.
  if (!globalThis.__msaSafetyNet) {
    globalThis.__msaSafetyNet = true;
    process.on('unhandledRejection', (e) => { try { log('server', 'unhandled rejection — kept running:', String(e && e.message || e).slice(0, 300)); } catch {} });
    process.on('uncaughtException', (e) => { try { log('server', 'uncaught exception — kept running:', String(e && e.message || e).slice(0, 300)); } catch {} });
  }
  const srv = http.createServer(handler());
  await new Promise(r => srv.listen(port, host, r));   // 1.1.9: listen first — see the BOOTED guard in handler()
  let app;
  try { app = await startApp({ channel }); } catch (e) { srv.close(); throw e; }
  CH = app.channel; BOOTED = true;
  LB.warmLocalBrain();   // 1.1.54: background model load, never blocks boot
  log('http', `${PRODUCT} ${VERSION} listening on ${host}:${srv.address().port}`);
  const stop = async () => { srv.close(); srv.closeAllConnections?.();
    await Promise.race([Promise.allSettled([app.stop(), LB.stopLocalServer(), GB.shutdown().then(() => B.shutdown())]), new Promise(r => setTimeout(r, 8000))]); };   // 1.1.44: shutdown never hangs
  return { server: srv, port: srv.address().port, channel: CH, stop };
}

// 1.0.1: started through the /opt/messageassistant/current symlink, argv[1] and APP_DIR differ as strings
// (APP_DIR is the real releases/<version> path), so compare real paths. 1.0.0 compared plain paths and never started.
function isEntry() {
  if (!process.argv[1]) return false;
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(process.argv[1]) === real(path.join(APP_DIR, 'src', 'server.js'));
}
if (isEntry()) {
  const s = await main();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { log('http', 'stopping'); await s.stop().catch(() => {}); process.exit(0); });
}
