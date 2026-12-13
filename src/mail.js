// 1.1.32: every email is designed — branded HTML + plain-text fallback
// (multipart/alternative over SMTP; the form handler gets an `html` field
// alongside body/text/code). Inline CSS only, no external images/fonts.
// 1.1.31: outgoing email, set up by the admin — used for email sign-in codes,
// email verification and password reset. Two ways (admin picks one):
//   1. SMTP: host / port / security (starttls | ssl | none) / username /
//      password (sealed, never shown back or logged) / from address.
//      A small built-in SMTP client (Node net/tls only, no new dependency).
//   2. A Google form-submit handler: the admin pastes their form/script URL
//      (e.g. a Google Apps Script web app). We POST { to, subject, body, text,
//      code } as JSON; if that is refused we retry once form-encoded with the
//      same field names, so a plain form handler works too.
// Saving tests the setup (SMTP: connect + sign in; form: nothing is sent on
// save — use Test send). Test send mails a plain test message to an address
// the admin types. Codes and passwords are never written to Activity/logs.
import net from 'node:net';
import tls from 'node:tls';
import { setting, setSetting, secret, setSecret, hasSecret, rememberSecret, audit, now, redact } from './db.js';
import { cfg } from './config.js';

const SEC_PW = 'smtp_password';
export const method = () => setting('mail_method') || '';
export function configured() {
  if (method() === 'smtp') return !!(setting('smtp_host') && setting('smtp_from'));
  if (method() === 'form') return !!setting('mail_form_url');
  return false;
}
/** What the admin page may see — never the password. */
export function status() {
  return { method: method(), configured: configured(),
    smtp: { host: setting('smtp_host'), port: setting('smtp_port') || '587',
      secure: setting('smtp_secure') || 'starttls', user: setting('smtp_user'),
      from: setting('smtp_from'), has_password: hasSecret(SEC_PW) },
    form_url: setting('mail_form_url'),
    last_error: setting('mail_last_error') || '', last_test: Number(setting('mail_last_test')) || 0,
    email_login_enabled: setting('email_login_enabled') === '1',
    email_phone_verify_required: setting('email_phone_verify_required') !== '0' };
}
const bad = (m) => Object.assign(new Error(m), { status: 400 });

/** Save the admin's mail setup. SMTP is tested on entry (connect + sign in). */
export async function saveConfig(b = {}, actor = 'admin') {
  const m = String(b.method ?? method());
  if (!['', 'smtp', 'form'].includes(m)) throw bad('Pick SMTP, the Google form handler, or off.');
  if (m === 'smtp') {
    const host = String(b.smtp_host ?? setting('smtp_host')).trim();
    const port = parseInt(b.smtp_port ?? setting('smtp_port'), 10) || 587;
    const secure = String(b.smtp_secure ?? setting('smtp_secure') ?? 'starttls');
    if (!host) throw bad('Type the SMTP host (e.g. smtp.gmail.com).');
    if (!['starttls', 'ssl', 'none'].includes(secure)) throw bad('Pick the SMTP security: STARTTLS, SSL/TLS, or none.');
    const from = String(b.smtp_from ?? setting('smtp_from')).trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(from)) throw bad('Type the from address (the address mail is sent from).');
    setSetting('smtp_host', host); setSetting('smtp_port', String(port));
    setSetting('smtp_secure', secure); setSetting('smtp_from', from);
    if (b.smtp_user !== undefined) setSetting('smtp_user', String(b.smtp_user).trim());
    if (b.smtp_password) { setSecret(SEC_PW, String(b.smtp_password)); rememberSecret(String(b.smtp_password)); }
    setSetting('mail_method', 'smtp');
    audit(actor, 'email.config_saved', `SMTP ${host}:${port} (${secure}), from ${from}`);
    const test = await testSmtp().catch(e => ({ ok: false, error: plain(e) }));
    setSetting('mail_last_test', String(now()));
    setSetting('mail_last_error', test.ok ? '' : test.error);
    audit('system', test.ok ? 'email.test_ok' : 'email.test_failed',
      test.ok ? 'SMTP connect + sign-in worked' : 'SMTP test: ' + test.error);
    return { ...status(), test };
  }
  if (m === 'form') {
    const url = String(b.form_url ?? setting('mail_form_url')).trim();
    if (!url) throw bad('Paste the form/script address first.');
    let u; try { u = new URL(url); } catch { throw bad('That form address is not a web address.'); }
    const local = ['127.0.0.1', 'localhost'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(local && cfg.testMode))
      throw bad('The form address must start with https:// (sign-in codes travel through it).');
    setSetting('mail_form_url', url); setSetting('mail_method', 'form');
    audit(actor, 'email.config_saved', 'Google form-submit handler saved');
    return { ...status(), test: { ok: true, message: 'Saved. Press Test send to prove your form handler mails it — saving alone sends nothing.' } };
  }
  setSetting('mail_method', '');
  audit(actor, 'email.config_saved', 'outgoing email turned off');
  return { ...status(), test: { ok: true, message: 'Outgoing email is off.' } };
}

const plain = (e) => redact(String(e?.message || e)).slice(0, 220);

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/**
 * 1.1.32: the designed email. One template for every outgoing mail: dark navy
 * header (the app's look) with the assistant's name, white card, the code big
 * in a shaded box when there is one, plain explanation, expiry + "didn't ask"
 * footer for code mail. Inline CSS only, table layout, no external images or
 * fonts — renders in Gmail/Outlook/mobile; dir=auto keeps Hebrew/Yiddish
 * names and lines right-to-left where they belong. Returns { html, text }.
 */
export function renderEmail({ subject = '', heading = '', intro = '', body = '', code = '' } = {}) {
  const name = setting('assistant_name') || 'Message Assistant';
  const title = heading || String(subject).replace(/\s*[—-]\s*Message Assistant\s*$/i, '') || name;
  // Paragraphs: intro first; body lines follow, minus the "Your code is …"
  // line (the code gets its own box) and minus a repeat of the intro.
  const paras = [];
  if (intro) paras.push(intro);
  for (const chunk of String(body || '').split(/\n{2,}/)) {
    const t = chunk.trim();
    if (!t || t === intro) continue;
    if (code && new RegExp('code is ' + code).test(t)) continue;
    paras.push(t);
  }
  const textParts = [title, ...paras];
  if (code) textParts.push(`Your code is ${code}. It works for 10 minutes.`,
    'If you did not ask for it, ignore this email — nobody can sign in without the code.');
  textParts.push(`— ${name}`);
  const text = textParts.join('\n\n') + '\n';
  const paraHtml = paras.map(t =>
    `<p dir="auto" style="margin:0 0 14px;font-size:16px;line-height:1.55;color:#1e293b;">${esc(t).replace(/\n/g, '<br>')}</p>`).join('');
  const codeHtml = code ? `
            <table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px auto 16px;">
              <tr><td dir="ltr" style="background:#eef2f7;border:1px solid #dbe4ef;border-radius:14px;padding:16px 34px;font-size:34px;font-weight:700;letter-spacing:8px;color:#0f172a;text-align:center;font-family:'Courier New',Courier,monospace;">${esc(code)}</td></tr>
            </table>
            <p style="margin:0 0 6px;font-size:14px;line-height:1.5;color:#5b6678;text-align:center;">This code works for <b>10 minutes</b>. Type it on the sign-in page.</p>` : '';
  const footHtml = code
    ? 'Didn\'t ask for this? Ignore this email — nobody can sign in without the code, and it stops working in 10 minutes.'
    : 'You are receiving this because outgoing email was set up for this assistant.';
  const html = `<!DOCTYPE html>
<html lang="en" dir="auto"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#f3f5f9;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f9;padding:24px 12px;">
  <tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e2e7ef;border-radius:18px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
      <tr><td style="background:#0f172a;padding:20px 28px;">
        <span dir="auto" style="color:#ffffff;font-size:18px;font-weight:700;">${esc(name)}</span>
        <span style="color:#f59e0b;font-size:18px;font-weight:700;">.</span>
      </td></tr>
      <tr><td style="padding:28px;">
        <h1 dir="auto" style="margin:0 0 14px;font-size:22px;line-height:1.3;color:#0f172a;">${esc(title)}</h1>
        ${paraHtml}${codeHtml}
      </td></tr>
      <tr><td style="padding:16px 28px 22px;border-top:1px solid #e2e7ef;">
        <p dir="auto" style="margin:0;font-size:13px;line-height:1.55;color:#5b6678;">${footHtml}</p>
        <p dir="auto" style="margin:8px 0 0;font-size:13px;color:#94a3b8;">— ${esc(name)}</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
  return { html, text };
}

/** Send one email. kind names it in Activity; the body/code never is.
 *  Designed HTML + plain-text fallback are built here for every mail. */
export async function sendMail({ to, subject, body = '', code = '', heading = '', intro = '' }, kind = 'message') {
  if (!configured()) throw Object.assign(new Error('Outgoing email is not set up yet (Settings → Email).'), { status: 409 });
  const { html, text } = renderEmail({ subject, heading, intro, body, code });
  try {
    if (method() === 'smtp') await smtpSend({ to, subject, text, html });
    else await formSend({ to, subject, body: text, text, html, code });
    setSetting('mail_last_error', '');
    audit('system', 'email.sent', `${kind} to ${maskEmail(to)} by ${method()}`);
    return { ok: true };
  } catch (e) {
    setSetting('mail_last_error', plain(e));
    audit('system', 'email.failed', `${kind} to ${maskEmail(to)} by ${method()}: ${plain(e)}`);
    throw e;
  }
}
export const maskEmail = (e) => {
  const s = String(e || ''); const at = s.indexOf('@');
  return at > 1 ? s[0] + '…' + s.slice(at) : s;
};
/** Admin test-send: a plain test message to an address they type. */
export async function testSend(to, actor = 'admin') {
  const addr = String(to || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) throw bad('Type the address to send the test to.');
  await sendMail({ to: addr, subject: 'Message Assistant — email test', heading: 'Email works ✓',
    intro: 'This is a test from your Message Assistant.',
    body: 'If you can read this, outgoing email works: sign-in codes and verification mail will go out this way, designed like this one.' }, 'test');
  setSetting('mail_last_test', String(now()));
  audit(actor, 'email.test_sent', `test email to ${maskEmail(addr)}`);
  return { ok: true, message: `Test email sent to ${addr} ✓ Check that inbox (and spam) — if it arrived, email sign-in can work.` };
}

// ---- Google form-submit handler ----
async function formSend({ to, subject, body, text, html, code }) {
  const url = setting('mail_form_url');
  // html = the designed version (1.1.32); body/text = plain-text fallback.
  const fields = { to, subject, body, text: text || body, html: html || '', code: code || '' };
  const post = (headers, payload) => fetch(url, { method: 'POST', headers, body: payload,
    redirect: 'follow', signal: AbortSignal.timeout(20000) });
  let r = await post({ 'Content-Type': 'application/json' }, JSON.stringify(fields));
  if (r.ok) return;
  const first = r.status;
  // a plain form handler may refuse JSON — retry once form-encoded, same fields
  r = await post({ 'Content-Type': 'application/x-www-form-urlencoded' },
    new URLSearchParams(fields).toString());
  if (r.ok) return;
  throw new Error(`the form handler refused the mail (HTTP ${first}, then HTTP ${r.status}). Check the address and that the script accepts the fields to, subject, body, text, html, code.`);
}

// ---- SMTP client (EHLO, STARTTLS / implicit TLS, AUTH LOGIN, one message) ----
function smtpConfig() {
  return { host: setting('smtp_host'), port: parseInt(setting('smtp_port'), 10) || 587,
    secure: setting('smtp_secure') || 'starttls', user: setting('smtp_user'),
    pass: secret(SEC_PW), from: setting('smtp_from') };
}
async function testSmtp() {
  const c = await smtpConnect(smtpConfig());
  try { await c.cmd('QUIT'); } catch {}
  c.close();
  return { ok: true, message: 'SMTP connected and signed in ✓ Press Test send to mail yourself a test.' };
}
async function smtpSend({ to, subject, text, html }) {
  const cfgS = smtpConfig();
  const c = await smtpConnect(cfgS);
  try {
    await c.cmd(`MAIL FROM:<${cfgS.from}>`, [250]);
    await c.cmd(`RCPT TO:<${to}>`, [250, 251]);
    await c.cmd('DATA', [354]);
    // multipart/alternative: plain text first, designed HTML second.
    // Base64 parts: UTF-8 safe (Hebrew/Yiddish) and no dot-stuffing needed.
    const boundary = 'msa-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const b64 = (v) => Buffer.from(String(v), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
    const subj = String(subject).replace(/[\r\n]+/g, ' ');
    const subjHeader = /^[-\x20-\x7e]*$/.test(subj) ? subj
      : '=?UTF-8?B?' + Buffer.from(subj, 'utf8').toString('base64') + '?=';
    const msg = [
      `From: ${cfgS.from}`, `To: ${to}`, `Subject: ${subjHeader}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`, '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64', '',
      b64(text), '',
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64', '',
      b64(html), '',
      `--${boundary}--`, '.',
    ].join('\r\n');
    await c.cmd(msg, [250]);
    try { await c.cmd('QUIT'); } catch {}
  } finally { c.close(); }
}
function smtpConnect({ host, port, secure, user, pass }) {
  return new Promise((resolve, reject) => {
    let sock, buf = '', waiters = [];
    const timer = setTimeout(() => fail(new Error(`SMTP server ${host}:${port} did not answer in 20 seconds`)), 20000);
    function fail(e) { clearTimeout(timer); try { sock?.destroy(); } catch {} reject(e); }
    function onData(d) {
      buf += d.toString('utf8');
      for (;;) {
        const m = /^(\d{3})([ -])([^\r\n]*)\r\n/.exec(buf);
        if (!m) return;
        buf = buf.slice(m[0].length);
        if (m[2] === '-') continue;                    // multi-line reply, keep reading
        const w = waiters.shift();
        if (w) w({ code: Number(m[1]), line: m[3] });
      }
    }
    function readReply() { return new Promise(r => waiters.push(r)); }
    async function cmd(line, okCodes = null) {
      if (line) sock.write(line + '\r\n');
      const r = await readReply();
      if (okCodes && !okCodes.includes(r.code))
        throw new Error(`SMTP said ${r.code} ${r.line}`.slice(0, 200));
      return r;
    }
    async function handshake() {
      const greet = await readReply();
      if (greet.code !== 220) throw new Error(`SMTP greeting was ${greet.code} ${greet.line}`);
      await cmd('EHLO messageassistant', [250]);
      if (secure === 'starttls') {
        await cmd('STARTTLS', [220]);
        sock.removeListener('data', onData);
        sock = tls.connect({ socket: sock, servername: host });
        await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
        sock.on('data', onData);
        await cmd('EHLO messageassistant', [250]);
      }
      if (user) {
        await cmd('AUTH LOGIN', [334]);
        await cmd(Buffer.from(user).toString('base64'), [334]);
        const r = await cmd(Buffer.from(pass || '').toString('base64'));
        if (r.code !== 235) throw new Error(`SMTP sign-in was refused (${r.code}). Check the username and password (Gmail needs an app password).`);
      }
      clearTimeout(timer);
      resolve({ cmd, close: () => { try { sock.destroy(); } catch {} } });
    }
    const onErr = (e) => fail(new Error(`could not reach SMTP ${host}:${port} — ${e.message}`));
    if (secure === 'ssl') {
      sock = tls.connect({ host, port, servername: host });
      sock.once('secureConnect', () => handshake().catch(fail));
    } else {
      sock = net.connect({ host, port });
      sock.once('connect', () => handshake().catch(fail));
    }
    sock.on('data', onData);
    sock.once('error', onErr);
  });
}
