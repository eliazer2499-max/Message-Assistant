// 1.1.55: Mini + Feather + RAM guard (FLS "Maybe can we add both", after
// "Any lightwait"). Feather SmolLM2-360M (~419 MB RAM measured) and Mini
// Qwen2.5-0.5B (~600 MB) join Tiny/Better; a RAM guard refuses a download/run
// that does not fit total/free RAM (+ reserve for app/browsers) and pauses +
// escalates to cloud under memory pressure, so it cannot slow the server.
// 1.1.54: small local brain on the server for simple tasks (FLS "cell brain",
// confirmed: "Yes — small local brain on the server for simple tasks", and it
// must WORK and NOT SLOW EVERYTHING DOWN).
//
// Engine: llama.cpp llama-server (pinned release b13741, ubuntu-x64 CPU build,
// sha256-verified) + Qwen2.5 GGUF Q4_K_M (Tiny 1.5B default / Better 3B,
// sha256-verified from Hugging Face). Everything downloads ONCE into the data
// dir — never in the release package, no root, binds 127.0.0.1 only, runs at
// low OS priority with a thread cap that leaves CPU for the app / browser /
// WhatsApp, concurrency 1 (admin 1-2), hard timeout -> escalate to the big
// cloud chain. A busy local queue escalates instead of blocking other users.
//
// Routing is deterministic and safe: local ONLY for simple/basic things
// (greetings, short timeless questions, short rewrite/translate/summarize,
// how-to-use-Message-Assistant + integrations help). NEVER local for tools,
// orders/booking, Google, vault, browser, media generation, web/current
// facts, long/complex, code, or legal/medical/money advice. Empty / refusal /
// low-confidence / timeout output escalates automatically — the person sees
// one answer. It is NOT fine-tuned ("trained"): it is grounded with a system
// prompt + a local knowledge pack (Help/integrations/commands, searched
// first) + this person's own conversation context and long-term memory notes
// (same isolation — never another person's).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { cfg, PRODUCT } from './config.js';
import { setting, setSetting, audit, log, now } from './db.js';

export const ENGINE = {
  tag: 'b13741',
  file: 'llama-b13741-bin-ubuntu-x64.tar.gz',
  url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13741/llama-b13741-bin-ubuntu-x64.tar.gz',
  size: 24846340,
  sha256: 'dda15a9f84e1ce4931411e67c59cda3fd79e599b293f6414f4fe41cd4bae6c00',
};
export const MODELS = {
  feather: { id: 'feather', label: 'Feather — SmolLM2 360M (lightest)', short: 'SmolLM2-360M', file: 'smollm2-360m-instruct-q4_k_m.gguf',
    url: 'https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/resolve/7be6f65f1db715fe5dc5a4634c0d459b4eed42ec/SmolLM2-360M-Instruct-Q4_K_M.gguf',
    size: 270590880, sha256: '2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2',
    download_gb: '271 MB', ram_mb: 450, context_cap: 2048, tier: 'feather',
    ram: 'about 450 MB RAM while running (measured 419 MB) — for small servers; weakest answers, greetings/how-to/very short only' },
  mini: { id: 'mini', label: 'Mini — Qwen2.5 0.5B', short: 'Qwen2.5-0.5B', file: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
    url: 'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf',
    size: 491400032, sha256: '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db',
    download_gb: '491 MB', ram_mb: 650, context_cap: 2048, tier: 'mini',
    ram: 'about 650 MB RAM while running (measured ~600 MB) — better + multilingual, normal simple tasks' },
  qwen15: { id: 'qwen15', label: 'Tiny — Qwen2.5 1.5B', short: 'Qwen2.5-1.5B', file: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
    url: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf',
    size: 1117320736, sha256: '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e',
    download_gb: '1.1 GB', ram_mb: 1500, context_cap: 4096, tier: 'tiny',
    ram: 'about 1.5 GB RAM while running (measured 1.43 GB) — needs a 2.5 GB+ server' },
  qwen3: { id: 'qwen3', label: 'Better — Qwen2.5 3B', short: 'Qwen2.5-3B', file: 'qwen2.5-3b-instruct-q4_k_m.gguf',
    url: 'https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/7dabda4d13d513e3e842b20f0d435c732f172cbe/qwen2.5-3b-instruct-q4_k_m.gguf',
    size: 2104932768, sha256: '626b4a6678b86442240e33df819e00132d3ba7dddfe1cdc4fbb18e0a9615c62d',
    download_gb: '2.1 GB', ram_mb: 2800, context_cap: 4096, tier: 'better',
    ram: 'about 2.8 GB RAM while running — smarter, needs a 4 GB+ server, slower' },
};
export const ROUTINGS = ['simple', 'more', 'fallback', 'off'];

export const localEnabled = () => setting('local_brain_enabled') !== '0';
export const localRouting = () => { const r = setting('local_brain_routing'); return ROUTINGS.includes(r) ? r : 'simple'; };
export const RESERVE_MB = 700;   // RAM kept for the app + guest browsers + WhatsApp
export function ramInfo() {
  const mb = (b) => Math.round(b / 1048576);
  const over = process.env.MSA_LOCALBRAIN_RAM_MB;   // tests: "total,available" MB
  if (over) { const [t, a] = over.split(',').map(Number); return { total_mb: t || 0, available_mb: a ?? t ?? 0, swap_used_mb: 0, source: 'override' }; }
  let total = mb(os.totalmem()), available = mb(os.freemem()), swapUsed = 0, source = 'os';
  try {   // Linux: MemAvailable is the honest number; cgroup limit wins when smaller (VM/container)
    const mi = fs.readFileSync('/proc/meminfo', 'utf8');
    const get = (k) => { const m = mi.match(new RegExp('^' + k + ':\\s+(\\d+) kB', 'm')); return m ? Math.round(Number(m[1]) / 1024) : null; };
    if (get('MemTotal')) total = get('MemTotal');
    if (get('MemAvailable') !== null) available = get('MemAvailable');
    if (get('SwapTotal') !== null && get('SwapFree') !== null) swapUsed = get('SwapTotal') - get('SwapFree');
    source = 'meminfo';
    for (const base of ['/sys/fs/cgroup', '/sys/fs/cgroup/memory']) {
      try {
        const maxRaw = fs.readFileSync(base + (base.endsWith('memory') ? '/memory.limit_in_bytes' : '/memory.max'), 'utf8').trim();
        const curRaw = fs.readFileSync(base + (base.endsWith('memory') ? '/memory.usage_in_bytes' : '/memory.current'), 'utf8').trim();
        const max = Number(maxRaw), cur = Number(curRaw);
        if (max > 0 && max < 1e15 && mb(max) < total) { total = mb(max); available = Math.min(available, Math.max(0, mb(max - cur))); source = 'cgroup'; }
      } catch {}
    }
  } catch {}
  return { total_mb: total, available_mb: available, swap_used_mb: swapUsed, source };
}
export const recommendedModel = (info = ramInfo()) =>
  info.total_mb < 2500 ? MODELS.feather : info.total_mb < 4000 ? MODELS.mini : MODELS.qwen15;
/** RAM guard verdict for a model. Download needs total >= model + reserve;
 *  running needs available >= 3/4 model + 250 MB headroom right now. */
export function ramGuard(model, info = ramInfo()) {
  const needTotal = model.ram_mb + RESERVE_MB;
  const needAvail = Math.round(model.ram_mb * 0.75) + 250;
  const fitsTotal = info.total_mb >= needTotal;
  const fitsNow = info.available_mb >= needAvail;
  const rec = recommendedModel(info);
  return { fits_total: fitsTotal, fits_now: fitsNow, need_total_mb: needTotal, need_available_mb: needAvail,
    total_mb: info.total_mb, available_mb: info.available_mb, swap_used_mb: info.swap_used_mb, reserve_mb: RESERVE_MB,
    recommended: rec.id,
    words: fitsTotal
      ? model.label + ' fits: needs about ' + model.ram_mb + ' MB RAM + ' + RESERVE_MB + ' MB reserve for the app/browsers = ' + needTotal + ' MB; this server has ' + info.total_mb + ' MB total, ' + info.available_mb + ' MB available now.'
      : model.label + ' does NOT fit this server: it needs about ' + model.ram_mb + ' MB RAM + ' + RESERVE_MB + ' MB reserve for the app/browsers = ' + needTotal + ' MB total, but this server has only ' + info.total_mb + ' MB. It would swap and slow everything down, so the download/run is refused. Choose ' + rec.label + ' instead, or raise the server RAM.' };
}
export function localModel() {
  const chosen = MODELS[setting('local_brain_model')];
  if (!chosen) return recommendedModel();   // no choice yet: auto by RAM (Feather under 2.5 GB)
  // A too-big choice that was never downloaded (e.g. old Tiny default on a
  // 1.6 GB VM) falls back to the recommended model instead of slowing the box.
  if (!mockUrl() && !ramGuard(chosen).fits_total && !modelReady(chosen)) return recommendedModel();
  return chosen;
}
export const localDir = () => process.env.MSA_LOCALBRAIN_DIR || path.join(cfg.dataDir, 'local-brain');
const mockUrl = () => process.env.MSA_LOCALBRAIN_URL || '';   // tests: a fake llama-server
export function localThreads() {
  const set = parseInt(setting('local_brain_threads'), 10) || 0;
  const cores = (os.cpus() || []).length || 2;
  if (set > 0) return Math.max(1, Math.min(16, set));
  return Math.max(1, Math.min(4, Math.floor(cores / 2) || 1));   // leave at least half the CPU for everything else
}
export const localContext = () => Math.max(1024, Math.min(localModel().context_cap || 4096, parseInt(setting('local_brain_context'), 10) || 4096));   // Feather/Mini capped 2048 to save RAM
export const localMaxTokens = () => Math.max(50, Math.min(1000, parseInt(setting('local_brain_max_tokens'), 10) || 350));
export const localTimeoutMs = () => Math.max(5, Math.min(180, parseInt(setting('local_brain_timeout_seconds'), 10) || 45)) * 1000;
export const localConcurrency = () => Math.max(1, Math.min(2, parseInt(setting('local_brain_concurrency'), 10) || 1));
export const excludeOwnKeyUsers = () => setting('local_brain_exclude_own_keys') === '1';
export const pausedUntil = () => Number(setting('local_brain_paused_until')) || 0;
export const localPaused = () => pausedUntil() > now();

const engineDir = () => path.join(localDir(), 'llama-' + ENGINE.tag);
const serverBin = () => path.join(engineDir(), 'llama-server');
const modelPath = (m = localModel()) => path.join(localDir(), m.file);
const plain = (e) => String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 240);

const fileOkCache = new Map();   // hashing a 1-2 GB model on every status/classify would itself slow the server
function fileOk(p, size, sha) {
  try {
    const st = fs.statSync(p);
    if (st.size !== size) return false;
    const key = p + ':' + st.size + ':' + st.mtimeMs;
    if (fileOkCache.has(key)) return fileOkCache.get(key);
    if (process.env.MSA_LOCALBRAIN_SKIP_SHA === '1') { fileOkCache.set(key, true); return true; }
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(p, 'r'); const buf = Buffer.alloc(1 << 20);
    for (;;) { const n = fs.readSync(fd, buf, 0, buf.length, null); if (!n) break; h.update(buf.subarray(0, n)); }
    fs.closeSync(fd);
    const ok = h.digest('hex') === sha;
    fileOkCache.set(key, ok);
    return ok;
  } catch { return false; }
}
const engineReady = () => { try { return fs.existsSync(serverBin()); } catch { return false; } };
const modelReady = (m = localModel()) => fileOk(modelPath(m), m.size, m.sha256);
export const localDownloaded = () => !!mockUrl() || (engineReady() && modelReady());

// ---------------- knowledge pack (grounding, not fine-tuning) ----------------
// Searched first for basic/help questions; top hits ride in the local prompt.
export const KNOWLEDGE = [
  { id: 'commands', keys: ['command', 'commands', 'notes', 'forget', 'reset', 'new chat', 'stop', 'start', 'balance', 'how do i use', 'how to use', 'what can you do', 'help'],
    text: 'Commands people can text: NOTES = what the assistant remembers about them; FORGET ALL = delete those notes; RESET = clear this chat and start fresh; NEW CHAT = start a new chat (old one kept in the app); STOP = pause the assistant, START = turn it back on; BALANCE = SimpleSender credits left (free). The default chat is the one texts and WhatsApp use. People can ask in plain words for almost anything: questions, reminders, notes, pictures, videos, songs, ordering a car or food (always confirmed with YES first).' },
  { id: 'juliet', keys: ['juliet', 'jul_', 'connect your own agent'],
    text: 'Juliet: chat with the assistant inside the Juliet app. In Juliet: Settings → Agents → Connect your own agent, copy the jul_ agent key, then on the Message Assistant page: Connected accounts → Juliet → paste the key → Connect. The key is tested right away. Then say hi in that Juliet chat. If Juliet is connected, the sign-in PIN can also be sent to Juliet. No SimpleSender credits on Juliet.' },
  { id: 'whatsapp', keys: ['whatsapp', 'agent token', 'pair'],
    text: 'WhatsApp: in WhatsApp Settings → Agents → Create, copy the API token, paste it on the Message Assistant page under Connected accounts → WhatsApp, press Pair and say hi in the WhatsApp agent chat. Typing shows while the assistant works. If WhatsApp is connected, the sign-in PIN can go to WhatsApp.' },
  { id: 'simplesender', keys: ['simplesender', 'credits', 'texting number', 'dedicated number'],
    text: 'SimpleSender: text the assistant on a SimpleSender number. The system/general number uses the person\'s system credits (text BALANCE, free, to see them). A private SimpleSender account is the person\'s own key and number — their SimpleSender credits are the limit and no system credits are deducted; they choose who may text it (anyone or an allowed list).' },
  { id: 'google', keys: ['google', 'calendar', 'drive', 'contacts', 'tasks', 'youtube upload', 'sheets', 'docs', 'gmail'],
    text: 'Google: connect your own Google account under Connected accounts → Google to let the assistant manage Calendar, Drive, Contacts, Tasks, YouTube (including upload), Sheets and Docs. Every change waits for a clear YES first. Gmail is not included. Sign in with Google is linked to the phone number.' },
  { id: 'vault', keys: ['vault', 'password', 'login', 'card', 'payment', 'secret', 'api key'],
    text: 'Secure Vault: a person\'s own sealed logins, API keys/tokens and payment card on their page (Secure Vault tab), with Test, Edit and Disconnect per entry. Secrets are never shown, not even to the owner, and must never be sent by text. The assistant uses a saved login to sign in for them, and the card only at checkout after they reply YES to an order; only brand + last 4 digits are ever shown.' },
  { id: 'guestbrowser', keys: ['guest browser', 'browser tab', 'type your address', 'clear cookies'],
    text: 'Guest browser: the Browser tab on a person\'s page is their own isolated browser — type the address above, tap/scroll/type, tabs, downloads to My Stuff, sign in to sites themselves, Clear cookies any time. A few users can browse at once (default 3). "Ask assistant about this page" lets the assistant see that page and help in it while they watch, with a Stop button; paying/ordering/sending/deleting always waits for YES. Live view is a screenshot stream, so animation looks steppy.' },
  { id: 'yiddish', keys: ['yiddish', 'avremi', 'recording', 'read aloud', 'voice note'],
    text: 'Yiddish voice: ask "read this in Yiddish: …" and the assistant sends a Yiddish voice-note recording read by Avremi, the open-source Yiddish voice running free/local on the server (no key, $0). Nekudos and phonetic loshn-koydesh spelling are added behind the scenes so abbreviations sound right. A video with Yiddish narration uses this voice too.' },
  { id: 'signin', keys: ['sign in', 'signin', 'login', 'pin', 'otp', 'temporary pin', 'tmp pin', 'email sign'],
    text: 'Sign-in: phone number + one-time PIN sent only to a channel actually connected for that account (text, WhatsApp, Juliet, email), or a password, or Google, or email linked to the phone number. Sign in at {BASE}/ (main sign-in) or {BASE}/me (their own page: chat, Brain, Connected accounts, Secure Vault, My Stuff, Browser). If the admin set a temporary PIN for them, "I have a temporary PIN" appears on the regular sign-in page and no OTP is sent.' },
  { id: 'ordering', keys: ['order', 'book', 'gett', 'taxi', 'car', 'buy', 'yes'],
    text: 'Ordering: "How can I order?" gets information and options in full, ending with an offer. "Order me / I need one" starts an order: details gathered in chat, real options and price found, then a confirmation question — nothing is ordered or booked until the person replies YES. Rides and services count as orders; if Gett is the way, the assistant orders through Gett itself where a web route exists, else says so plainly and offers a local taxi with price. Never a card number by text.' },
  { id: 'media', keys: ['picture', 'image', 'video', 'song', 'youtube', 'music', 'audio', 'file', 'my stuff'],
    text: 'Pictures, videos, songs and files are always sent as the file itself, never a link (most people have no internet). A video request searches YouTube, a song request YouTube Music; a preview (thumbnail, title, artist, date, length) comes first and audio only after the person confirms. My Stuff holds only files the assistant made. Videos are free real motion scenes by default; canvas animated stills are only a labelled fallback.' },
  { id: 'memory', keys: ['remember', 'memory', 'what do you know about me', 'forget'],
    text: 'Long-term memory: the assistant remembers durable things a person tells it (preferences, family, projects, dates) across chats and channels, shown on their Brain page under "What I remember about you" with a Forget button per item. Secrets are never saved as notes — those belong in the Secure Vault.' },
  { id: 'aikeys', keys: ['ai key', 'brain', 'busy', 'resting', 'gemini', 'groq', 'own key', 'local brain', 'cell brain'],
    text: 'Brain / AI keys: answers run on AI keys in a fallback chain (Gemini → Groq → Cloudflare → OpenRouter …); a key on its limit rests and the next answers. A person may add their own AI keys under Brain on their page (sealed, theirs first) when the admin allows. The small local brain on the server answers simple/basic things free with no key; harder, tool, or current questions go to the big chain automatically, and it is also a fallback when cloud keys are resting.' },
  { id: 'chats', keys: ['chat', 'chats', 'my stuff', 'credits', 'connected accounts', 'my page', 'app'],
    text: 'Their page at {BASE}/me: Chat (multiple chats; the default chat is where texts/WhatsApp/Juliet land), Brain (what the assistant remembers, own AI keys), Connected accounts (WhatsApp, Juliet, SimpleSender, Google, email), Secure Vault (sealed logins/keys/card), My Stuff (only files the assistant made — incoming voice notes and media play in the chat, they are not saved there), and the Browser tab when the admin allows it. Credits are only for the SimpleSender general number; text BALANCE (free) to see them.' },
];
// The same user-facing pack rides in the cloud brain prompt too (1.1.54
// correction: knowledge lives in the AI, not on an admin Help page).
// {BASE} is the configured public base; the admin address is never included.
export function userKnowledgeText(base) {
  return KNOWLEDGE.map(k => '- ' + k.text.replaceAll('{BASE}', String(base || '').replace(/\/$/, ''))).join('\n');
}
export function searchKnowledge(text, max = 3) {
  const t = ' ' + String(text || '').toLowerCase() + ' ';
  const scored = KNOWLEDGE.map(k => ({ k, score: k.keys.reduce((n, w) => n + (t.includes(w) ? (w.includes(' ') ? 3 : 1) : 0), 0) }))
    .filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, max).map(x => x.k);
}

// ---------------- deterministic router ----------------
const SMALL_TALK = /^(hi+|hey+|hello+|yo|hiya|shalom|good (morning|afternoon|evening|night)|gm|gn|thanks?( you)?( so much)?|thx|ty|tysm|ok(ay)?|k|cool|great|nice|perfect|awesome|got it|sounds good|bye|see you|lol|haha+|yes|no|sure|amazing|wow|love it|👍|🙏|❤️|😊|😂)[\s!.,🙂😊🙏👍❤️😂]*$/iu;
// Never local: tools / actions / current facts / sensitive / code / media.
const HARD = [
  [/\b(remind|reminder|alarm|remember (that|this|my)|forget (that|this|all)|save (a |this )?note|add (a |to )?(note|task|contact|event)|cancel|delete|remove my|set (a|an|my)|change my|update my)\b/i, 'action/tool'],
  [/\b(order|book|buy|reserve|hire|gett|uber|yango|taxi|delivery|checkout|pay|payment|price|cost|how much|ticket|hotel|flight)\b/i, 'order/price'],
  [/\b(search|look ?up|google|find (me|the|a)|browse|open (the|this|a) (site|page|website|link|tab)|website|web ?site|browser|click|fill (in|out|the)|scroll|sign in to|log ?in to)\b/i, 'web/browser'],
  [/\b(weather|news|headline|score|hours|open(ing)? (hours|times)|close[sd]? at|schedule|timetable|departure|bus|train|zmanim|shabbos|shabbat|candle|havdalah|today|tonight|tomorrow|yesterday|latest|current|now\b|this week|exchange rate|stock)\b/i, 'current facts'],
  [/\b(calendar|gmail|email|drive|contacts?|tasks?|sheets?|docs?|upload|download|youtube|video|picture|photo|image|draw|generate|make (me )?(a|an|the) (video|picture|image|song|file|site|website|page)|voice note|recording|read (this|it)( aloud| in yiddish)?|yiddish recording|mp3|audio|file|pdf|extract|convert|publish|build)\b/i, 'media/tool'],
  [/\b(code|coding|program|script|function|bug|debug|html|css|javascript|python|sql|regex|json|github|deploy|server|api endpoint)\b|```/i, 'code'],
  [/\b(doctor|medical|diagnos|symptom|medicine|dosage|legal|lawyer|court|tax|invest|stock market|loan|mortgage|insurance claim|should i (take|buy|sell|invest))\b/i, 'sensitive advice'],
  [/https?:\/\/|www\.|\.(com|org|net|io)\b/i, 'link'],
  [/\b\d+\s*[-+*/x×]\s*\d+\b|\bcalculate\b/i, 'calc (existing tool)'],
];
const HELP_Q = /\b(how (do|can|to)|what is|what does|where (is|do)|explain|help|command|connect|set ?up|sign ?in|log ?in|juliet|whatsapp|simplesender|vault|guest browser|credits|balance|notes|forget|reset|new chat|stop|start)\b/i;
const SIMPLE_Q = /^(what|who|whom|whose|which|why|how|is|are|was|were|do|does|did|can|could|should|would|have|has)\b/i;
const REWRITE = /\b(translate|rewrite|reword|summari[sz]e|shorten|fix (the )?(spelling|grammar)|spell|meaning of|what does .{1,40} mean|say .{1,60} in (yiddish|hebrew|english|spanish|french|german)|in yiddish|in hebrew)\b/i;

/**
 * classify(text, {mode, hasMedia}) -> {route:'local'|'cloud', kind, reason}
 * mode: simple | more | fallback (fallback classifies like 'more' — it only
 * runs when the cloud chain cannot answer).
 */
export function classifyLocal(text, { mode = 'simple', hasMedia = false, tier = null } = {}) {
  const feather = (tier || localModel().tier) === 'feather';
  const t = String(text || '').trim();
  const cloud = (reason) => ({ route: 'cloud', kind: 'cloud', reason });
  if (!t) return cloud('empty');
  if (hasMedia) return cloud('media attached');
  const maxLen = feather ? 300 : mode === 'simple' ? 600 : 1500;
  if (t.length > maxLen) return cloud('long (' + t.length + ' chars)');
  if ((t.match(/\?/g) || []).length > 2) return cloud('several questions');
  for (const [re, why] of HARD) {
    // help/how-to about an integration is basic even though it names it
    if (why === 'media/tool' && HELP_Q.test(t) && /\b(how|what|where|explain|help|connect)\b/i.test(t)
        && !/\b(make|generate|draw|upload|download|send me|play)\b/i.test(t)) continue;
    if (why === 'web/browser' && HELP_Q.test(t) && /\b(guest browser|browser tab)\b/i.test(t)) continue;
    if (why === 'order/price' && /\bhow (can|do|does)\b[^.?!]{0,40}\b(order|book|work)\b/i.test(t)) continue;   // order INFO is basic; ordering itself never is
    if (why === 'action/tool' && /\b(what|how|explain|help)\b[^.?!]{0,40}\b(notes|forget|reset|stop|start|command)/i.test(t)) continue;
    if (re.test(t)) return cloud(why);
  }
  if (SMALL_TALK.test(t)) return { route: 'local', kind: 'small_talk', reason: 'greeting/small talk' };
  const hits = searchKnowledge(t);
  if (hits.length && HELP_Q.test(t)) return { route: 'local', kind: 'help', reason: 'basic help: ' + hits.map(h => h.id).join(',') };
  if (REWRITE.test(t)) {
    if (feather && (t.length > 160 || /summari[sz]e/i.test(t))) return cloud('too much for Feather');
    return { route: 'local', kind: 'rewrite', reason: 'short rewrite/translate/summarize' };
  }
  if (/^(tell me )?(a )?(joke|story|riddle|poem)\b/i.test(t) && t.length <= 200) {
    if (feather && !/joke/i.test(t)) return cloud('creative writing is too much for Feather');
    return { route: 'local', kind: 'chat', reason: 'short creative chat' };
  }
  if (SIMPLE_Q.test(t) || /\?$/.test(t)) {
    if (feather && t.length > 90) return cloud('question too long for Feather');
    if (mode === 'simple' && t.length > 240) return cloud('question too long for simple mode');
    return { route: 'local', kind: 'question', reason: 'short timeless question' };
  }
  if (t.length <= (feather ? 100 : 160) && t.split(/\s+/).length <= 25) return { route: 'local', kind: 'chat', reason: 'short chat' };
  return cloud('not clearly simple');
}

// ---------------- download / install (background, verified) ----------------
let job = null;   // {state, progress, detail, promise}
async function downloadTo(url, dest, size, sha, onBytes) {
  if (fileOk(dest, size, sha)) { onBytes(size); return; }
  const r = await fetch(url, { signal: AbortSignal.timeout(60 * 60000), headers: { 'User-Agent': 'MessageAssistant' }, redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error('download answered ' + r.status + ' for ' + path.basename(dest));
  const tmp = dest + '.tmp';
  const hash = crypto.createHash('sha256');
  const ws = fs.createWriteStream(tmp);
  let got = 0;
  for await (const chunk of r.body) { hash.update(chunk); got += chunk.length; onBytes(chunk.length); ws.write(chunk); }
  await new Promise((res, rej) => ws.end(e => e ? rej(e) : res()));
  if (got !== size) { fs.rmSync(tmp, { force: true }); throw new Error(path.basename(dest) + ' downloaded ' + got + ' bytes, expected ' + size + ' — try again'); }
  if (process.env.MSA_LOCALBRAIN_SKIP_SHA !== '1' && hash.digest('hex') !== sha) {
    fs.rmSync(tmp, { force: true }); throw new Error(path.basename(dest) + ' checksum did not match — not used, try again');
  }
  fs.renameSync(tmp, dest);
}
function runCmd(cmd, args, ms) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error(cmd + ' took too long')); }, ms);
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; if (err.length > 50000) err = err.slice(-50000); });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error((err || out || cmd + ' exit ' + code).trim().slice(-300))); });
  });
}

export function ensureLocalBrain(actor = 'system') {
  if (!localEnabled()) return Promise.resolve(localStatus());
  if (!mockUrl()) {
    const g = ramGuard(localModel());
    if (!g.fits_total) {   // RAM guard: refuse rather than swap/slow everything
      setSetting('local_brain_error', g.words);
      audit(actor, 'brain.local_ram_refused', g.words);
      return Promise.resolve(localStatus());
    }
  }
  if (mockUrl() || (engineReady() && modelReady())) return Promise.resolve(localStatus());
  if (job) return job.promise;
  const m = localModel();
  const total = ENGINE.size + m.size;
  let done = 0;
  job = { state: 'downloading', progress: 0, detail: 'Downloading the local brain (' + m.label + ', ' + m.download_gb + ' + engine)…', started: now() };
  job.promise = (async () => {
    try {
      fs.mkdirSync(localDir(), { recursive: true, mode: 0o700 });
      setSetting('local_brain_error', '');
      const tick = (n) => { done += n; job.progress = Math.min(99, Math.round(done / total * 100)); };
      if (!engineReady()) {
        const tarball = path.join(localDir(), ENGINE.file);
        await downloadTo(ENGINE.url, tarball, ENGINE.size, ENGINE.sha256, tick);
        job.state = 'installing'; job.detail = 'Installing the local brain engine (llama.cpp)…';
        await runCmd('tar', ['-xzf', tarball, '-C', localDir()], 5 * 60000);
        fs.rmSync(tarball, { force: true });
        if (!engineReady()) throw new Error('engine downloaded but llama-server was not in it');
        try { fs.chmodSync(serverBin(), 0o755); } catch {}
      } else tick(ENGINE.size);
      job.state = 'downloading'; job.detail = 'Downloading ' + m.label + ' (' + m.download_gb + ')…';
      await downloadTo(m.url, modelPath(m), m.size, m.sha256, tick);
      audit(actor, 'brain.local_ready', m.label + ' + llama.cpp ' + ENGINE.tag + ' ready in ' + localDir());
      warmLocalBrain();   // load the model now (background) so the first answer is not a cold start
      log('localbrain', 'ready', m.short);
      job = null;
      return localStatus();
    } catch (e) {
      setSetting('local_brain_error', plain(e));
      audit(actor, 'brain.local_download_failed', plain(e));
      log('localbrain', 'download/install failed:', plain(e));
      throw e;
    } finally { const j = job; job = null; if (j) j.progress = 100; }
  })();
  job.promise.catch(() => {});
  return job.promise;
}

export async function removeLocalModel(id, actor = 'admin') {
  const m = MODELS[id]; if (!m) throw Object.assign(new Error('Unknown local brain model.'), { status: 400 });
  if (job) throw Object.assign(new Error('The local brain is downloading right now — wait for it to finish, then remove.'), { status: 409 });
  if (server && server.modelId === m.id) await stopLocalServer();   // switching/removing stops the running one; only one runs at a time
  fs.rmSync(modelPath(m), { force: true });
  audit(actor, 'brain.local_model_removed', m.label);
  return localStatus();
}
export async function removeLocalBrain(actor = 'admin') {
  if (job) throw Object.assign(new Error('The local brain is downloading right now — wait for it to finish, then remove.'), { status: 409 });
  await stopLocalServer();
  fs.rmSync(localDir(), { recursive: true, force: true });
  setSetting('local_brain_error', ''); setSetting('local_brain_paused_until', '0'); setSetting('local_brain_pause_reason', '');
  audit(actor, 'brain.local_removed', localDir());
  return localStatus();
}

// ---------------- llama-server process (localhost, low priority) ----------------
let server = null;   // {proc, port, modelId, threads, context, parallel, started, ready}
let serverStarting = null;
const freePort = () => new Promise((resolve, reject) => {
  import('node:net').then(({ createServer }) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  }, reject);
});
// Warm start (background, low priority): model load took ~40s cold in local
// proof, so load it after download/boot instead of on the first question.
export function warmLocalBrain() {
  try { if (localEnabled() && localRouting() !== 'off' && localDownloaded() && !mockUrl()) startServer().catch(() => {}); } catch {}
}
export async function stopLocalServer() {
  const s = server; server = null; serverStarting = null;
  if (s && s.proc && !s.proc.killed) { try { s.proc.kill('SIGTERM'); } catch {} }
}
async function startServer() {
  if (mockUrl()) return { base: mockUrl().replace(/\/+$/, ''), mock: true };
  const m = localModel(), threads = localThreads(), context = localContext(), parallel = localConcurrency();
  if (server && server.ready && server.modelId === m.id && server.threads === threads
      && server.context === context && server.parallel === parallel && server.proc && !server.proc.killed)
    return { base: 'http://127.0.0.1:' + server.port };
  if (serverStarting) return serverStarting;
  serverStarting = (async () => {
    await stopLocalServer();
    const port = await freePort();
    const args = ['-m', modelPath(m), '--host', '127.0.0.1', '--port', String(port),
      '-t', String(threads), '-tb', String(threads),
      '-c', String(context * parallel), '--parallel', String(parallel),
      '--cache-ram', '0', '--alias', 'local-brain'];
    const proc = spawn(serverBin(), args, { cwd: engineDir(), stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    proc.stdout.on('data', d => { tail = (tail + d).slice(-2000); });
    proc.stderr.on('data', d => { tail = (tail + d).slice(-2000); });
    try { os.setPriority(proc.pid, 10); } catch {}   // low priority: app/browser/WhatsApp win the CPU
    const rec = { proc, port, modelId: m.id, threads, context, parallel, started: now(), ready: false };
    server = rec;
    proc.on('exit', (code) => {
      if (server === rec) server = null;
      if (!rec.ready) log('localbrain', 'llama-server exited early', code, tail.slice(-300));
    });
    const deadline = now() + 180000;
    for (;;) {
      if (proc.killed || proc.exitCode !== null) throw new Error('local brain engine stopped while loading' + (tail ? ': ' + tail.trim().slice(-200) : ''));
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(3000) });
        if (r.ok) break;
      } catch {}
      if (now() > deadline) { try { proc.kill('SIGKILL'); } catch {} throw new Error('local brain engine took too long to load the model'); }
      await new Promise(r => setTimeout(r, 500));
    }
    rec.ready = true;
    audit('system', 'brain.local_started', m.label + ', ' + threads + ' thread(s), context ' + context + ', parallel ' + parallel + ', low priority, 127.0.0.1 only');
    return { base: 'http://127.0.0.1:' + port };
  })();
  try { return await serverStarting; } finally { serverStarting = null; }
}

// ---------------- performance guard: queue + outcomes + auto-pause ----------------
let inFlight = 0;
const waiters = [];
function acquire(ms) {
  if (inFlight < localConcurrency()) { inFlight++; return Promise.resolve(true); }
  return new Promise((resolve) => {
    const w = { resolve, timer: null };
    w.timer = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); resolve(false); }, ms);
    waiters.push(w);
  });
}
function release() {
  const w = waiters.shift();
  if (w) { clearTimeout(w.timer); w.resolve(true); }   // slot passes straight to the waiter
  else inFlight = Math.max(0, inFlight - 1);
}
const outcomes = [];   // {ok, ms, at} last 20, for the auto-pause guard
export function recordOutcome(ok, ms) {
  outcomes.push({ ok: !!ok, ms: ms || 0, at: now() });
  while (outcomes.length > 20) outcomes.shift();
  const recent = outcomes.slice(-10);
  if (!ok && recent.length >= 8 && !localPaused()) {   // only a fresh failure trips it — recovery successes must not re-pause
    const fails = recent.filter(o => !o.ok).length;
    const avg = recent.reduce((a, o) => a + o.ms, 0) / recent.length;
    if (fails >= 5 || avg > Math.min(localTimeoutMs() * 0.9, 30000)) {
      const reason = fails >= 5
        ? 'local brain failed ' + fails + ' of the last ' + recent.length + ' tries'
        : 'local brain averaged ' + Math.round(avg / 1000) + 's an answer';
      setSetting('local_brain_paused_until', String(now() + 30 * 60000));
      setSetting('local_brain_pause_reason', reason);
      audit('system', 'brain.local_paused', reason + ' — local routing paused 30 minutes so nothing slows down; cloud answers meanwhile. Admin: Settings → Brain → Local brain.');
      log('localbrain', 'auto-paused:', reason);
    }
  }
}
export const localStats = () => ({
  in_flight: inFlight, waiting: waiters.length, concurrency: localConcurrency(),
  recent: outcomes.length,
  recent_ok: outcomes.filter(o => o.ok).length,
  avg_ms: outcomes.length ? Math.round(outcomes.reduce((a, o) => a + o.ms, 0) / outcomes.length) : null,
  paused_until: pausedUntil(), pause_reason: setting('local_brain_pause_reason') || '',
});

// ---------------- status ----------------
export function localStatus() {
  const m = localModel(), enabled = localEnabled(), routing = localRouting();
  let state, detail;
  if (job) { state = job.state; detail = job.detail; }
  else if (localDownloaded()) { state = server && server.ready ? 'running' : 'ready'; detail = m.label + ' is on this server (free/local, no key).'; }
  else if (setting('local_brain_error')) { state = 'failed'; detail = setting('local_brain_error'); }
  else { state = 'not_downloaded'; detail = 'Not downloaded yet. First download: ' + m.label + ' (' + m.download_gb + ') + the llama.cpp engine (25 MB), once only.'; }
  const paused = localPaused();
  return { enabled, routing, model: m.id, model_label: m.label, models: Object.values(MODELS).map(x =>
      ({ id: x.id, label: x.label, download_gb: x.download_gb, ram: x.ram, ram_mb: x.ram_mb, size: x.size, fits: ramGuard(x).fits_total, downloaded: mockUrl() ? true : modelReady(x) })),
    state, detail, progress: job ? job.progress : (state === 'ready' || state === 'running' ? 100 : 0),
    ram: ramInfo(), ram_guard: ramGuard(m), recommended_model: recommendedModel().id,
    recommended_label: recommendedModel().label,
    threads: localThreads(), cores: (os.cpus() || []).length || null, context: localContext(),
    max_tokens: localMaxTokens(), timeout_seconds: Math.round(localTimeoutMs() / 1000),
    concurrency: localConcurrency(), exclude_own_keys: excludeOwnKeyUsers(),
    paused, paused_until: pausedUntil(), pause_reason: setting('local_brain_pause_reason') || '',
    stats: localStats(), dir: localDir(),
    words: !ramGuard(m).fits_total && state !== 'running' ? ramGuard(m).words
      : !enabled ? 'Local brain is switched off.'
      : routing === 'off' ? 'Local brain routing is off — every answer uses the cloud chain.'
      : paused ? 'Local brain paused itself for 30 minutes (' + (setting('local_brain_pause_reason') || 'slow/failing') + ') so nothing slows down — cloud answers meanwhile.'
      : state === 'running' ? 'Local brain running ✓ — ' + m.label + ', free/local, ' + localThreads() + ' thread(s), low priority.'
      : state === 'ready' ? 'Local brain ready ✓ — ' + m.label + ' downloaded; it starts by itself on the first simple question.'
      : state === 'downloading' ? 'Downloading the local brain… ' + job.progress + '%'
      : state === 'installing' ? 'Installing the local brain engine…'
      : state === 'failed' ? 'Local brain download failed: ' + detail + ' Press Download to try again.'
      : 'Local brain not downloaded yet (' + m.download_gb + ', once). Press Download — until then every answer uses the cloud chain as today.' };
}
export const localReady = () => localEnabled() && localRouting() !== 'off' && !localPaused() && !job && localDownloaded() && (!!mockUrl() || ramGuard(localModel()).fits_total);

// ---------------- prompt (grounded: knowledge + memory + context) ----------------
export function buildLocalMessages({ user, text, items = [], memoryNotes = [], knowledge = null, language = '', style = '', name = '' }) {
  const tz = setting('timezone') || 'America/New_York';
  const nowText = new Date().toLocaleString('en-US', { timeZone: tz, dateStyle: 'full', timeStyle: 'short' });
  const hits = knowledge || searchKnowledge(text);
  const notes = (memoryNotes || []).slice(0, 30).map(n => '- ' + String(n.fact || n).slice(0, 200)).join('\n');
  const system = [
    'You are ' + (setting('assistant_name') || PRODUCT) + ', a friendly AI assistant people use by text message. You are the small local brain on the server: you answer ONLY simple/basic things, short and plain, like a real person. Plain text for a phone, no Markdown, usually under 80 words.',
    'Now: ' + nowText + ' (' + tz + ').' + (name ? ' Their name: ' + name + '.' : '')
      + (language ? ' Answer in ' + language + '.' : ' Answer in the language they write in.')
      + (style ? ' How they like answers: ' + style + '.' : ''),
    hits.length ? 'How Message Assistant works (use this, do not invent other steps):\n' + hits.map(h => h.text.replaceAll('{BASE}', String(cfg.publicUrl || '').replace(/\/$/, ''))).join('\n') : '',
    notes ? 'What you remember about THIS person (only them; use naturally, do not recite):\n' + notes : '',
    'Most people here have NO internet: answer in full in the text, no links — except the sign-in address itself when they ask where/how to sign in: main sign-in ' + cfg.publicUrl + '/ and their page ' + cfg.publicUrl + '/me. NEVER give an admin login/address or admin-only information to a user; if asked, say admin sign-in is separate and only for the admin, without the address. Never invent current facts (times, prices, weather, news, schedules). If the message needs a tool, the web, current facts, an action (reminder, order, booking, sending, changing anything), or you are not sure — reply with exactly ESCALATE and nothing else; the big brain will answer instead. Never reply with just "Done."',
  ].filter(Boolean).join('\n\n');
  const history = (items || []).filter(it => (it.role === 'user' || it.role === 'assistant') && it.text)
    .slice(-8).map(it => ({ role: it.role, content: String(it.text).slice(0, 800) }));
  if (!history.length || history[history.length - 1].role !== 'user' || history[history.length - 1].content !== String(text).slice(0, 800))
    history.push({ role: 'user', content: String(text).slice(0, 2000) });
  return [{ role: 'system', content: system }, ...history];
}

const REFUSAL = /\b(i (cannot|can't|can not|am unable)|as an ai|i'?m (just )?a (small|language) model|i don'?t have (access|the ability|real[- ]time))\b/i;
export function localAnswerOk(text) {
  const t = String(text || '').trim();
  if (!t || t.length < 2) return { ok: false, why: 'empty' };
  if (/^ESCALATE\.?$/i.test(t) || /\bNEED_TOOLS\b/.test(t)) return { ok: false, why: 'escalate' };
  if (/^done[\s✓✔!.—-]*((that is|it is)\s+taken care of\.?)?$/i.test(t)) return { ok: false, why: 'bare Done' };
  if (REFUSAL.test(t)) return { ok: false, why: 'refusal' };
  return { ok: true, text: t };
}

/**
 * Try the local brain. Returns {text, usage, ms, model, kind} or throws an
 * error with .localWhy ('timeout'|'queue'|'empty'|'refusal'|'escalate'|...).
 * The caller escalates to the cloud chain on any throw — one answer total.
 */
export async function answerLocal({ user, text, items = [], memoryNotes = [], language = '', style = '', name = '', kind = 'chat', timeoutMs = null }) {
  const t0 = now();
  const budget = timeoutMs || localTimeoutMs();
  if (!mockUrl()) {   // runtime RAM guard: pressure -> pause local, stop it to free RAM, escalate to cloud
    const info = ramInfo(), g = ramGuard(localModel(), info);
    const running = !!(server && server.ready && server.modelId === localModel().id);
    if ((!running && !g.fits_now) || info.available_mb < 200 || info.swap_used_mb > 512) {
      const reason = 'low RAM (' + info.available_mb + ' MB available of ' + info.total_mb + ' MB' + (info.swap_used_mb ? ', swap used ' + info.swap_used_mb + ' MB' : '') + ')';
      setSetting('local_brain_paused_until', String(now() + 10 * 60000));
      setSetting('local_brain_pause_reason', reason);
      audit('system', 'brain.local_ram_paused', reason + ' — local paused 10 minutes and stopped to free RAM; cloud answers meanwhile, auto-resume when RAM is safe.');
      await stopLocalServer();
      const e = new Error('local brain paused: ' + reason); e.localWhy = 'ram'; throw e;
    }
  }
  const got = await acquire(Math.min(3000, budget / 4));   // busy queue: escalate fast, never block others
  if (!got) { const e = new Error('local brain queue busy'); e.localWhy = 'queue'; recordOutcome(false, now() - t0); throw e; }
  try {
    const { base } = await startServer();
    const left = budget - (now() - t0);
    if (left < 1000) { const e = new Error('local brain out of time before starting'); e.localWhy = 'timeout'; throw e; }
    const messages = buildLocalMessages({ user, text, items, memoryNotes, language, style, name });
    let r;
    try {
      r = await fetch(base + '/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(left),
        body: JSON.stringify({ model: 'local-brain', messages, temperature: 0.4, max_tokens: localMaxTokens(), stream: false }),
      });
    } catch (e) {
      const err = new Error('local brain ' + (e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timed out after ' + Math.round(budget / 1000) + 's' : plain(e)));
      err.localWhy = (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'engine';
      throw err;
    }
    if (!r.ok) { const e = new Error('local brain engine answered ' + r.status); e.localWhy = 'engine'; throw e; }
    const data = await r.json().catch(() => ({}));
    const raw = data?.choices?.[0]?.message?.content || '';
    let check = localAnswerOk(raw);
    if (check.ok && kind === 'help') {
      // Feather measured mangling multi-step help (invented buttons, lost the
      // jul_ key): if key terms from the knowledge pack are missing, answer
      // with the exact knowledge text instead of a wrong paraphrase.
      const hits = searchKnowledge(text);
      const keyTerms = { juliet: ['jul_', 'connected accounts'], whatsapp: ['connected accounts'], vault: ['secure vault'], guestbrowser: ['browser tab'], signin: ['pin'], simplesender: ['credits'], yiddish: ['yiddish'] };
      const missing = hits.some(h => (keyTerms[h.id] || []).some(term => !check.text.toLowerCase().includes(term)));
      if (missing && hits.length) check = { ok: true, text: hits.map(h => h.text.replaceAll('{BASE}', String(cfg.publicUrl || '').replace(/\/$/, ''))).join(' ') };
    }
    if (!check.ok) { const e = new Error('local brain answer not usable (' + check.why + ')'); e.localWhy = check.why; throw e; }
    const u = data.usage || {};
    const ms = now() - t0;
    recordOutcome(true, ms);
    audit('assistant', 'brain.local_answered', 'user ' + (user?.id ?? '?') + ': ' + kind + ' answered locally (' + localModel().short + ', ' + ms + ' ms)');
    return { text: check.text, ms, model: localModel().short, kind,
      usage: { tokens_in: u.prompt_tokens || 0, tokens_out: u.completion_tokens || 0,
        tokens_total: u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0)) } };
  } catch (e) {
    if (e.localWhy !== 'queue') recordOutcome(false, now() - t0);
    audit('assistant', 'brain.local_escalated', 'user ' + (user?.id ?? '?') + ': ' + kind + ' escalated to the big chain (' + (e.localWhy || 'error') + ')');
    throw e;
  } finally { release(); }
}

export async function testLocalBrain(actor = 'admin') {
  if (!localDownloaded()) {
    ensureLocalBrain(actor);
    return { ok: false, downloading: true, status: localStatus(),
      words: localStatus().words + ' Press Test again when it says ready.' };
  }
  const t0 = now();
  try {
    const out = await answerLocal({ user: { id: 0 }, text: 'How do I connect Juliet? Answer in two short sentences.', kind: 'test' });
    audit(actor, 'brain.local_test', 'ok ' + out.ms + ' ms');
    return { ok: true, answer: out.text, ms: out.ms, seconds: Math.round(out.ms / 100) / 10, status: localStatus(),
      words: 'Local brain works ✓ — ' + localModel().label + ' answered in ' + (Math.round(out.ms / 100) / 10) + 's (free/local, no key): "' + out.text.slice(0, 220) + '"' };
  } catch (e) {
    audit(actor, 'brain.local_test', 'failed: ' + plain(e));
    return { ok: false, ms: now() - t0, status: localStatus(),
      words: 'Local brain test did not answer (' + plain(e) + '). Simple questions will use the cloud chain until this works; check the status above and press Download/Test again.' };
  }
}
