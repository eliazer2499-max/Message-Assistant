// 1.1.44: cyber-security / WAF-style protection for the site.
// FLS rules: 10 wrong login/PIN tries from one IP -> that IP is blocked for 1 hour
// (both admin-adjustable, admin can unblock in the monitor). Scanner path probing
// (/.env, /wp-admin, …), SQLi/XSS payload patterns in the URL, and request floods
// are blocked + logged as security.* Activity lines and alert the admin.
// The admin's temporary-PIN sign-in path is NEVER IP-blocked (no false lockout of
// the admin); it keeps its own rate limit in portal.js.
import crypto from 'node:crypto';
import { all, get, run, now, setting, audit } from './db.js';
import { alert } from './alerts.js';

let tablesReady = false;
function ensure() {
  if (tablesReady) return;
  run(`CREATE TABLE IF NOT EXISTS security_blocks (ip TEXT PRIMARY KEY, until INTEGER, reason TEXT, hits INTEGER DEFAULT 1, created INTEGER)`);
  run(`CREATE TABLE IF NOT EXISTS security_fails (id INTEGER PRIMARY KEY, ip TEXT, kind TEXT, account TEXT, at INTEGER)`);
  run(`CREATE INDEX IF NOT EXISTS security_fails_ip_at ON security_fails(ip, at)`);
  tablesReady = true;
}
export const enabled = () => setting('security_enabled') !== '0';
export const failLimit = () => Math.max(3, Math.min(100, parseInt(setting('security_fail_limit'), 10) || 10));
export const blockMinutes = () => Math.max(1, Math.min(7 * 24 * 60, parseInt(setting('security_block_minutes'), 10) || 60));
export const ratePerMin = () => Math.max(30, Math.min(5000, parseInt(setting('security_rate_per_min'), 10) || 300));
const hashAccount = (a) => a ? crypto.createHash('sha256').update(String(a).toLowerCase().trim()).digest('hex').slice(0, 12) : '';

export const isLoopback = (ip) => /^(::ffff:)?127\.\d+\.\d+\.\d+$|^::1$/.test(String(ip || ''));
export function blockIp(ip, reason, minutes = blockMinutes()) {
  // Loopback is the server itself (local admin / health checks). Real visitors behind the
  // tunnel arrive with their own address in X-Forwarded-For, so exempting loopback never
  // exempts a hacker — it only stops the admin locking himself out from his own machine.
  if (!ip || !enabled() || isLoopback(ip)) return null;
  ensure();
  const until = now() + minutes * 60000;
  const old = get('SELECT * FROM security_blocks WHERE ip=?', ip);
  run('INSERT INTO security_blocks(ip,until,reason,hits,created) VALUES(?,?,?,?,?) ON CONFLICT(ip) DO UPDATE SET until=excluded.until, reason=excluded.reason, hits=hits+1',
    ip, until, String(reason).slice(0, 200), 1, now());
  if (!old || old.until <= now()) {
    audit('system', 'security.ip_blocked', `${ip} blocked for ${minutes} minute(s): ${reason}`);
    alert('error', `Security: ${ip} is blocked for ${minutes} minute(s) — ${reason}. Unblock in dashboard → Usage monitor → Security.`, { key: 'security-block-' + ip });
  }
  return { ip, until, reason };
}
export function blockedUntil(ip) {
  if (!ip || !enabled()) return 0;
  ensure();
  const r = get('SELECT until FROM security_blocks WHERE ip=?', ip);
  return r && r.until > now() ? r.until : 0;
}
export function unblock(ip, actor = 'admin') {
  ensure();
  const r = run('DELETE FROM security_blocks WHERE ip=?', String(ip));
  run('DELETE FROM security_fails WHERE ip=?', String(ip));
  audit(actor, 'security.ip_unblocked', `${ip} unblocked by ${actor}`);
  return { ok: true, removed: Number(r.changes || 0) };
}
export function listBlocks() {
  ensure();
  return all('SELECT ip, until, reason, hits, created FROM security_blocks WHERE until>? ORDER BY until DESC', now());
}

/** One wrong login/PIN/code try. At the limit (default 10 in 15 min) the IP is blocked (default 1 hour). */
export function recordFail(ip, kind, account = '') {
  if (!ip || !enabled()) return { fails: 0, blocked: false };
  ensure();
  const t = now();
  run('INSERT INTO security_fails(ip,kind,account,at) VALUES(?,?,?,?)', ip, String(kind).slice(0, 40), hashAccount(account), t);
  run('DELETE FROM security_fails WHERE at<?', t - 24 * 3600000);
  const fails = get('SELECT COUNT(*) AS n FROM security_fails WHERE ip=? AND at>=?', ip, t - 15 * 60000).n;
  const distinct = get("SELECT COUNT(DISTINCT account) AS n FROM security_fails WHERE ip=? AND at>=? AND account<>''", ip, t - 15 * 60000).n;
  if (distinct >= 5) {
    audit('system', 'security.credential_stuffing', `${ip} tried ${distinct} different accounts in 15 minutes (${fails} wrong tries)`);
    alert('error', `Security: ${ip} is trying many different accounts (${distinct} in 15 minutes) — possible credential stuffing.`, { key: 'security-stuffing-' + ip });
  }
  if (/code|otp|pin/i.test(kind) && fails >= Math.max(5, Math.floor(failLimit() / 2)))
    audit('system', 'security.otp_guessing', `${ip}: ${fails} wrong PIN/code tries in 15 minutes`);
  if (fails >= failLimit()) {
    blockIp(ip, `${fails} wrong login/PIN tries in 15 minutes (limit ${failLimit()})`);
    return { fails, blocked: true, until: blockedUntil(ip) };
  }
  return { fails, blocked: false };
}
export function clearFails(ip) { if (ip) { ensure(); run('DELETE FROM security_fails WHERE ip=?', ip); } }

// ---- WAF: scanner paths + payload patterns + request rate ----
const SCANNER = [
  /^\/\.env/i, /^\/\.git/i, /^\/wp-admin/i, /^\/wp-login/i, /^\/wp-content/i, /^\/xmlrpc\.php/i,
  /^\/phpmyadmin/i, /^\/adminer/i, /^\/\.aws/i, /^\/\.ssh/i, /^\/config\.php/i, /^\/\.well-known\/.*\.php/i,
  /\.(php|asp|aspx|jsp|cgi)$/i, /\/(backup|dump|database)\.(sql|zip|tar|gz)$/i, /^\/cgi-bin\//i,
  /^\/vendor\//i, /^\/\.svn/i, /^\/actuator/i, /^\/server-status/i, /^\/\.DS_Store/i,
];
const PAYLOAD = [
  /(\bunion\b\s+\bselect\b|\bselect\b.+\bfrom\b.+\bwhere\b)/i,
  /('\s*or\s+'?1'?\s*=\s*'?1|;\s*drop\s+table|;\s*delete\s+from)/i,
  /(<script[\s>]|javascript:|onerror\s*=|onload\s*=|<svg[^>]+on)/i,
  /(\.\.\/){2,}/,
];
const rateHits = new Map();   // ip -> [timestamps last minute]
const scannerHits = new Map(); // ip -> [timestamps last 10 min]
function prune(map, ip, windowMs) {
  const t = now(); const a = (map.get(ip) || []).filter(x => t - x < windowMs);
  map.set(ip, a); return a;
}
/** Returns a reason string when the request must be refused, else null. Legit app paths are untouched. */
export function checkRequest(ip, method, pathname, rawUrl) {
  if (!enabled() || !ip) return null;
  // request flood (monitor auto-refresh is 20/min; default limit 300/min leaves plenty of room)
  if (!pathname.startsWith('/webhooks/')) {
    const a = prune(rateHits, ip, 60000); a.push(now());
    if (a.length > ratePerMin()) {
      audit('system', 'security.rate_limited', `${ip}: over ${ratePerMin()} requests in a minute (${method} ${pathname})`);
      blockIp(ip, `request flood: over ${ratePerMin()} requests in a minute`);
      return 'rate';
    }
  }
  const decoded = (() => { try { return decodeURIComponent(rawUrl || pathname); } catch { return rawUrl || pathname; } })();
  const scanner = SCANNER.some(re => re.test(pathname));
  const payload = !pathname.startsWith('/sites/') && !pathname.startsWith('/preview/') && PAYLOAD.some(re => re.test(decoded));
  if (scanner || payload) {
    const kind = scanner ? 'scanner path' : 'attack payload';
    audit('system', 'security.scanner', `${ip}: ${kind} ${method} ${String(pathname).slice(0, 120)}`);
    const a = prune(scannerHits, ip, 10 * 60000); a.push(now());
    if (a.length >= 5) blockIp(ip, `${a.length} scanner/attack probes in 10 minutes`);
    return 'scanner';
  }
  return null;
}

/** Note a sign-in from a new IP for the admin (anomaly note + alert, never a block by itself). */
export function noteAdminSession(ip, ua = '') {
  if (!ip) return;
  ensure();
  const last = get("SELECT detail FROM audit WHERE action='security.admin_session' ORDER BY id DESC LIMIT 1");
  const lastIp = last ? String(last.detail).split(' ')[0] : '';
  audit('system', 'security.admin_session', `${ip} ${String(ua).slice(0, 80)}`);
  if (lastIp && lastIp !== ip) {
    audit('system', 'security.session_anomaly', `admin signed in from a new IP ${ip} (last was ${lastIp})`);
    alert('warn', `Security note: admin signed in from a new address (${ip}). If that was not you, change the admin password.`, { key: 'security-admin-ip-' + ip });
  }
}

export function summary() {
  ensure();
  const t = now();
  return {
    enabled: enabled(), fail_limit: failLimit(), block_minutes: blockMinutes(), rate_per_min: ratePerMin(),
    blocked: listBlocks(),
    fails_24h: get('SELECT COUNT(*) AS n FROM security_fails WHERE at>=?', t - 24 * 3600000).n,
    events: all("SELECT id, ts, actor, action, detail FROM audit WHERE action LIKE 'security.%' ORDER BY id DESC LIMIT 30"),
  };
}
export function _resetForTest() { rateHits.clear(); scannerHits.clear(); }
