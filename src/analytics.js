// 1.1.26: admin analytics from data the system already records — usage (per user/day),
// jobs (channel, media, recorded reply timings with the AI key that answered), outbox
// (sent media, failures), audit (approvals, failures), users (new accounts).
// Nothing is invented: a metric that was not recorded is simply not charted.
import { all, get, now } from './db.js';

const DAY = 86400000;
export function analytics(range = '7') {
  const days = range === 'today' || range === '1' ? 1 : range === '30' ? 30 : 7;
  const since = now() - days * DAY;
  const sinceDay = new Date(since).toLocaleDateString('en-CA');

  // AI calls by provider/key, from the recorded reply timings (jobs.timing.calls[].key)
  const byKey = new Map();
  let aiCalls = 0;
  for (const j of all("SELECT timing FROM jobs WHERE created>=? AND timing IS NOT NULL", since)) {
    let t; try { t = JSON.parse(j.timing || '{}'); } catch { continue; }
    for (const c of t.calls || []) { const k = c.key || 'unknown'; byKey.set(k, (byKey.get(k) || 0) + 1); aiCalls++; }
  }
  // usage by user (top 8) + totals, from the usage table
  const usageRows = all(`SELECT u.id, u.name, u.phone, SUM(x.messages) AS messages, SUM(x.model_calls) AS model_calls,
      SUM(x.tokens) AS tokens, SUM(x.replies) AS replies
    FROM usage x JOIN users u ON u.id=x.user_id WHERE x.day>=? GROUP BY u.id ORDER BY messages DESC`, sinceDay);
  const topUsers = usageRows.slice(0, 8).map(r => ({ label: r.name || r.phone, messages: r.messages || 0, model_calls: r.model_calls || 0 }));
  const totals = usageRows.reduce((a, r) => ({ messages: a.messages + (r.messages || 0),
    model_calls: a.model_calls + (r.model_calls || 0), tokens: a.tokens + (r.tokens || 0), replies: a.replies + (r.replies || 0) }),
    { messages: 0, model_calls: 0, tokens: 0, replies: 0 });
  // messages by channel (jobs.channel: text | whatsapp | web — web recorded from 1.1.26)
  const byChannel = all("SELECT COALESCE(channel,'text') AS channel, COUNT(*) AS n FROM jobs WHERE created>=? GROUP BY channel", since)
    .map(r => ({ label: r.channel === 'whatsapp' ? 'WhatsApp' : r.channel === 'web' ? 'App chat' : 'Text', value: r.n }));
  // messages per day (usage table, admin timezone days)
  const perDay = all("SELECT day, SUM(messages) AS messages, SUM(model_calls) AS model_calls FROM usage WHERE day>=? GROUP BY day ORDER BY day", sinceDay)
    .map(r => ({ label: r.day.slice(5), messages: r.messages || 0, model_calls: r.model_calls || 0 }));
  // media: sent (outbox rows with a file) vs received (jobs carrying media)
  const mediaSent = get("SELECT COUNT(*) AS n FROM outbox WHERE created>=? AND media IS NOT NULL AND status='sent'", since).n;
  const mediaReceived = get("SELECT COUNT(*) AS n FROM jobs WHERE created>=? AND media IS NOT NULL", since).n;
  // errors/failures from audit + outbox
  const errors = [
    { label: 'Sends that failed', value: get("SELECT COUNT(*) AS n FROM outbox WHERE created>=? AND status='failed'", since).n },
    { label: 'Brain key switches', value: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='brain.switch'", since).n },
    { label: 'Reactions that did not land', value: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='reaction.not_landed'", since).n },
    { label: 'WhatsApp problems', value: get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action LIKE 'whatsapp.%' AND action<>'whatsapp.connected'", since).n },
  ].filter(e => e.value > 0);
  const newAccounts = get("SELECT COUNT(*) AS n FROM users WHERE created>=?", since).n;
  const approvals = get("SELECT COUNT(*) AS n FROM audit WHERE ts>=? AND action='user.approved'", since).n;
  const orders = get("SELECT COUNT(*) AS n FROM orders WHERE placed_at>=?", since).n;
  const bulkSent = get("SELECT COALESCE(SUM(total),0) AS n FROM bulk_messages WHERE created>=?", since).n;

  return { range: days === 1 ? 'today' : String(days), days, since,
    totals: { ...totals, ai_calls_recorded: aiCalls, new_accounts: newAccounts, approvals, orders_placed: orders, bulk_recipients: bulkSent },
    ai_by_key: [...byKey.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value),
    top_users: topUsers, by_channel: byChannel, per_day: perDay,
    media: [{ label: 'Sent to people', value: mediaSent }, { label: 'Received from people', value: mediaReceived }],
    errors };
}
