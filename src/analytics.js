// 1.1.26: admin analytics from data the system already records — usage (per user/day),
// jobs (channel, media, recorded reply timings with the AI key that answered), outbox
// (sent media, failures), audit (approvals, failures), users (new accounts).
// 1.1.27: more detailed — active users today / 7 / 30 days (distinct people who
// messaged), new vs returning, busiest hours, top users by messages AND by AI calls,
// own-keys vs system-keys split, agreement counts, WhatsApp-connected count.
// Nothing is invented: a metric that was not recorded is simply not charted, and
// anything counted only since a version says so in `notes`.
import { all, get, now, setting } from './db.js';

const DAY = 86400000;
const dayStr = (t) => { try { return new Date(t).toLocaleDateString('en-CA', { timeZone: setting('timezone') || 'America/New_York' }); } catch { return new Date(t).toISOString().slice(0, 10); } };

export function analytics(range = '7') {
  const days = range === 'today' || range === '1' ? 1 : range === '30' ? 30 : 7;
  const t0 = now();
  const since = t0 - days * DAY;
  const sinceDay = dayStr(since);

  // ---- active users: distinct people with recorded usage (messages) in the window.
  // Always reported for today / 7 / 30 days, whatever range is picked, so the admin
  // sees the three numbers FLS asked for side by side.
  const activeIn = (d) => get('SELECT COUNT(DISTINCT user_id) AS n FROM usage WHERE day>=? AND messages>0', dayStr(t0 - d * DAY + (d === 1 ? DAY - 1 : 0))).n;
  const activeToday = get('SELECT COUNT(DISTINCT user_id) AS n FROM usage WHERE day=? AND messages>0', dayStr(t0)).n;
  const active = { today: activeToday, last7: activeIn(7), last30: activeIn(30) };
  const newIn = (d) => get('SELECT COUNT(*) AS n FROM users WHERE created>=?', t0 - d * DAY).n;
  const newUsers = { today: get('SELECT COUNT(*) AS n FROM users WHERE created>=?', t0 - DAY).n, last7: newIn(7), last30: newIn(30) };
  // new vs returning in the picked range: active people whose account is newer than the window
  const activeIds = all('SELECT DISTINCT user_id FROM usage WHERE day>=? AND messages>0', sinceDay).map(r => r.user_id);
  let newActive = 0;
  for (const id of activeIds) { const u = get('SELECT created FROM users WHERE id=?', id); if (u && u.created >= since) newActive++; }
  const newVsReturning = [
    { label: 'Returning users', value: Math.max(0, activeIds.length - newActive) },
    { label: 'New users', value: newActive },
  ];

  // AI calls by provider/key + own-vs-system, from the recorded reply timings.
  // 1.1.27 records own/system exactly per call; older calls are matched by key name
  // against the keys that exist now (a deleted/renamed key can misclassify — noted).
  const ownKeyNames = new Set(); const systemKeyNames = new Set();
  try {
    for (const k of all('SELECT name, user_id FROM ai_keys')) (Number(k.user_id) > 0 ? ownKeyNames : systemKeyNames).add(k.name);
  } catch { /* ai_keys table is made by aikeys.js; analytics must never break without it */ }
  const byKey = new Map();
  let aiCalls = 0, ownCalls = 0, systemCalls = 0, unknownCalls = 0;
  for (const j of all("SELECT timing FROM jobs WHERE created>=? AND timing IS NOT NULL", since)) {
    let t; try { t = JSON.parse(j.timing || '{}'); } catch { continue; }
    for (const c of t.calls || []) {
      const k = c.key || 'unknown'; byKey.set(k, (byKey.get(k) || 0) + 1); aiCalls++;
      if (c.own === true) ownCalls++;
      else if (c.own === false && c.key_id) systemCalls++;
      else if (ownKeyNames.has(k) && !systemKeyNames.has(k)) ownCalls++;
      else if (systemKeyNames.has(k)) systemCalls++;
      else unknownCalls++;
    }
  }
  const keySplit = [
    { label: "People's own keys", value: ownCalls },
    { label: 'System keys', value: systemCalls },
    ...(unknownCalls ? [{ label: 'Not recorded which', value: unknownCalls }] : []),
  ];

  // usage by user (top 8) + totals, from the usage table
  const usageRows = all(`SELECT u.id, u.name, u.phone, SUM(x.messages) AS messages, SUM(x.model_calls) AS model_calls,
      SUM(x.tokens) AS tokens, SUM(x.replies) AS replies
    FROM usage x JOIN users u ON u.id=x.user_id WHERE x.day>=? GROUP BY u.id ORDER BY messages DESC`, sinceDay);
  const topUsers = usageRows.slice(0, 8).map(r => ({ label: r.name || r.phone, messages: r.messages || 0, model_calls: r.model_calls || 0 }));
  const topByAi = [...usageRows].sort((a, b) => (b.model_calls || 0) - (a.model_calls || 0)).slice(0, 8)
    .map(r => ({ label: r.name || r.phone, messages: r.messages || 0, model_calls: r.model_calls || 0 }));
  const totals = usageRows.reduce((a, r) => ({ messages: a.messages + (r.messages || 0),
    model_calls: a.model_calls + (r.model_calls || 0), tokens: a.tokens + (r.tokens || 0), replies: a.replies + (r.replies || 0) }),
    { messages: 0, model_calls: 0, tokens: 0, replies: 0 });
  // messages by channel (jobs.channel: text | whatsapp | web — web recorded from 1.1.26)
  const byChannel = all("SELECT COALESCE(channel,'text') AS channel, COUNT(*) AS n FROM jobs WHERE created>=? GROUP BY channel", since)
    .map(r => ({ label: r.channel === 'whatsapp' ? 'WhatsApp' : r.channel === 'web' ? 'App chat' : r.channel === 'simplesender' ? 'SimpleSender' : r.channel === 'juliet' ? 'Juliet' : 'Text', value: r.n }));
  // messages + AI calls per day, every day in the range (zero days shown as zero)
  const perDayMap = new Map(all("SELECT day, SUM(messages) AS messages, SUM(model_calls) AS model_calls FROM usage WHERE day>=? GROUP BY day", sinceDay)
    .map(r => [r.day, r]));
  const perDay = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = dayStr(t0 - i * DAY), r = perDayMap.get(d);
    perDay.push({ label: d.slice(5), day: d, messages: r?.messages || 0, model_calls: r?.model_calls || 0 });
  }
  // busiest hours (admin timezone), from job start times in the range
  const hourFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: setting('timezone') || 'America/New_York' });
  const hours = Array.from({ length: 24 }, (_, h) => ({ label: `${h}:00`, value: 0 }));
  for (const j of all('SELECT created FROM jobs WHERE created>=?', since)) {
    const h = parseInt(hourFmt.format(new Date(j.created)), 10) % 24;
    if (hours[h]) hours[h].value++;
  }
  const busiestHours = hours.filter(h => h.value > 0);
  // media: sent (outbox rows with a file) vs received (jobs carrying media)
  const mediaSent = get("SELECT COUNT(*) AS n FROM outbox WHERE created>=? AND media IS NOT NULL AND status='sent'", since).n;
  const mediaReceived = get("SELECT COUNT(*) AS n FROM jobs WHERE created>=? AND media IS NOT NULL", since).n;
  // errors/failures from audit + outbox
  const errors = [
    { label: 'Sends that failed', value: get("SELECT COUNT(*) AS n FROM outbox WHERE created>=? AND status='failed'", since).n },
    { label: 'Brain key switches', value: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='brain.switch'", since).n },
    { label: 'Reactions that did not land', value: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='reaction.not_landed'", since).n },
    { label: 'WhatsApp problems', value: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action LIKE 'whatsapp.%' AND action<>'whatsapp.connected'", since).n },
    { label: 'Juliet problems', value: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action LIKE 'juliet.%' AND action NOT IN ('juliet.connected','juliet.message_received','juliet.webhook_received','juliet.poll_result')", since).n },
  ].filter(e => e.value > 0);
  const newAccounts = get("SELECT COUNT(*) AS n FROM users WHERE created>=?", since).n;
  const approvals = get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='user.approved'", since).n;
  const orders = get("SELECT COUNT(*) AS n FROM orders WHERE placed_at>=?", since).n;
  const bulkSent = get("SELECT COALESCE(SUM(total),0) AS n FROM bulk_messages WHERE created>=?", since).n;
  // standing counts (not range-bound): people, agreement, WhatsApp
  const people = {
    approved: get("SELECT COUNT(*) AS n FROM users WHERE status='approved'").n,
    pending: get("SELECT COUNT(*) AS n FROM users WHERE status='pending'").n,
    blocked: get("SELECT COUNT(*) AS n FROM users WHERE status='blocked'").n,
    whatsapp_connected: get("SELECT COUNT(*) AS n FROM users WHERE whatsapp_status='connected'").n,
    juliet_connected: (() => { try { return get("SELECT COUNT(*) AS n FROM users WHERE juliet_status='connected' AND COALESCE(juliet_disabled,0)=0").n; } catch { return 0; } })(),   // 1.1.48
    terms_agreed: get("SELECT COUNT(*) AS n FROM users WHERE status='approved' AND terms_version_agreed>=?", Number(setting('terms_version')) || 1).n,
  };
  people.terms_waiting = Math.max(0, people.approved - people.terms_agreed);
  const agreement = [
    { label: 'Agreed to current terms', value: people.terms_agreed },
    { label: 'Not agreed yet', value: people.terms_waiting },
  ];

  // 1.1.31: credits (SimpleSender only) + SimpleSender counts, from the ledger/outbox
  let credits = { used: 0, granted: 0, by_user: [], per_day: [], simplesender_in: 0, simplesender_out: 0, out_of_credits: 0 };
  try {
    const led = all('SELECT user_id, delta, kind, ts FROM credit_ledger WHERE ts>=?', since);
    credits.used = Math.round(led.filter(r => r.delta < 0).reduce((a, r) => a - r.delta, 0) * 100) / 100;
    credits.granted = Math.round(led.filter(r => r.delta > 0).reduce((a, r) => a + r.delta, 0) * 100) / 100;
    credits.out_of_credits = led.filter(r => r.kind === 'out_of_credits_notice').length;
    const byUser = new Map();
    for (const r of led) if (r.delta < 0) byUser.set(r.user_id, (byUser.get(r.user_id) || 0) - r.delta);
    credits.by_user = [...byUser.entries()].map(([id, v]) => {
      const u = get('SELECT name, phone FROM users WHERE id=?', id);
      return { label: u ? (u.name || u.phone) : '#' + id, value: Math.round(v * 100) / 100 };
    }).sort((a, b) => b.value - a.value).slice(0, 8);
    const perDayC = new Map();
    for (const r of led) if (r.delta < 0) { const d = dayStr(r.ts); perDayC.set(d, (perDayC.get(d) || 0) - r.delta); }
    credits.per_day = perDay.map(d => ({ label: d.label, value: Math.round((perDayC.get(d.day) || 0) * 100) / 100 }));
    credits.simplesender_in = get("SELECT COUNT(*) AS n FROM credit_ledger WHERE ts>=? AND kind='message_in'", since).n;
    credits.simplesender_out = get("SELECT COUNT(*) AS n FROM outbox WHERE created>=? AND channel='simplesender' AND status='sent'", since).n;
  } catch { /* ledger exists from 1.1.31; analytics must never break */ }
  return { range: days === 1 ? 'today' : String(days), days, since, credits,
    active, new_users: newUsers, new_vs_returning: newVsReturning, people, agreement,
    totals: { ...totals, ai_calls_recorded: aiCalls, new_accounts: newAccounts, approvals, orders_placed: orders, bulk_recipients: bulkSent,
      active_users: activeIds.length },
    ai_by_key: [...byKey.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value),
    key_split: keySplit,
    top_users: topUsers, top_users_by_ai: topByAi, by_channel: byChannel, per_day: perDay,
    busiest_hours: busiestHours,
    media: [{ label: 'Sent to people', value: mediaSent }, { label: 'Received from people', value: mediaReceived }],
    errors,
    notes: [
      'Active user = a person who sent at least one message that day (recorded usage).',
      'App-chat channel is recorded from 1.1.26; own-vs-system key split is exact from 1.1.27 (older calls matched by key name).',
      'Credits are SimpleSender-only and recorded from 1.1.31 (per segment in/out, MMS flat).',
    ] };
}
