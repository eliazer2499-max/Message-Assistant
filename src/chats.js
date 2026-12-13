// 1.1.27: multiple chats per person. One chat is the DEFAULT — the one text and
// WhatsApp use: incoming texts/WhatsApp messages land there and replies continue
// there. The person (in the app) or the assistant (tools) can create chats,
// rename them, and change which one is the default. Notes, reminders, vault,
// keys and sites stay per-person, not per-chat. Existing history became the
// first/default chat in the db migration — nothing was moved or lost.
import { all, get, run, now, audit, tx } from './db.js';

const cleanTitle = (t, fallback = 'New chat') => String(t || '').trim().slice(0, 80) || fallback;
export const publicChat = (c) => c ? { id: c.id, title: c.title, is_default: !!c.is_default, archived: !!c.archived,
  created: c.created, updated: c.updated,
  messages: get('SELECT COUNT(*) AS n FROM messages WHERE chat_id=?', c.id).n } : null;

/** The person's default chat, made on first need ("Main chat"). */
export function defaultChat(userId) {
  const uid = Number(userId);
  let c = get('SELECT * FROM chats WHERE user_id=? AND is_default=1 AND archived=0 ORDER BY id LIMIT 1', uid);
  if (c) return c;
  c = get('SELECT * FROM chats WHERE user_id=? AND archived=0 ORDER BY id LIMIT 1', uid);
  if (c) { run('UPDATE chats SET is_default=1 WHERE id=?', c.id); return get('SELECT * FROM chats WHERE id=?', c.id); }
  const t = now();
  const r = run("INSERT INTO chats(user_id, title, is_default, created, updated) VALUES(?, 'Main chat', 1, ?, ?)", uid, t, t);
  return get('SELECT * FROM chats WHERE id=?', Number(r.lastInsertRowid));
}
export const defaultChatId = (userId) => defaultChat(userId).id;

/** One of THIS person's chats (never another person's), or null. */
export function chatOf(userId, chatId) {
  if (!chatId) return null;
  return get('SELECT * FROM chats WHERE id=? AND user_id=?', Number(chatId), Number(userId)) || null;
}
/** Resolve a chat id for a job/message: the given chat if it is theirs, else the default. */
export function resolveChatId(userId, chatId) {
  const c = chatOf(userId, chatId);
  return c && !c.archived ? c.id : defaultChatId(userId);
}
export function listChats(userId, { archived = false } = {}) {
  defaultChat(userId);   // everyone always has at least the default
  return all(`SELECT * FROM chats WHERE user_id=? ${archived ? '' : 'AND archived=0'}
    ORDER BY is_default DESC, updated DESC, id DESC`, Number(userId)).map(publicChat);
}
export function createChat(userId, title = '', { makeDefault = false, actor = null } = {}) {
  const uid = Number(userId), t = now();
  const c = tx(() => {
    if (makeDefault) run('UPDATE chats SET is_default=0 WHERE user_id=?', uid);
    const r = run('INSERT INTO chats(user_id, title, is_default, created, updated) VALUES(?,?,?,?,?)',
      uid, cleanTitle(title), makeDefault ? 1 : 0, t, t);
    return get('SELECT * FROM chats WHERE id=?', Number(r.lastInsertRowid));
  });
  audit(actor || 'user#' + uid, 'chat.created', `"${c.title}" (#${c.id})${makeDefault ? ' — now the default for text & WhatsApp' : ''}`);
  return c;
}
export function renameChat(userId, chatId, title, actor = null) {
  const c = chatOf(userId, chatId); if (!c) throw notFound();
  run('UPDATE chats SET title=?, updated=? WHERE id=?', cleanTitle(title, c.title), now(), c.id);
  const fresh = get('SELECT * FROM chats WHERE id=?', c.id);
  audit(actor || 'user#' + Number(userId), 'chat.renamed', `#${c.id} → "${fresh.title}"`);
  return fresh;
}
export function setDefaultChat(userId, chatId, actor = null) {
  const uid = Number(userId);
  const c = chatOf(uid, chatId); if (!c) throw notFound();
  tx(() => {
    run('UPDATE chats SET is_default=0 WHERE user_id=?', uid);
    run('UPDATE chats SET is_default=1, archived=0, updated=? WHERE id=?', now(), c.id);
  });
  const fresh = get('SELECT * FROM chats WHERE id=?', c.id);
  audit(actor || 'user#' + uid, 'chat.default', `"${fresh.title}" (#${c.id}) is now the default for text & WhatsApp`);
  return fresh;
}
/** Archive (the app's delete): history is kept, the chat leaves the list. The default
 *  chat cannot be archived — make another chat the default first. */
export function archiveChat(userId, chatId, actor = null) {
  const c = chatOf(userId, chatId); if (!c) throw notFound();
  if (c.is_default) throw Object.assign(new Error('This is your default chat (text & WhatsApp). Make another chat the default first, then you can delete this one.'), { status: 400 });
  run('UPDATE chats SET archived=1, updated=? WHERE id=?', now(), c.id);
  audit(actor || 'user#' + Number(userId), 'chat.archived', `"${c.title}" (#${c.id})`);
  return get('SELECT * FROM chats WHERE id=?', c.id);
}
export function touchChat(chatId) { if (chatId) run('UPDATE chats SET updated=? WHERE id=?', now(), Number(chatId)); }
/** Find one of their chats by id or by (part of) its title — for the assistant tools. */
export function findChat(userId, ref) {
  const uid = Number(userId);
  if (ref === null || ref === undefined || ref === '') return null;
  if (/^\d+$/.test(String(ref).trim())) return chatOf(uid, Number(ref));
  const q = String(ref).trim().toLowerCase();
  const rows = all('SELECT * FROM chats WHERE user_id=? AND archived=0 ORDER BY is_default DESC, updated DESC', uid);
  return rows.find(c => c.title.toLowerCase() === q) || rows.find(c => c.title.toLowerCase().includes(q)) || null;
}
function notFound() { const e = new Error('That chat is not on your list any more'); e.status = 404; return e; }
