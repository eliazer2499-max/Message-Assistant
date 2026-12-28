# Message Assistant

A multi-user AI assistant that people use by **texting** a phone number (RCS / Google Messages).
It runs on your own Ubuntu server, **beside My Assistant** (its own service, port 8788, folders, address and command), and it stays $0: it uses only the free AI keys you give it.

- **Channel:** the server signs in to Google Messages for web with its own Google account, paired with the phone that has RCS. People text that phone's number; the assistant reads the chat and answers in the same chat. One hidden Chromium browser does this, gently (it reads the chat list every few seconds, one action at a time).
- **Approval:** anyone who texts is *waiting* until you approve them. They get one polite "waiting for approval" text, then nothing. You approve, block or remove people in the dashboard (or by text: `APPROVE 12`).
- **Admin login:** your phone number → a 6-digit code is texted to you through the same Google Messages session. Backup: username + password.
- **Per person:** each approved number has its own conversation history, notes, reminders, settings, usage and browser cookies. Nobody sees anybody else's.
- **AI:** one agent thinks for every message, using your list of free AI keys in your order (Gemini → Groq → Cloudflare → OpenRouter → Gemini 2 → any others). A key that hits its limit rests and comes back by itself; the next key answers meanwhile. If every key is resting, the person gets one "Busy right now, one moment" text and the answer follows when a key is free.
- **Tools:** web search (DuckDuckGo → Bing fallback), latest news (Google News), reading pages, a real browser (open, click, type, scroll, screenshot), calculator, reminders, notes, and media work (find a video on YouTube, download it with yt-dlp and send its audio as a voice-note file; extract the audio from a video file link too; needs ffmpeg + yt-dlp, which the installer adds). Most people texting have **no internet**, so answers are given in full in the text and links are sent only when a person asks for one.
- **User guest browser (1.1.50, mobile/start-page/multi-user 1.1.51):** admin-enabled Browser tab on each person's page — their own isolated guest browser (own cookies/sign-ins, tabs, tap/type/scroll, downloads to My stuff, Clear cookies) that they drive themselves; the assistant can see that page (text + screenshot) and click/fill/open in it when asked, with YES confirmation before paying/ordering/sending/deleting and a Stop assistant button. Admin: Settings → Assistant → User guest browser (on/off, assistant help, max open, idle close) + per-person override in People; monitor shows who has one open and on what domain. On a phone it renders phone-sized and near full-screen with a designed start page ("Type your address above", shortcuts, recent sites); a few users (default 3, admin 1–10) can browse at the same time, each isolated.
- **Temporary sign-in PIN per person (1.1.52):** admin sets a temporary PIN for one user in People → person → Temporary sign-in PIN (typed 4–8 digits or generated 6, shown once; works 1 hour / 24 hours default / 7 days / until removed; optional one-time use; only a scrypt hash stored, never shown again). That person signs in on the regular sign-in page with phone + PIN — no one-time PIN sent — and the "I have a temporary PIN" option appears only for accounts that have one active. Never opens admin, even for the admin's own number; wrong tries count toward the IP block and 10 wrong tries lock the PIN until the admin sets a new one. Separate from the global temporary PIN at /admin "Sign in as user".
- **The AI knows the user info (1.1.52 Help page removed in 1.1.54, FLS correction):** no admin Help page and no login-address cards — the assistant itself knows the user-facing info (user sign-in address from the configured public base, how sign-in works, connectors/integrations user steps, commands, credits, My Stuff, chats) in both the cloud brain prompt and the local-brain knowledge pack, and answers in full in chat when asked. It never gives an admin login/address to regular users.
- **Yiddish voice (1.1.53):** "read this in Yiddish" returns a voice-note recording read by Avremi, the open-source Yiddish voice, running free/local on the server (no key, $0; video Yiddish narration uses it too). The brain adds nekudos + phonetic loshn-koydesh before reading so abbreviations pronounce right. The 63 MB model is not in the package — it downloads once (sha256-verified, background, with a small Python piper-tts/yiddish engine) on first use or from Settings → Image & video → Yiddish voice (switch default on, status, Download/Test/Remove, speed).
- **Local brain — small brain on the server for simple tasks (1.1.54):** a small AI model (llama.cpp + Qwen2.5, Tiny 1.5B default / Better 3B) runs on the server itself, free with no key, and answers simple/basic things — greetings, short questions, short rewrite/translate/summarize, how-to-use/integrations help (grounded with a knowledge pack + each person's own memory/conversation; not fine-tuned). Harder/tool/order/browser/Google/media/current questions escalate to the big chain automatically, and it is a fallback when cloud keys are resting. Low OS priority, thread cap (auto = half the cores, max 4), 1 answer at a time, hard timeout then escalate, auto-pause 30 min if slow/failing — so it does not slow everything down. The model (1.1/2.1 GB) is not in the package; it downloads once (sha256-verified, background) from Settings → Brain → Local brain (switch, model, routing, Download/Test/Remove). Monitor shows local answers/average time/escalations.
- **“Done ✓” never answers a question (1.1.52):** an empty/bare-Done model answer is retried with tools allowed, then a plain honest answer; “Done ✓ — that is taken care of.” only when an action tool actually completed in that turn (searching does not count).

## Install (one command)

On the Ubuntu 22.04/24.04 (or Debian 12) server, as a user with sudo:

```
curl -fsSL https://raw.githubusercontent.com/eliazer2499-max/Message-Assistant/main/install.sh | sudo MSA_ADMIN_PHONE=+1XXXXXXXXXX bash
```

- Replace `+1XXXXXXXXXX` with **your** phone (it receives the admin sign-in codes). You can set or change it later: `sudo messageassistant admin-phone +1XXXXXXXXXX`
- It installs Node 22, Caddy (HTTPS), Chromium (~400 MB, once), a virtual screen for it (Xvfb) and the app. About 5–10 minutes.
- At the end it prints the **dashboard address** (`https://msg.<your-ip>.sslip.io`) and an **admin password** (shown once).
- Your own domain instead: add `MSA_DOMAIN=msg.yourdomain.com` (point its A record at the server first).
- Ports 80 and 443 must reach the server (same as My Assistant).

My Assistant keeps working as before: Message Assistant only *adds* its own site to Caddy (`/etc/caddy/messageassistant.caddy`, imported from the Caddyfile; the import line is put back by itself if another installer rewrites the Caddyfile).

## Pair the phone (one time)

You need: the phone with RCS that will be the assistant's number, and the Google account on it.

1. Open the dashboard → **Connect** and tap **Start pairing**. The QR code shows right there, and it refreshes by itself.
2. On the phone: Google Messages → profile picture → **Device pairing** → **QR code scanner**. Scan the code.
3. When the dashboard says **Paired ✓**, you're done.

The first time, Google may want the phone's Google account signed in before it shows the QR code. If so, the dashboard says so and opens the server's browser live: tap a box in the picture and type: your phone's keyboard opens and the letters go straight into that box (since 1.0.7; tap, click, swipe and the mouse wheel all work in the picture). The **Send keys** box under the picture is still there as a backup. (What you type goes straight to the browser; it is not saved or logged.) The QR code shows right after. Since 1.0.4 the server uses the full browser, which Google accepts for this sign-in (1.0.3's lighter browser got "This browser or app may not be secure").

The Connect page says which browser runs: **Browser: full (visible)** is the one Google accepts for sign-in (the full Chromium, shown on a virtual screen on the server). **Browser: basic** means the virtual screen or the full Chromium is missing; Settings → Updates → **Update now** installs them. Settings shows the same line at the bottom.

It stays paired across restarts and updates. If the connection drops (phone off, signed out, opened somewhere else), the dashboard shows a red banner, texts wait in a queue (none are lost), and you get an alert (see *Alerts*). The assistant presses "Use here" by itself if Messages was opened in another browser.

Tip: don't keep messages.google.com open in your own browser with the same account; Google allows one web session at a time.

## Add AI keys

Dashboard → **AI keys** → **+ Add key**. Pick the provider; the address and a free model are filled in for you:

| Provider | Free key from |
|---|---|
| Gemini | aistudio.google.com/apikey |
| Groq (openai/gpt-oss-120b) | console.groq.com/keys |
| Cloudflare Workers AI | dash.cloudflare.com (Account ID + API token) |
| OpenRouter (`:free` models) | openrouter.ai/keys |
| Mistral, Cerebras, GitHub Models, Cohere, Hugging Face, NVIDIA NIM | see the hint under each |
| Other | any OpenAI-compatible server: base URL + model |

Add as many as you like (several of the same provider is fine). Use ↑ ↓ to set the order, **Switch off/on**, **Test**, **Try now** (wake a resting key), **Delete**. Each key shows **ok / cooling down (until …) / bad / off**, and only its last 4 characters.

Or put keys in `/etc/messageassistant/env` (bottom section, kept on updates), e.g. `GROQ_API_KEY=gsk_one,gsk_two`, then `sudo messageassistant restart`. They are imported once, encrypted, in the chain order. You may then delete them from the file.

## Approve people

- Someone texts the number → they get the "waiting for approval" text, and you get an alert (dashboard + a text to your phone).
- Dashboard → **People** → **Approve** (they get a welcome text), **Block** (silence), **Remove** (deletes them and all their data; if they text again they start as waiting).
- By text from your admin phone: `PENDING`, `APPROVE 12`, `BLOCK 12`.
- **Details** on an approved person: today's and total usage, daily limit, pause, their notes (delete any), reminders, recent messages.

What people can text: any question or task, plus `HELP`, `STOP` / `START` (pause), `RESET` (fresh conversation), `NOTES` (what it remembers), `FORGET 3`, `FORGET ALL`.

## Signing in

- **My phone number** (anyone approved, the admin too): type your number → a 6-digit code is texted to you (valid 10 minutes, one code a minute, 5 an hour, 5 wrong tries per code) → you see your own chat. If the number is the admin's, that page also shows **Manage system** — clicking it goes to **/admin**, where the admin signs in with the admin code (or username + password). A people's sign-in never opens the dashboard by itself.
- **Admin** (username + password): opens the dashboard only. It never shows anyone's private chat, and it has no way into the admin's own chats (use the phone door for that). The password is printed once at install. Change it in Settings. Lost it? `sudo messageassistant reset-password` prints a new one (or `sudo messageassistant reset-password 'my new password'`).
- Wrong passwords: 5 tries per 15 minutes per address and per username. Dashboard sessions last 12 hours, chat sessions 30 days.
- The dashboard shows a person's first text only while they wait for approval; after that their chats are private.

## Settings

Assistant name, admin phone(s), timezone, the waiting / welcome / busy texts, messages per person per day (default 60, protects the free keys), how many messages think at once, browser on/off and browser time per message, and an optional **alert address**: put `https://ntfy.sh/<a-secret-topic-name>` and install the free ntfy app on your phone, subscribed to the same topic, to get a push when Messages disconnects (any https URL that accepts a POST works).

## Commands on the server

```
sudo messageassistant status          # service + Messages state + people + keys
sudo messageassistant logs            # last 100 log lines
sudo messageassistant restart
sudo messageassistant update          # check now; backs up the database, installs a newer release (rolls back if it fails)
sudo messageassistant version         # installed version and the last update check
sudo messageassistant backup          # a copy in /var/lib/messageassistant/backups
sudo messageassistant users           # list; approve|block|remove <#>
sudo messageassistant keys            # AI keys (masked) and their status
sudo messageassistant admin-phone +1…
sudo messageassistant reset-password
sudo messageassistant check-update    # installed vs available (does not install)
sudo messageassistant update-source show|set <url>|reset   # where updates come from (https only)
sudo messageassistant portal on|off|show          # people's own web chat at /me
sudo messageassistant sites           # every published site; sites-unpublish <#|name>
sudo messageassistant sites-approval on|off|show   # does the admin approve each publish?
sudo messageassistant sites-access all|chosen|off  # who can build sites; sites-allow <#> / sites-deny <#>
sudo messageassistant sites-limits 50 5            # MB and sites per person
sudo messageassistant uninstall       # keeps data; add --purge to delete it
```

## Your page: chats and connected accounts (1.0.8)
Everyone (people and the admin) signs in at `/me` with their phone number and a 6-digit code by text. They see all their chats with the assistant (day by day, "Show earlier messages" goes back to the start) and can chat from there.
**Connected accounts → Connect Google** lets each person connect their own Google account for full management — Calendar, Drive, Contacts, Tasks, YouTube, Sheets and Docs (not Gmail). Reads answer in chat; every change waits for the person's YES. The admin turns it on once: Settings → Google → paste a Client ID and secret from console.cloud.google.com (free; the steps are on that card; the redirect address shown there must be added exactly). Tokens are sealed in the database like the AI keys. Disconnect removes them and tells Google.
The admin's page has **Manage system** (goes to /admin for the admin-code sign-in); the dashboard has **My chats**.
**Access until a date:** People → Settings → Access: 1 month, a date, or no end date. After it, one polite "access ended" text, then no answers.

## Web chat for each person (1.0.2)

Approved people can open `https://<this address>/me`, type their phone number and the 6-digit code that is texted to them, and see their own chat (texts, pictures, site links) and chat from there. What they type there is answered there **and** texted to their phone; what they text from the phone shows up there. Only their own chat, ever; the sign-in never opens the admin dashboard. 30-day sign-in, one code a minute, 5 an hour. Turn it off in Settings or with `sudo messageassistant portal off` (everyone is signed out).

## User accounts, WhatsApp, temporary password (1.1.24)

**Create new account** (phone number + name) is on the sign-in page. An account is the person's existing record — history, notes, reminders, vault and own AI keys carry over unchanged. Settings → People & accounts → **New accounts need approval**: on (default) a new account or first text waits for the admin; off, new people are in right away. Account users chat in the app at `/me`, same conversation as their texts.

**Connect WhatsApp**: each person creates an agent in their own WhatsApp (Settings → Agents → Create), pastes the token WhatsApp gives them on their page (Connected accounts → WhatsApp), and then talks to the assistant in that WhatsApp chat — same brain, same history, voice notes and pictures included. The token is stored sealed, never shown again; Disconnect removes it. The admin switch is Settings → WhatsApp — connect. WhatsApp Agents is new and still rolling out country by country, so some people won't see Agents in WhatsApp settings yet; only the agent's creator can talk to it, and that chat is not end-to-end encrypted. If a number has both text and WhatsApp connected, sign-in asks: receive the one-time PIN on WhatsApp or text?

**Temporary login password**: Settings → People & accounts. For when Google Messages is down and no PIN can be texted, the admin sets a password for 5/10/15 minutes; while it lives, any number can sign in with phone number + that password. It expires by itself and every use is in Activity.

## Redesign, Brain policy, login methods (1.1.25)

A person's page has four sections: **Chat**, **Brain** (their own AI keys + which brain answers them, in plain words), **Connected accounts** (WhatsApp, Google, secure vault), **Login** (own password, PIN and Google sign-in state). Admin Settings is reorganized into **People & accounts**, **Brain — whose AI keys answer**, **WhatsApp — connect**, **Google — connect + sign in**, **Assistant**, and system cards; every switch explains itself and everything saves with the Save button.

**Brain policy**: Settings → Brain picks the default for new accounts — system keys only, their own keys only (no key added = a plain message telling them to add one under Brain, never a silent system-key answer), or both (own first, system backup; the default, so nothing changes until the admin chooses). **People → a person → Settings** overrides it for that one person. The "people may add their own AI keys" master switch still caps everything.

**Login methods**: Settings → People & accounts → How people sign in — one-time PIN, their own password (created under Login on their page; sealed hash, rate-limited, turning it off keeps the password saved), and Sign in with Google. Only allowed ways are shown, the last way in cannot be turned off, the temporary password always works, and there is no email login (the account is the phone number). Google sign-in needs the one-time Google key in Settings → Google first — until it is saved nobody sees a Google button and the admin page says so. First Google sign-in proves the phone number once (PIN or temporary password) and links Google to that number; after that it goes straight in. Approval rules still apply.

## Admin word, allowed options, secure entry link, bulk message, analytics, ordering, terms (1.1.26)

The home page is the people's sign-in, with a small **Admin** word at the bottom of the card opening the admin login. (1.1.28 changed the sign-in rules — see below: the temporary PIN sits at /admin under Sign in as user, and an admin number no longer opens the dashboard by itself.) Settings has grouped cards; nothing was removed.

**Only allowed options are shown**: login methods, Brain own keys, WhatsApp connect, Google connect, secure vault, and Create new account each leave the person's page entirely when the admin turns them off (new switches for the vault and Create new account, both on by default). When a person asks the assistant to sign in somewhere and the login is not in their vault, the assistant sends a **one-time secure link** to enter the username and password/PIN there — saved sealed in the vault, never seen by the assistant, never by text; or they add the login under Connected accounts → Secure vault → Add a login. If Sign in with Google is set up and the person has Google connected/linked, the assistant may use a site's "Sign in with Google" button; it never types a Google password.

**Message all users** (Home): one message to every approved user — preview who gets it, choose their connected channel (WhatsApp if connected, else text) / text only / WhatsApp only, confirm, and it sends behind live replies; delivery per person is listed under the card. **Analytics** tab: pie charts and bars (AI calls by key, messages by channel, top users, per day, media, problems; today / 7 / 30 days) drawn on the page itself — no outside service, works offline, only recorded data.

**Ordering**: the assistant may order for a person — goods, food, a car/taxi ride, appointment, ticket or any service — but always asks first: exactly what, from where/which company, price, delivery-or-when/details, total (a ride total may be an estimate, pay the driver in cash when offered); **reply YES** places/books it, NO cancels, a changed price is asked again. A ride/service order is never flat-refused and never answered with "use the app / call them yourself" — details are gathered in chat, options found by search/browser, booking done with the person's vault login or a no-account form (secure vault link if no login is saved). Card numbers are never asked for by text/chat; payment only from the vault/saved payment or cash to the driver/provider. The assistant cannot place phone calls; that is said only after web booking routes were genuinely tried, with what was tried and the company name + phone + price estimate in full. Live booking on a real store/taxi service is untested until tried live.

**Terms & privacy**: everyone must agree before using the assistant — popup on login after a new account is created (1.1.28; not during account creation), or reply **AGREE** by text/WhatsApp (reply TERMS for the full text). Existing un-agreed users get it on login/next use. The admin edits the text in Settings → Terms & privacy and publishes versions, choosing re-agree for everyone or only new accounts. Agreement (who/when/version) shows per person in People. Draft wording — review it; not legal advice. The same text is public at **/privacy** and **/terms** (no login — Google's OAuth consent screen requires a public privacy policy URL), and Settings → Google shows every exact value to paste into Google Cloud (home page, privacy/terms URLs, JavaScript origin, the one redirect URI) with Copy buttons.

## Multiple chats, My stuff, detailed analytics, Settings top nav (1.1.27)

An empty app chat no longer fills with a repeated "Say hi!" greeting — it shows once. People can keep **multiple chats** in the app (new / rename / delete, each its own history); one is the **default** chat that text and WhatsApp use, changeable with **Make default**, and the assistant can manage chats when asked ("start a new chat about my trip", "switch back to my main chat") — changing the default only when actually asked. Existing history became the first/default chat unchanged. Texting **NEW CHAT** starts a new default and keeps the old chat in the app.

**My stuff** on the person's page lists their own pictures, voice notes and files (newest first, thumbnails, open/download; files expire after 7 days and then say so plainly) and their sites & projects. **Analytics** is more detailed: active users today / 7 / 30 days, new vs returning, messages and AI calls per day, busiest hours, top users by messages and by AI calls, own-keys vs system-keys split, people and terms-agreement counts — recorded data only, drawn on the page, works offline. The **admin Settings** top is now a clear card-grid navigation (name + one-line description per section, active section highlighted) instead of the chip row; nothing was removed.

## WhatsApp inbound fix (1.1.34)
First/re-read polls send offset=0 (replays the 30-day retained buffer; omitted offset means new-only and can miss messages — corrected in 1.1.35 after live 204-forever evidence), then only WhatsApp-issued next_offset cursors; WhatsApp pollers start before the Google Messages browser; Pair — send hi now (25s held long-poll with countdown), Check now / Re-read retained messages on the card; agent identity from entry.id shown masked; updates parsed from the real webhook-style entry[].changes[].value envelope (1.1.36, after live keys [object,entry,next_offset] evidence); offset never advances past unparsed/failed content; one in-flight /updates poll per token guaranteed by a token-hash mutex across loop/pair/test/check/reread and same-token records (one primary poller, others share), and a 409 self-heals with backoff (30s doubling to 5min) + automatic retry, card says WhatsApp is busy/retrying instead of Stopped (1.1.37, after live 409 screenshot); WhatsApp live-confirmed working 2026-12-14 (FLS paired on 1.1.36); typing indicator while the brain works (refreshed, stops on reply); Connected hi once per connect; long-term memory per person across chats/channels (auto-saved durable facts, dated, Brain page list with Forget); follow-ups resolved in conversation context and schedule/price questions answered in full in chat, never referred to a website/app; every test/check/pair poll writes a whatsapp.poll_result Activity line (status, counts incl. entries/changes/contacts, envelope keys, offsets, recipient known, params sent) so a failure names itself.

## WhatsApp recipient fix (1.1.33)

Live evidence from FLS's Test connection on 1.1.32: WhatsApp answered 400 (code 131009) **"Invalid participant format; expected "<type>:<int id>", where type = agent|user"** — so a WhatsApp send can only be addressed to the opaque `user:<id>` WhatsApp itself gives on an incoming message, never to a phone number. That means no confirmation message can be sent before the person has said hi in the agent chat. Now: pasting a token (or pressing **Test connection**) **polls WhatsApp to prove the token** and processes any retained messages; if none has arrived yet the card shows an honest **waiting** state — "Token works ✓ — now say hi in your WhatsApp agent chat and the assistant will answer there" — and no doomed send is attempted. The first incoming message teaches the recipient, gets answered, and the card flips to **Connected ✓**; after that, Test connection sends the confirmation message. If WhatsApp ever refuses the learned address (number changed / re-registered), it is forgotten and the card returns to waiting until the next message. While waiting, login PINs and bulk alerts use text, never a WhatsApp send that cannot land. The full recipient id is never shown in Activity or the UI (last 4 only).

## Designed drop-downs, /admin choice, WhatsApp test (1.1.30)

Every drop-down in admin and on people's pages is a designed control (rounded button + chevron, option popup with checkmark, keyboard arrows/Enter/Esc, big phone tap targets) — same choices, same saving. The incorrect-PIN/password error is a calm designed popup with a plain heading and **Try again**. **/admin** first asks **Sign in as Admin** or **Sign in as User** and only then shows that one form. The texted admin PIN is a Settings toggle (**Admin sign-in by texted 6-digit PIN**, on by default): on = a **Get text message** line under Sign in as Admin opening a popup to receive and type the PIN; off = the line is gone and username + password is the only admin way in.

**WhatsApp** now speaks the real Agent API shapes (incoming `text: { body }`, media under `image`/`audio`, replies `text: { body }` to `user:<id>`, files uploaded then referenced by id) — before this, real messages were read in the wrong shape and silently dropped. Pasting a token tests it at once and sends a confirmation into the agent chat; the account card shows the result, last message/check/reply times, a **Test connection** button, and **Check again** (re-reads messages WhatsApp kept). Failures land in Activity as `whatsapp.*` lines with the reason. Tested against a fake API with the documented shapes; live WhatsApp with a real token is the settling check.

## Admin design polish (1.1.29)

Admin **Settings** is a menu of sections (1.1.41): tapping one opens only that section as its own subpage (back button, section drop-down + Save in the sticky bar) — SimpleSender, Google, WhatsApp and the rest each have their own environment, with no mixed scrolling. Toggle switch rows and related fields side by side on wide screens throughout. **Alert all users** opens a **popup** to set the message and send-by channel, preview exactly who gets it, and send — delivery and recent broadcasts show in the popup. Setting the **temporary PIN** and editing **Terms & privacy** are popups too. Dashboard tiles come first on Home, with icon squares and count pills. Design only; no behavior changes.

## /admin login, dashboard Home, sticky Settings drop-down (1.1.28)

The **temporary PIN login sits with the admin login, not on the people's main sign-in** (no temporary option there at all). **/admin** (the small Admin word on the home page links there; the old `/#admin` lands there too) shows **sign in as user or admin**: **Sign in as user** = phone number + temporary PIN → that person's page only, for any number including the admin's own; **Sign in as admin** = **username + password**, or the **6-digit admin code** texted to the admin phone number(s) in Settings → People & accounts. A people's sign-in (temporary PIN, PIN, own password, Google) opens only that person's page, even for the admin's own number — reversing 1.1.26. The Admin option is shown on the admin's page, but clicking it goes to /admin, where admin opens only with the admin code. Admin **Home** is now a dashboard of clickable tiles — **Alert all users** opens the send-alert screen; People, Analytics, Connect phone, AI keys / Brain, WhatsApp, Google, Sites, Temporary code, Terms & privacy, Updates, Activity and Settings each open their screen, with live counts from recorded data. The **Settings** sections are a drop-down that stays pinned at the top while scrolling (Save beside it); picking a section jumps to it.

## Websites (1.0.2)

Approved people can ask for a simple website ("make me a page for my bakery"). The assistant writes the HTML, CSS and JavaScript in that person's **own** folder (`/var/lib/messageassistant/workspaces/<#>/`; nobody can read or touch anyone else's), and sends a phone-size **picture** of the page with 1–2 lines, never code (code only when asked, as a file).

To put it online the person gets **one** question with the link (`Reply YES to publish`; a code like `S12` only when two are waiting; a new request for the same site replaces the old one; it runs out after 30 min).

- **Site publishing (Dashboard → Sites, or `sites-approval on|off`)**: **off** (default) = the person's YES publishes. **On** = after their YES you get the name, the site, a picture and a private preview link by text and on the Sites page; reply **YES** or **NO** (or tap Approve / Reject). They are told "Waiting for admin approval" once, then the outcome. Your own sites skip the queue.
- **Who can build**: everyone (default), only chosen people, or nobody.
- **Limits**: 50 MB per person (their files + their published sites) and 5 sites per person by default.
- Sites are at `https://<this address>/sites/<name><#>-<site>/` (e.g. `/sites/moshe7-bakery/`), with a "Page not found" page (or the site's own `404.html`). They are served by this app behind Caddy, so nothing in Caddy changes. Every site page runs sealed off from the dashboard (a sandbox policy), so a site's JavaScript can never read your sign-in. (Because of that seal, a site can't use browser storage like localStorage.)
- **Sites page**: every published site (person, name, link, size, date) with **Unpublish** (the person gets a short text).
- Pictures need the server's Chromium (installed with the app). If Google's page won't take a picture, the private link to it is sent instead.

## Updates (only when you ask)

Nothing updates by itself. Press **Update now** in Dashboard → Settings → Updates, or type `sudo messageassistant update`. It:

1. reads `docs/version.json` in this repo and stops if there is no **newer** version (it never goes back to an older one);
2. downloads `docs/messageassistant-<version>.tar.gz` and checks its `.sha256`;
3. backs up the database (`/var/lib/messageassistant/backups/pre-update-…db`);
4. installs it in `/opt/messageassistant/releases/<version>` and switches `current` to it;
5. restarts and checks `/healthz`; if the new version does not answer within a minute, it switches back to the previous release by itself.

It never changes `/etc/messageassistant/env`, the Caddy files or your data, and it repairs the service file if `ExecStart` was changed by hand.
Dashboard → **Settings → Updates** shows this server's version and the latest, with **Update now** and **Check now**. A check always ends within about 15 seconds: up to date, a newer version available, or "Couldn't reach the update source" with the reason.

**Update source** (same card): the default is this repo's `/docs` folder on GitHub. Choose "Another address" for your own https folder (it needs `version.json` and `messageassistant-latest.tar.gz` + `.sha256`; a GitHub repo link works too) and press Save; **Reset to default** goes back. The saved address is tried first, then the default. The root updater reads the same setting, checks every download's sha256 and only installs newer versions. Same from the command line: `sudo messageassistant update-source show|set <url>|reset`.
Logs: `sudo messageassistant logs` (or `journalctl -u messageassistant-update`). While it runs, the dashboard shows the update log live.
Once a day the app only *checks*: a new version shows as "update available" and you get one short text (Settings → "Text me when a new version is out" turns the text off). It never installs by itself.

From 1.0.0: type `sudo messageassistant update` once; after that you can update from the dashboard. See CHANGELOG.md.

## Backup and restore

A daily copy is made automatically (7 kept) in `/var/lib/messageassistant/backups`. To move to a new server, copy the whole `/var/lib/messageassistant` folder (it includes `master.key`, which unlocks the saved keys, and `gm-profile`, the Google Messages pairing) and `/etc/messageassistant/env`, then run the installer there.

## Where things are

| | |
|---|---|
| App | `/opt/messageassistant/current` (3 releases kept) |
| Data | `/var/lib/messageassistant` (database, master.key, gm-profile, browser-users, backups, workspaces, sites) |
| Settings | `/etc/messageassistant/env` |
| Service | `messageassistant.service`, port 8788 on 127.0.0.1, behind Caddy |
| Chromium | `/opt/messageassistant-browser` |

## Safety

- AI keys and the admin password hash are encrypted at rest (AES-256-GCM, `master.key`); keys are never shown in full or written to logs.
- Each person's browser has its own cookies; private/internal addresses (this server, your LAN) are blocked for the browser and web reads.
- The assistant never types passwords or card numbers, never buys anything, never creates accounts, and has no access to anyone's Google account.
- If Google changes its Messages page: the page selectors are in `src/channels/gmweb.js` and can be overridden without an update in `/var/lib/messageassistant/gm-selectors.json` (same names).

## Tests

```
npm test
```
Unit tests: websites (isolation incl. ../ tricks, limits, one YES, admin approval YES/NO, 404, unpublish), the updater (no downgrade, sha256, failed install), approval flow, admin code + password login and rate limits, per-user isolation, the key chain (12 fake keys, limits, cooldown, return, all-busy queue), message routing with a mocked Messages channel, the browser queue and safety. With Playwright and a Chromium available (`MSA_PLAYWRIGHT_PATH=…/playwright-core/index.mjs MSA_CHROMIUM=…/chrome npm test`) the real Messages driver and a full end-to-end round trip run against a stand-in Messages page.

**Only a real paired account can test:** that Google's real Messages page matches the driver's selectors (chat list, unread marks, message ids, the text box, starting a new chat), Google's sign-in from the server, QR / phone pairing, how long the pairing lasts, and RCS delivery itself.
