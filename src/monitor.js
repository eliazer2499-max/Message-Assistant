// 1.1.44: live usage monitor for the admin dashboard (FLS: "see the usage on
// the assistant. Like accounts active tasks now and more. I will be able to
// monitor the usage and CPU and global brain.").
// Everything here is read from data the system already records (users, jobs,
// outbox, usage, audit, ai_keys) plus cheap os/process sampling. No secret
// value ever leaves: AI keys are the masked publicKey() shape. A person's
// message text is NOT shown — who / channel / when / how long only.
import os from 'node:os';
import fs from 'node:fs';
import * as SECURITY from './security.js';
import { all, get, now, setting } from './db.js';
import { cfg, VERSION } from './config.js';
import * as aikeys from './aikeys.js';
import { genSummary } from './generate.js';   // 1.1.45 generation jobs
import { localStatus } from './localbrain.js';   // 1.1.54 small local brain

const DAY = 86400000;
const dayStr = (t) => { try { return new Date(t).toLocaleDateString('en-CA', { timeZone: setting('timezone') || 'America/New_York' }); } catch { return new Date(t).toISOString().slice(0, 10); } };
const label = (r) => (r && (r.name || (r.phone && !String(r.phone).startsWith('conv:') ? r.phone : ''))) || ('#' + (r && r.id));
const chanWord = (c) => c === 'whatsapp' ? 'WhatsApp' : c === 'web' ? 'App chat' : c === 'simplesender' ? 'SimpleSender' : c === 'juliet' ? 'Juliet' : 'Text';

// ---- CPU sampling: % since the previous sample (process + whole machine).
// First call has no previous sample, so it reports the process average since
// start; after that (the page refreshes every few seconds) it is live.
let lastCpu = null;
function cpuSample() {
  const t = now();
  const proc = process.cpuUsage();                       // microseconds
  const cpus = os.cpus() || [];
  let idle = 0, total = 0;
  for (const c of cpus) { for (const k in c.times) total += c.times[k]; idle += c.times.idle; }
  let processPct = null, systemPct = null;
  if (lastCpu && t > lastCpu.t) {
    const wallUs = (t - lastCpu.t) * 1000;
    processPct = Math.round(((proc.user + proc.system) - lastCpu.procUs) / wallUs * 1000) / 10;
    const dTotal = total - lastCpu.total, dIdle = idle - lastCpu.idle;
    if (dTotal > 0) systemPct = Math.round((1 - dIdle / dTotal) * 1000) / 10;
  } else if (process.uptime() > 0) {
    processPct = Math.round((proc.user + proc.system) / (process.uptime() * 1e6) * 1000) / 10;
  }
  lastCpu = { t, procUs: proc.user + proc.system, idle, total };
  return { process_pct: processPct, system_pct: systemPct, cores: cpus.length || null,
    load: os.loadavg().map(x => Math.round(x * 100) / 100) };
}

function serverInfo(extras) {
  const mem = process.memoryUsage();
  let disk = null;
  try {
    const s = fs.statfsSync(cfg.dataDir);
    disk = { free_bytes: Number(s.bavail) * Number(s.bsize), total_bytes: Number(s.blocks) * Number(s.bsize) };
    disk.used_pct = disk.total_bytes ? Math.round((1 - disk.free_bytes / disk.total_bytes) * 1000) / 10 : null;
  } catch { /* disk unknown on this platform — shown as such, never invented */ }
  const totalMem = os.totalmem(), freeMem = os.freemem();
  return {
    version: VERSION, node: process.version, platform: `${os.type()} ${os.release()}`,
    uptime_seconds: Math.round(process.uptime()), system_uptime_seconds: Math.round(os.uptime()),
    cpu: cpuSample(),
    memory: { process_rss_bytes: mem.rss, process_heap_bytes: mem.heapUsed,
      system_used_bytes: totalMem - freeMem, system_total_bytes: totalMem,
      system_used_pct: totalMem ? Math.round((totalMem - freeMem) / totalMem * 1000) / 10 : null },
    disk,
    public_url: cfg.publicUrl,
    messages: extras.messages || null,               // Google Messages pairing state (the texting channel)
    health: 'ok',                                     // this answer itself proves the app + database respond
  };
}

function accounts(t) {
  const today = dayStr(t);
  const activeToday = get('SELECT COUNT(DISTINCT user_id) AS n FROM usage WHERE day=? AND messages>0', today).n;
  const active7 = get('SELECT COUNT(DISTINCT user_id) AS n FROM usage WHERE day>=? AND messages>0', dayStr(t - 6 * DAY)).n;
  const recent = all(`SELECT id, name, phone, status, last_seen, last_channel FROM users
    WHERE last_seen>=? ORDER BY last_seen DESC LIMIT 12`, t - 15 * 60000)
    .map(u => ({ id: u.id, label: label(u), status: u.status, last_seen: u.last_seen, channel: chanWord(u.last_channel) }));
  const wa = all("SELECT whatsapp_status AS s, COUNT(*) AS n FROM users WHERE whatsapp_status IS NOT NULL AND whatsapp_status<>'disconnected' GROUP BY whatsapp_status");
  const waBy = Object.fromEntries(wa.map(r => [r.s, r.n]));
  let googleConnected = 0, googleLinked = 0;
  try {
    googleConnected = get("SELECT COUNT(DISTINCT user_id) AS n FROM connections WHERE provider='google' AND status='connected'").n;
    googleLinked = get('SELECT COUNT(*) AS n FROM users WHERE google_sub IS NOT NULL').n;
  } catch {}
  return {
    total: get('SELECT COUNT(*) AS n FROM users').n,
    approved: get("SELECT COUNT(*) AS n FROM users WHERE status='approved'").n,
    waiting: get("SELECT COUNT(*) AS n FROM users WHERE status='pending'").n,
    blocked: get("SELECT COUNT(*) AS n FROM users WHERE status='blocked'").n,
    paused: get('SELECT COUNT(*) AS n FROM users WHERE paused=1').n,
    active_today: activeToday, active_7d: active7,
    active_now: recent.filter(u => u.last_seen >= t - 5 * 60000).length,   // seen in the last 5 minutes
    recent,
    channels: {
      whatsapp_connected: waBy.connected || 0,
      whatsapp_waiting: (waBy.waiting || 0) + (waBy.pairing || 0),
      whatsapp_problem: Object.entries(waBy).filter(([s]) => !['connected', 'waiting', 'pairing'].includes(s)).reduce((a, [, n]) => a + n, 0),
      simplesender_users: get("SELECT COUNT(*) AS n FROM users WHERE last_channel='simplesender'").n,
      juliet_connected: (() => { try { return get("SELECT COUNT(*) AS n FROM users WHERE juliet_status='connected' AND COALESCE(juliet_disabled,0)=0").n; } catch { return 0; } })(),   // 1.1.48
      juliet_waiting: (() => { try { return get("SELECT COUNT(*) AS n FROM users WHERE juliet_status='waiting'").n; } catch { return 0; } })(),
      juliet_problem: (() => { try { return get("SELECT COUNT(*) AS n FROM users WHERE juliet_status='error' OR COALESCE(juliet_disabled,0)=1 AND juliet_status IS NOT NULL").n; } catch { return 0; } })(),
      juliet_last_error: (() => { try { const r = get("SELECT juliet_error FROM users WHERE juliet_error IS NOT NULL AND juliet_error<>'' ORDER BY juliet_last_poll_at DESC LIMIT 1"); return r ? r.juliet_error : ''; } catch { return ''; } })(),
      google_connected: googleConnected, google_signin_linked: googleLinked,
      own_ai_keys_people: (() => { try { return get('SELECT COUNT(DISTINCT user_id) AS n FROM ai_keys WHERE user_id>0').n; } catch { return 0; } })(),
    },
  };
}

function tasksNow(t, extras) {
  const jobRow = (j) => ({ id: j.id, who: label(j), user_id: j.user_id, channel: chanWord(j.channel),
    status: j.status, created: j.created, started: j.updated, elapsed_ms: Math.max(0, t - (j.status === 'running' ? j.updated : j.created)),
    has_media: !!j.media, steps: j.steps || 0 });
  const jobs = all(`SELECT j.id, j.user_id, j.status, j.channel, j.created, j.updated, j.media, j.steps, u.name, u.phone
    FROM jobs j JOIN users u ON u.id=j.user_id WHERE j.status IN ('running','queued','waiting') ORDER BY j.id LIMIT 40`).map(jobRow);
  const counts = Object.fromEntries(all("SELECT status, COUNT(*) AS n FROM jobs WHERE status IN ('running','queued','waiting') GROUP BY status").map(r => [r.status, r.n]));
  const mediaJobs = jobs.filter(j => j.has_media);
  const outbox = all(`SELECT o.id, o.user_id, o.kind, o.channel, o.status, o.tries, o.created, o.media, o.error, u.name, u.phone
    FROM outbox o LEFT JOIN users u ON u.id=o.user_id WHERE o.status IN ('queued','sending','unconfirmed') ORDER BY o.priority, o.id LIMIT 30`)
    .map(o => ({ id: o.id, who: o.user_id ? label({ id: o.user_id, name: o.name, phone: o.phone }) : '—', kind: o.kind,
      channel: chanWord(o.channel), status: o.status, tries: o.tries || 0, created: o.created,
      elapsed_ms: Math.max(0, t - o.created), has_media: !!o.media, error: o.error || null }));
  const outCounts = Object.fromEntries(all("SELECT status, COUNT(*) AS n FROM outbox WHERE status IN ('queued','sending','unconfirmed','failed') GROUP BY status").map(r => [r.status, r.n]));
  const reminders = all(`SELECT r.id, r.user_id, r.text, r.due, r.every_minutes, u.name, u.phone FROM reminders r
    JOIN users u ON u.id=r.user_id WHERE r.active=1 AND r.due<=? ORDER BY r.due LIMIT 20`, t + DAY)
    .map(r => ({ id: r.id, who: label({ id: r.user_id, name: r.name, phone: r.phone }), text: String(r.text || '').slice(0, 120),
      due: r.due, overdue: r.due <= t, repeats: r.every_minutes > 0 }));
  const waitingYes = [];
  try {
    for (const o of all(`SELECT o.id, o.summary, o.total_text, o.created, o.expires, u.id AS uid, u.name, u.phone FROM orders o
      JOIN users u ON u.id=o.user_id WHERE o.status='pending_confirmation' ORDER BY o.id LIMIT 20`))
      waitingYes.push({ kind: 'order', id: o.id, who: label({ id: o.uid, name: o.name, phone: o.phone }),
        summary: o.summary, total: o.total_text || '', created: o.created, expires: o.expires });
  } catch {}
  try {
    for (const g of all(`SELECT g.id, g.summary, g.created, g.expires, u.id AS uid, u.name, u.phone FROM google_actions g
      JOIN users u ON u.id=g.user_id WHERE g.status='pending_confirmation' ORDER BY g.id LIMIT 20`))
      waitingYes.push({ kind: 'google', id: g.id, who: label({ id: g.uid, name: g.name, phone: g.phone }),
        summary: g.summary, total: '', created: g.created, expires: g.expires });
  } catch {}
  return {
    brain: { running: counts.running || 0, queued: counts.queued || 0, waiting_for_ai: counts.waiting || 0,
      max_parallel: Math.max(1, Math.min(6, parseInt(setting('max_parallel'), 10) || 2)), jobs },
    media_jobs: mediaJobs,
    browser: { ...(extras.browser || { open_users: 0, running: 0, waiting: 0 }),
      limit: Math.max(1, Math.min(5, parseInt(setting('browser_parallel'), 10) || 3)) },   // running/waiting vs the limit
    guest_browser: extras.guest_browser || { enabled: false, open: 0, people: [] },   // 1.1.50 who has a guest browser open, domain, idle
    outbox: { pending: (outCounts.queued || 0) + (outCounts.sending || 0) + (outCounts.unconfirmed || 0),
      failed_total: outCounts.failed || 0, items: outbox },
    reminders_due: reminders,
    waiting_yes: waitingYes,
  };
}

function brain(t) {
  const today = dayStr(t);
  const dayStart = t - DAY;   // recorded calls in the last 24h (timing rows carry no day column)
  // 1.1.44 (FLS: "Brain = AI tokens"): tokens in/out/total per key, from the
  // recorded call timings (real provider counts from this version; older
  // calls have no token fields and count as requests only).
  const blank = () => ({ requests: 0, tokens_in: 0, tokens_out: 0, tokens_total: 0, estimated_calls: 0 });
  const byKeyId = new Map(), byKeyName = new Map();
  const agg = (map, key, c) => { const a = map.get(key) || blank(); a.requests++;
    a.tokens_in += c.tokens_in || 0; a.tokens_out += c.tokens_out || 0;
    a.tokens_total += c.tokens_total || ((c.tokens_in || 0) + (c.tokens_out || 0));
    if (c.tokens_estimated) a.estimated_calls++; map.set(key, a); };
  let ownCalls = 0, systemCalls = 0;
  // 1.1.54: local brain answers today/7d + average time, from the same timings
  const localAgg = { today: 0, last7d: 0, ms_today: 0, ms_7d: 0 };
  for (const j of all("SELECT created, timing FROM jobs WHERE created>=? AND timing IS NOT NULL", t - 7 * DAY)) {
    let tm; try { tm = JSON.parse(j.timing || '{}'); } catch { continue; }
    for (const c of tm.calls || []) {
      if (c.local) { localAgg.last7d++; localAgg.ms_7d += c.ms || 0;
        if (j.created >= dayStart) { localAgg.today++; localAgg.ms_today += c.ms || 0; } }
      if (c.key_id) agg(byKeyId, Number(c.key_id), c);
      if (c.key) agg(byKeyName, c.key, c);
      if (j.created >= dayStart) { if (c.own) ownCalls++; else if (!c.local) systemCalls++; }
    }
  }
  const shape = (k, owner) => ({ id: k.id, name: k.name, kind: k.kind, kind_label: k.kind_label, model: k.effective_model,
    masked: k.masked, status: k.status, active: k.active, in_use: k.in_use,
    resting_until: k.resting_until, resting_until_text: k.resting_until_text,
    last_used: k.last_used, last_ok: k.last_ok, last_error: k.last_error, last_error_at: k.last_error_at, problem: k.problem,
    requests_7d: (byKeyId.get(k.id) || byKeyName.get(k.name) || blank()).requests,
    tokens_7d: (() => { const a = byKeyId.get(k.id) || byKeyName.get(k.name) || blank();
      return { in: a.tokens_in, out: a.tokens_out, total: a.tokens_total, estimated_calls: a.estimated_calls }; })(),
    owner: owner || null });
  const system = aikeys.listKeys().map(k => shape(k, null));
  let own = [];
  try {
    const owners = new Map(all('SELECT id, name, phone FROM users').map(u => [u.id, label(u)]));
    own = all('SELECT id, user_id FROM ai_keys WHERE user_id>0 ORDER BY user_id, position, id')
      .map(r => { const row = aikeys.keyRow(r.id); return row ? shape(aikeys.publicKey(row), owners.get(r.user_id) || ('#' + r.user_id)) : null; })
      .filter(Boolean);
  } catch {}
  const tokSum = (where, ...a) => get(`SELECT COALESCE(SUM(model_calls),0) AS calls, COALESCE(SUM(tokens),0) AS total,
    COALESCE(SUM(tokens_in),0) AS tin, COALESCE(SUM(tokens_out),0) AS tout FROM usage WHERE ${where}`, ...a);
  const usageToday = tokSum('day=?', today);
  const usage7 = tokSum('day>=?', dayStr(t - 6 * DAY));
  const topTokens = (where, ...a) => all(`SELECT u.id, u.name, u.phone, SUM(x.tokens) AS total,
      SUM(x.tokens_in) AS tin, SUM(x.tokens_out) AS tout, SUM(x.model_calls) AS calls
    FROM usage x JOIN users u ON u.id=x.user_id WHERE ${where} GROUP BY u.id ORDER BY total DESC LIMIT 8`, ...a)
    .map(r => ({ label: label(r), tokens_in: r.tin || 0, tokens_out: r.tout || 0, tokens_total: r.total || 0, model_calls: r.calls || 0 }));
  const answering = system.find(k => k.in_use) || own.find(k => k.in_use) || null;
  return {
    answering_now: answering ? { name: answering.name, kind_label: answering.kind_label, model: answering.model, owner: answering.owner } : null,
    system_keys: system, own_keys: own,
    today: { model_calls: usageToday.calls,
      tokens_in: usageToday.tin, tokens_out: usageToday.tout, tokens_total: usageToday.total,
      own_key_calls_24h: ownCalls, system_key_calls_24h: systemCalls },
    last7d: { model_calls: usage7.calls, tokens_in: usage7.tin, tokens_out: usage7.tout, tokens_total: usage7.total },
    top_token_users_today: topTokens('x.day=?', today),
    top_token_users_7d: topTokens('x.day>=?', dayStr(t - 6 * DAY)),
    tokens_note: 'Real provider counts from 1.1.44; a call whose provider sent no count is estimated and labeled. Totals before 1.1.44 were estimates without in/out split.',
    key_switches_today: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='brain.switch'", dayStart).n,
    local: { ...localStatus(), answers_today: localAgg.today, answers_7d: localAgg.last7d,
      avg_ms_today: localAgg.today ? Math.round(localAgg.ms_today / localAgg.today) : null,
      avg_ms_7d: localAgg.last7d ? Math.round(localAgg.ms_7d / localAgg.last7d) : null,
      escalations_today: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='brain.local_escalated'", dayStart).n,
      escalations_7d: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='brain.local_escalated'", t - 7 * DAY).n },
  };
}

function usageToday(t) {
  const today = dayStr(t), dayStart = t - DAY;
  const totals = get(`SELECT COALESCE(SUM(messages),0) AS messages, COALESCE(SUM(replies),0) AS replies,
    COALESCE(SUM(model_calls),0) AS model_calls, COALESCE(SUM(tokens),0) AS tokens FROM usage WHERE day=?`, today);
  const inBy = Object.fromEntries(all("SELECT COALESCE(channel,'text') AS c, COUNT(*) AS n FROM jobs WHERE created>=? GROUP BY c", dayStart).map(r => [r.c, r.n]));
  const outBy = Object.fromEntries(all("SELECT COALESCE(channel,'text') AS c, COUNT(*) AS n FROM outbox WHERE sent_at>=? AND status='sent' GROUP BY c", dayStart).map(r => [r.c, r.n]));
  const channels = ['text', 'whatsapp', 'web', 'simplesender', 'juliet'].map(c => ({ channel: c, label: chanWord(c), in: inBy[c] || 0, out: outBy[c] || 0 }));   // 1.1.48 juliet in/out
  let creditsSpent = 0;
  try { creditsSpent = Math.round(all("SELECT delta FROM credit_ledger WHERE ts>=? AND delta<0", dayStart).reduce((a, r) => a - r.delta, 0) * 100) / 100; } catch {}
  const top = all(`SELECT u.id, u.name, u.phone, x.messages, x.model_calls FROM usage x JOIN users u ON u.id=x.user_id
    WHERE x.day=? ORDER BY x.messages DESC LIMIT 8`, today)
    .map(r => ({ label: label(r), messages: r.messages || 0, model_calls: r.model_calls || 0 }));
  return {
    totals, channels,
    media_sent_24h: get("SELECT COUNT(*) AS n FROM outbox WHERE sent_at>=? AND status='sent' AND media IS NOT NULL", dayStart).n,
    media_received_24h: get('SELECT COUNT(*) AS n FROM jobs WHERE created>=? AND media IS NOT NULL', dayStart).n,
    credits_spent_24h: creditsSpent,
    top_users_today: top,
    failures_24h: {
      sends_failed: get("SELECT COUNT(*) AS n FROM outbox WHERE created>=? AND status='failed'", dayStart).n,
      brain_switches: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='brain.switch'", dayStart).n,
      whatsapp_problems: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action LIKE 'whatsapp.%' AND action<>'whatsapp.connected'", dayStart).n,
      juliet_problems: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action LIKE 'juliet.%' AND action NOT IN ('juliet.connected','juliet.message_received','juliet.webhook_received','juliet.poll_result')", dayStart).n,
      reactions_missed: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='reaction.not_landed'", dayStart).n,
    },
  };
}

/** The whole live picture in one answer. extras: { messages, browser } from server.js. */
export function monitor(extras = {}) {
  const t = now();
  return { at: t, server: serverInfo(extras), accounts: accounts(t),
    tasks: tasksNow(t, extras), brain: brain(t), usage: usageToday(t), security: SECURITY.summary(),
    generation: genSummary() };   // 1.1.45: image/video jobs + provider status
}
