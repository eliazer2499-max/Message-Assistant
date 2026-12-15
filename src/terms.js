// 1.1.26: Terms of Use + Privacy Policy that every user must agree to.
// The text is a plain-language DRAFT the admin can edit in Settings (the operator should
// review the wording — it is not legal advice). Publishing a new version can require
// everyone to agree again, or only new accounts. Agreement is recorded per person
// (who, when, which version). App users agree in a popup; text/WhatsApp-only users reply
// AGREE. Until agreed, the assistant does not serve them beyond the agreement prompt.
// The admin's own number is exempt (the operator is not their own customer).
import { get, run, now, setting, setSetting, audit } from './db.js';
import { cfg } from './config.js';
import { isAdminPhone, userById } from './users.js';

export const DEFAULT_TERMS = `Terms of Use

1. What this is. This is an AI assistant you use by text, WhatsApp, or its web page. It can answer questions, look things up, keep notes and reminders, use websites for you, and — only after you confirm — place orders for you.

2. Provided as-is, no responsibility. The service is provided "as is", without any warranty. The operator takes no responsibility or liability for: AI answers (they can be wrong — check anything important yourself), orders placed for you, messages sent or not sent, downtime or delays, or any third-party service (Google, WhatsApp, AI providers, shops, delivery services). To the fullest extent allowed by law, the operator is not liable for any loss or damage from using this service.

3. Your responsibility. You are responsible for what you ask the assistant to do, what you order, what you share with it, and for checking prices, totals, and details before you confirm an order. Do not ask it to do anything illegal, harmful, or against the rules of a site or service it uses for you.

4. Orders and payments. The assistant will always show you exactly what it would order, from where, and the price including delivery and total, and will only order after your explicit YES. A changed price or item needs a fresh YES. Never send card numbers by text or chat; payment details are only used from what you saved in your secure vault or account, entered on the secure page.

5. Your accounts. If you save logins or tokens in the secure vault, or connect Google or WhatsApp, you are giving the assistant permission to use them for you, for the things you ask. Keep your own phone and accounts secure; anyone with your phone can use your assistant.

6. Fair use. The admin may pause, limit, or end access at any time, for example for abuse or overload.

7. Changes. These terms may change. If a new version requires it, you will be asked to agree again before using the assistant.`;

export const DEFAULT_PRIVACY = `Privacy Policy

1. What is stored. To work, the service stores on the operator's server: your phone number and name, your chat history with the assistant, notes, long-term memory facts and reminders you ask it to keep (or that it saves so it can help you later — you can see and forget them on your page), your settings, and usage counts. Logins, tokens, passwords, and AI keys you save are stored sealed (encrypted) in the secure vault — the assistant's AI never sees them and they are never shown in a chat.

2. Who can see it. The admin can see the list of users, usage counts, and activity records (for example when an order was confirmed or a login link was used), but not your chat contents in the dashboard, and never your vault secrets. Your chats are yours; the assistant never shares one person's information with another.

3. AI providers. Your messages are sent to the AI providers whose keys answer you (the system's keys, or your own keys if you added them) so they can generate answers. Their privacy policies apply to that processing.

4. WhatsApp. If you connect WhatsApp with an agent token, that chat is NOT end-to-end encrypted: messages pass through Meta's service to this server. Your normal WhatsApp chats are unaffected. Only you can talk to your agent.

5. Google. Sign in with Google uses only your Google account email address and basic profile (name) to prove who you are and link that identity to your phone-number account.

Separately, if you choose to connect your Google account, the assistant manages — only for you, and only for the things you ask — your Google Calendar (see, add, change and delete events), Google Drive (find, download, upload, create folders, move files to trash), Google Contacts (find, add and update contacts), Google Tasks (see, add, complete and delete tasks), YouTube (search, see your channel and videos, upload videos you send), Google Sheets (read and write cells and rows) and Google Docs (read, create and add text). Gmail is not accessed. Every change in your Google account (creating, editing, deleting, uploading or completing anything) happens only after you confirm it by replying YES to a confirmation question naming exactly what will change; nothing is changed silently. This Google data is used only to answer you, the person who connected the account. It is never sold, never shared with anyone else, never used for advertising, and never shown to another user. You can disconnect Google at any time on your page, and disconnecting revokes the assistant's access.

Storage and sharing of Google data: Google access tokens are stored sealed (encrypted) on the operator's server and are used only for what you ask; calendar, Drive, contacts, tasks, YouTube, Sheets and Docs contents are read to answer your question or changed only after your YES confirmation, and are not sold, not shared with anyone else, and not used for advertising or to train models. Your chat history (including answers that mention your Google data) is stored as described above; ask the admin to delete your account to remove it.

Deleting or revoking Google access: disconnect Google on your page at any time (this revokes the assistant's tokens), or revoke access yourself at myaccount.google.com/permissions. Ask the admin to remove your account and your stored data (history, notes, reminders, vault, keys, Google connection) is deleted; server backups may keep copies for a limited time.

This service's use and transfer of information received from Google APIs will adhere to the Google API Services User Data Policy, including the Limited Use requirements.

6. Orders and websites. When the assistant uses a website for you, that site sees what any visitor or account holder would show it, under that site's own privacy policy.

7. Deletion. Ask the admin to remove your account and your data (history, notes, reminders, vault, keys) is deleted. Backups on the server may keep copies for a limited time.

8. No selling. Your information is not sold. It is used only to run this assistant for you.

9. Contact. For privacy questions, or to ask for your account and data to be removed, contact the operator who gave you access to this assistant.`;

export function current() {
  return {
    version: Math.max(1, parseInt(setting('terms_version'), 10) || 1),
    require_reagree: setting('terms_reagree_required') !== '0',
    terms_text: String(setting('terms_text') || '') || DEFAULT_TERMS,
    privacy_text: String(setting('privacy_text') || '') || DEFAULT_PRIVACY,
    is_default: !String(setting('terms_text') || '') && !String(setting('privacy_text') || ''),
    updated_at: Number(setting('terms_updated_at')) || null,   // 1.1.41: shown on the public /privacy + /terms pages
  };
}
/** Publish edited text as a new version. requireReagree: everyone must agree again. */
export function publish({ terms_text, privacy_text, require_reagree } = {}, actor = 'admin') {
  const t = String(terms_text ?? '').trim(), p = String(privacy_text ?? '').trim();
  if (t.length < 50 || p.length < 50)
    throw Object.assign(new Error('Both the Terms and the Privacy Policy need real text (at least a few lines each).'), { status: 400 });
  const v = current().version + 1;
  setSetting('terms_text', t.slice(0, 30000));
  setSetting('privacy_text', p.slice(0, 30000));
  setSetting('terms_version', String(v));
  setSetting('terms_updated_at', String(now()));
  setSetting('terms_reagree_required', require_reagree ? '1' : '0');
  audit(actor, 'terms.published', `Terms/Privacy version ${v} published${require_reagree ? ' — everyone must agree again' : ' — only new accounts must agree'}`);
  return current();
}
export function needsAgree(user) {
  if (!cfg.termsGate || !user) return false;
  if (isAdminPhone(user.phone)) return false;               // the operator is exempt
  const cur = current();
  const agreed = Number(user.terms_version_agreed) || 0;
  if (agreed >= cur.version) return false;
  if (agreed > 0 && !cur.require_reagree) return false;      // grandfathered
  return true;
}
export function status(user) {
  const cur = current();
  return { version: cur.version, require_reagree: cur.require_reagree,
    agreed_version: Number(user?.terms_version_agreed) || 0,
    agreed_at: user?.terms_agreed_at || null, needs_agree: needsAgree(user) };
}
export function recordAgree(userId, via = 'app') {
  const cur = current();
  run('UPDATE users SET terms_version_agreed=?, terms_agreed_at=? WHERE id=?', cur.version, now(), Number(userId));
  audit('user#' + userId, 'terms.agreed', `agreed to Terms/Privacy version ${cur.version} by ${via}`);
  return status(userById(userId));
}
/** Short plain-text prompt for text/WhatsApp (most users have no internet). */
export function promptText(name = 'Message Assistant') {
  const cur = current();
  return `Before we start, please agree to the Terms of Use and Privacy Policy (version ${cur.version}).\n\nIn short: ${name} is an AI assistant provided as-is. Answers can be wrong, so check anything important. The operator takes no responsibility for AI answers, orders, messages, downtime, or other services. You are responsible for what you ask and order, and the assistant will always ask you to confirm before ordering. Your chats, notes and reminders are stored on the server; logins you save are sealed in a vault the AI never sees. WhatsApp agent chats are not end-to-end encrypted.\n\nReply AGREE to accept and start. Reply TERMS to read the full Terms and Privacy Policy first.`;
}
export function fullText() {
  const cur = current();
  return `${cur.terms_text}\n\n${cur.privacy_text}\n\nReply AGREE to accept (version ${cur.version}).`;
}
