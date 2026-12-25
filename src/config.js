// Message Assistant: runtime configuration from the environment (install.sh writes /etc/messageassistant/env).
// No secrets live here unless the admin chooses to put AI keys in the env file (they are imported once, encrypted).
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(here, '..');
export const VERSION = fs.readFileSync(path.join(APP_DIR, 'VERSION'), 'utf8').trim();
export const PRODUCT = 'Message Assistant';

const env = process.env;
const int = (v, d) => { const n = parseInt(v ?? '', 10); return Number.isFinite(n) ? n : d; };
export const cfg = {
  dataDir: env.MSA_DATA_DIR || '/var/lib/messageassistant',
  port: int(env.MSA_PORT, 8788),
  host: env.MSA_HOST || '127.0.0.1',
  publicUrl: (env.MSA_PUBLIC_URL || 'http://127.0.0.1:8788').replace(/\/+$/, ''),
  testMode: env.MSA_TEST_MODE === '1',
  batchMs: int(env.MSA_BATCH_MS, env.MSA_TEST_MODE === '1' ? 0 : 3000),   // 1.1.40: consecutive messages within this window = one turn, one answer
  termsGate: env.MSA_TERMS_GATE !== '0',   // 1.1.26: terms agreement gate (env off only for legacy tests; production always on)
  mockModule: env.MSA_MOCK_MODULE || '',
  geminiBase: env.MSA_GEMINI_BASE || '',          // test override
  cloudflareBase: env.MSA_CLOUDFLARE_BASE || '',  // test override (ends in /client/v4)
  pollinationsBase: (env.MSA_POLLINATIONS_BASE || 'https://image.pollinations.ai').replace(/\/+$/, ''),  // 1.1.45 free image fallback (test override)
  elevenlabsBase: (env.MSA_ELEVENLABS_BASE || 'https://api.elevenlabs.io').replace(/\/+$/, ''),  // 1.1.45 external TTS (test override)
  openaiTtsBase: (env.MSA_OPENAI_TTS_BASE || 'https://api.openai.com/v1').replace(/\/+$/, ''),  // 1.1.45 external TTS (test override)
  falBase: (env.MSA_FAL_BASE || 'https://queue.fal.run').replace(/\/+$/, ''),        // 1.1.46 real-motion video (test override)
  replicateBase: (env.MSA_REPLICATE_BASE || 'https://api.replicate.com/v1').replace(/\/+$/, ''),  // 1.1.46 (test override)
  realVideoPollMs: int(env.MSA_REAL_VIDEO_POLL_MS, 8000),  // 1.1.46: how often a real-scene job is checked
  realVideoTimeoutMs: int(env.MSA_REAL_VIDEO_TIMEOUT_MS, 600000),
  freeVideoTimeoutMs: int(env.MSA_FREE_VIDEO_TIMEOUT_MS, 900000), // 1.1.47 free queues are slow
  localVideoTimeoutMs: int(env.MSA_LOCAL_VIDEO_TIMEOUT_MS, 3600000),
  agnesBase: (env.MSA_AGNES_BASE || 'https://apihub.agnes-ai.com').replace(/\/+$/, ''),
  bigmodelBase: (env.MSA_BIGMODEL_BASE || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, ''),
  hfBase: (env.MSA_HF_BASE || 'https://huggingface.co').replace(/\/+$/, ''),
  hfWanBase: (env.MSA_HF_WAN_BASE || 'https://zerogpu-aoti-wan2-2-fp8da-aoti-faster.hf.space').replace(/\/+$/, ''),
  flowUrl: env.MSA_FLOW_URL || 'https://labs.google/fx/tools/flow',
  klingUrl: env.MSA_KLING_URL || 'https://klingai.com/',
  pixverseUrl: env.MSA_PIXVERSE_URL || 'https://app.pixverse.ai/',
  searchBase: env.MSA_SEARCH_BASE || '',          // test override for web_search
  newsBase: env.MSA_NEWS_BASE || '',              // test override for latest_news (Google News RSS)
  ytdlp: env.MSA_YTDLP || '',                     // yt-dlp binary for youtube_audio (blank = find it)
  partSeconds: int(env.MSA_PART_SECONDS, 900),    // 1.1.3: voice-note parts: audio longer than this is split (15 min)
  // Google Messages channel: 'web' = the real Playwright driver; 'mock' = in-memory (tests); 'off'
  channel: env.MSA_CHANNEL || 'web',
  gmUrl: (env.MSA_GM_URL || 'https://messages.google.com/web').replace(/\/+$/, ''),
  browserMode: env.MSA_BROWSER_MODE || 'auto',     // 1.0.6: auto = visible on a virtual screen when it is installed; basic = headless
  chromium: env.MSA_CHROMIUM || '',               // path to a Chromium; blank = Playwright's own (PLAYWRIGHT_BROWSERS_PATH)
  pollMs: int(env.MSA_POLL_MS, 4000),             // how often the conversation list is read (gentle)
  healthMs: int(env.MSA_HEALTH_MS, 30000),
  tickMs: int(env.MSA_TICK_MS, 20000),            // reminders
  countryCode: env.MSA_COUNTRY_CODE || '1',       // for numbers written without +
  // 1.1.24: WhatsApp Agents (each person pastes their own agent token; see whatsapp.js)
  whatsappBase: (env.MSA_WHATSAPP_BASE || 'https://api.whatsapp.com/agent/v1').replace(/\/+$/, ''),
  whatsappPollSeconds: int(env.MSA_WHATSAPP_POLL_SECONDS, 25),   // long-poll hold asked of Meta
  whatsappPollGapMs: int(env.MSA_WHATSAPP_POLL_GAP_MS, 4000),    // min gap between polls (limit ~15/min)
  whatsappBackoffMs: int(env.MSA_WHATSAPP_BACKOFF_MS, 15000),    // wait after a failed poll
  whatsappPairSeconds: int(env.MSA_WHATSAPP_PAIR_SECONDS, 25),    // 1.1.35 pairing window (held long-poll)
  whatsappConflictBackoffMs: int(env.MSA_WHATSAPP_CONFLICT_BACKOFF_MS, 30000),   // 1.1.37: first wait after a 409 (another reader), doubling
  whatsappConflictBackoffCapMs: int(env.MSA_WHATSAPP_CONFLICT_BACKOFF_CAP_MS, 300000),   // 1.1.37: longest 409 wait (5 min)
  whatsappTypingRefreshMs: int(env.MSA_WHATSAPP_TYPING_REFRESH_MS, 20000),   // 1.1.37: typing dies after ~25s (SDK), refresh before that
  whatsappTypingMaxMs: int(env.MSA_WHATSAPP_TYPING_MAX_MS, 600000),   // 1.1.37: never show typing longer than 10 min
  // 1.1.31: SimpleSender (admin's own API key; see simplesender.js)
  simplesenderBase: (env.MSA_SIMPLESENDER_BASE || 'https://simplesenderapi.com').replace(/\/+$/, ''),
  simplesenderPollMs: int(env.MSA_SIMPLESENDER_POLL_MS, 30000),  // polling fallback for inbound
  // 1.1.48: Juliet Agent API (each person pastes their own jul_ key; see juliet.js).
  // Docs print an http base, but https answers on the same host (checked 2026-12-25:
  // GET /me over https = 401 without a key), so the key only ever travels over https.
  julietBase: (env.MSA_JULIET_BASE || 'https://juliet.selahpass.com/agent-api/v1').replace(/\/+$/, ''),
  julietPollWait: int(env.MSA_JULIET_POLL_WAIT, 25),            // long-poll hold asked of Juliet (docs: 0-25)
  julietPollGapMs: int(env.MSA_JULIET_POLL_GAP_MS, 1000),       // min gap between polls
  julietBackoffMs: int(env.MSA_JULIET_BACKOFF_MS, 15000),       // first wait after a failed poll (doubles, capped)
  julietTypingRefreshMs: int(env.MSA_JULIET_TYPING_REFRESH_MS, 6000),  // typing shows ~8s; refresh before it dies
  julietTypingMaxMs: int(env.MSA_JULIET_TYPING_MAX_MS, 600000),
};
export function isHttps() { return cfg.publicUrl.startsWith('https://'); }
