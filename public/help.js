// 1.1.52: Help / Integrations guide (FLS: "I need assistance to know details
// about integrations like Juliet and so. As well the login URL to the system").
// One shared guide: the admin Help page shows every integration with the admin
// switch location and the Activity line to check; each user card gets the same
// "How it works / setup steps" expandable in plain words.
(function () {
  const HELP = [
    { id: 'juliet', icon: '🪶', title: 'Juliet',
      what: 'Chat with the assistant inside the Juliet app, in one private Juliet chat. Same assistant, same default chat and history as text/WhatsApp/this page. Pictures, voice notes, videos and files go as the files themselves. No SimpleSender credits.',
      admin: 'Settings → Juliet — "Juliet" switch (off hides the card and stops polling/sending, keys stay sealed), "Sign-in PIN may go to Juliet" switch, See users with Test and Disable/Enable per person.',
      steps: [
        'In the Juliet app: Settings → Agents → Connect your own agent.',
        'Juliet gives you an agent key starting with jul_ — copy it.',
        'On your Message Assistant page: Connected accounts → Juliet → paste the key (and the whsec_ webhook secret too, if Juliet showed you one).',
        'Press Connect Juliet — the key is tested right away; a dead key is refused and not saved.',
        'Say hi in that Juliet chat. If Juliet asks for a webhook URL, paste the private webhook address shown on your Juliet card.',
        'Sign-in PIN: if Juliet is connected, the sign-in page can send your one-time PIN to Juliet (pick Juliet in the list — only connected ways are shown).',
      ],
      pass: 'Card says Connected ✓ with your agent name, a "Connected" hi lands in the Juliet chat, and your hi there is answered. Typing shows while the assistant works.',
      fail: 'Card stuck on waiting/error, or hi not answered: press Test connection on the card; if it still fails, copy the key fresh from inside that same Juliet agent chat and paste again.',
      failAdmin: 'Check the one juliet.* line in Activity (Settings → Activity) — it names what Juliet sent back, never the key.' },
    { id: 'whatsapp', icon: '💬', title: 'WhatsApp',
      what: 'Chat with the assistant on WhatsApp through your own WhatsApp agent. Same assistant and history as your texts and this page. Only you can talk to your agent. Typing shows while it works; pictures and voice notes go as files.',
      admin: 'Settings → WhatsApp — connect switch, contact-icon picture switch, See users with each person\'s state.',
      steps: [
        'In WhatsApp on your phone: Settings → Agents → Create (give it a name). WhatsApp opens a chat with your agent and gives you an API key.',
        'Tap View API key, copy the token.',
        'On your Message Assistant page: Connected accounts → WhatsApp → paste the token → Connect WhatsApp.',
        'Press Pair — send hi now, then say hi in that WhatsApp agent chat while it counts down.',
        'Sign-in PIN: if WhatsApp is connected, the sign-in page can send your one-time PIN on WhatsApp.',
      ],
      pass: 'Card says Connected ✓, a "Connected" hi lands in the WhatsApp agent chat, and your messages there are answered.',
      fail: '"Token works — now say hi" means pairing has not seen your first message yet: say hi in the agent chat, or press Pair and say hi during the countdown. "WhatsApp is busy" fixes itself — it retries automatically. If Agents does not appear in WhatsApp settings, it has not reached your account/country yet.',
      failAdmin: 'Check the one whatsapp.* line in Activity (Settings → Activity).' },
    { id: 'simplesender', icon: '✉️', title: 'SimpleSender',
      what: 'Text the assistant on a SimpleSender number instead of the regular texting number. Two ways: the system/general number (admin\'s account; your phone is linked to your account and replies use your system credits) and/or your own private SimpleSender account + dedicated number (your key, your number, your SimpleSender credits — no system credits deducted; you choose who may text it).',
      admin: 'Settings → SimpleSender — mode (system only / private per user only / both, default system), system API key (tested on entry), dedicated number, credits pricing and per-person credits, webhook address + secret, where login PINs are sent, and whether users can see the main number.',
      steps: [
        'General number: text that number from your own phone — same assistant, same history. Text BALANCE any time (free) to see your credits.',
        'Private number: Connected accounts → SimpleSender → paste your own SimpleSender API key (from your SimpleSender developer page) → Test + save. A dead key is refused and not saved.',
        'Pick your dedicated number, set who can text it (anyone, or only your allowed list), what happens to numbers not on the list, and a low-credit reminder level.',
        'In your SimpleSender dashboard → Webhook settings, paste the private webhook address shown on your card (polling also checks every 30 seconds as backup).',
        'Text your private number from your phone to test; Refresh credits left shows what is left on your SimpleSender account.',
      ],
      pass: 'General: a text to the general number is answered and credits go down by the segment price. Private: card shows your number + credits left, and a text to your number is answered from your number.',
      fail: 'No answer: check the key with Test connection, check credits are not empty, and check the webhook address in SimpleSender matches the card. Not-on-list numbers get the reply/silence you chose — that is by design.',
      failAdmin: 'Check the one simplesender.* line in Activity (Settings → Activity) — webhook shape is read defensively and polling is the backup.' },
    { id: 'google', icon: '🔗', title: 'Google',
      what: 'Connect your own Google account so the assistant can manage your Calendar, Drive, Contacts, Tasks, YouTube (including upload), Sheets and Docs for you — full management, not read-only. Every change (create/edit/delete/upload) waits for your clear YES first. Gmail is not included. Sign in with Google is also possible once linked to your phone number.',
      admin: 'Settings → Google — the one-time Client ID + secret (from Google Cloud), connect on/off, sign-in on/off, exact setup values with Copy buttons, domain verification, and the verification checklist/justifications/demo script. People & accounts holds the sign-in switches.',
      steps: [
        'Connected accounts → Google → Connect Google.',
        'Sign in to Google and approve the permissions (Calendar, Drive, Contacts, Tasks, YouTube, Sheets, Docs).',
        'Ask things like "what\'s on my calendar tomorrow?", "add a dentist appointment Tuesday 10am", "find my lease in Drive and send it to me".',
        'For any change the assistant asks first — reply YES to do it, NO to cancel.',
        'Sign in with Google: first time it asks for your phone number and a one-time PIN to link Google to your number; after that Google takes you straight in.',
      ],
      pass: 'Card shows your Google account connected, a calendar question is answered in full, and a change only happens after your YES.',
      fail: '"Reconnect Google (new permissions)" means the permissions grew since you connected — press it and approve again. If the Google button is missing, the admin has not finished the one-time Google key setup yet.',
      failAdmin: 'Check google.* lines in Activity; setup values and verification state are in Settings → Google.' },
    { id: 'vault', icon: '🔒', title: 'Secure Vault',
      what: 'Your own vault for logins, API keys/tokens and a payment card, stored sealed on the server. The assistant can use them for you (sign in to a site, order with your card after your YES) but never shows a secret — not even to you, and never in a chat. Never send a password or card number by text.',
      admin: 'Settings → People & accounts — vault switch (off hides the Secure Vault tab) and payment-card switch. The admin never sees a person\'s secrets.',
      steps: [
        'Secure Vault tab → add a login (site + username + password), an API token/key, a secret, or your payment card.',
        'Each entry shows connected/sealed status with Test, Edit and Disconnect. Edit changes label/site/username; type a new secret only to replace it (blank keeps the sealed one). A card is changed by disconnecting and adding again.',
        'When the assistant needs a login it does not have, it sends you a one-time secure link — enter it there, never in chat.',
        'Ordering: the card is filled at checkout only after you reply YES to the order; only brand + last 4 digits are ever shown.',
      ],
      pass: 'Entry shows sealed/connected, Test says the sealed secret is stored and usable, and the assistant can sign in or order for you without ever showing the secret.',
      fail: 'Test proves the sealed secret is stored and usable — it does not sign in to the outside site, so a wrong password still fails at that site; Edit it and type the correct secret.',
      failAdmin: 'Vault actions are in Activity by label only — secrets are never logged.' },
    { id: 'guestbrowser', icon: '🌐', title: 'Guest browser',
      what: 'Your own browser inside your page: open sites yourself, tap/scroll/type, tabs, downloads to My stuff. It is isolated per person — your own cookies and sign-ins, never the admin\'s. When you ask, the assistant can see that same page and help in it while you watch (Stop assistant button). A few users can browse at the same time (default 3).',
      admin: 'Settings → Assistant → User guest browser — switch (default on), assistant may see + help, max open at once (default 3, 1–10), idle close minutes; per-person override in People → person. Usage monitor shows who has one open.',
      steps: [
        'Browser tab → type your address above (or tap a shortcut / recent site) → Go. Search words work too.',
        'Tap, scroll, pinch/zoom and type on the page; sign in to sites yourself — you stay signed in until Clear cookies.',
        'Need help? "Ask assistant about this page" — it sees the page (text + screenshot) and can click/type/open for you while you watch.',
        'Paying, ordering, sending or deleting always waits for your clear YES. Downloads land in My stuff.',
      ],
      pass: 'The site opens big on your phone in mobile layout, taps land where you tap, and asking "what do you see on this page?" gets an answer about that page.',
      fail: 'Live view is a screenshot stream (about 1–2 frames/sec), so animation looks steppy. Some sites block server browsers or demand CAPTCHA — solve it by tapping/typing yourself. "All guest browsers are in use" means the admin limit is reached — try again in a few minutes. Private/local addresses are blocked on purpose.',
      failAdmin: 'Guest browser actions are guest_browser.* in Activity (domain + button label only, never typed text/passwords); monitor shows open browsers.' },
    { id: 'yiddishvoice', icon: '🗣️', title: 'Yiddish voice (Avremi)',
      what: 'The assistant reads Yiddish aloud as a voice-note recording, with Avremi — the open-source Yiddish voice — running free/local on this server. No API key, no credits, $0. A video with Yiddish narration uses this voice too. The voice model (about 63 MB) downloads once; after that it just works, even offline.',
      admin: 'Settings → Image & video → Yiddish voice — Avremi: switch (default on), status (not downloaded / downloading % / ready / failed + reason), Download, Test (plays a sample), Remove model, and speed. First download also starts by itself on first use and never blocks boot/update.',
      steps: [
        'Ask in chat: "read this in Yiddish: …" or "make me a Yiddish recording of …", or write in Yiddish and ask for a voice note.',
        'The assistant adds nekudos and spells loshn-koydesh phonetically behind the scenes (so כ"ק מרן אדמו"ר שליט"א sounds right) — same words, spelled for pronunciation.',
        'The recording comes back as a voice note file in the chat and is saved in My Stuff.',
        'If a word sounds off, or you want it slower/faster, say which word — it re-records.',
      ],
      pass: 'A Yiddish voice note lands in the chat, named "Yiddish voice (Avremi, free/local)", and plays in full.',
      fail: '"Downloading for the first time" means the one-time 63 MB download just started — ask again in a few minutes. A word pronounced wrong is a spelling-for-pronunciation fix: name the word and ask for a re-recording.',
      failAdmin: 'Status + Download/Test/Remove are in Settings → Image & video → Yiddish voice; Activity lines are yiddish.* (ready/download_failed/test) and gen voice.done avremi-yiddish.' },
    { id: 'email', icon: '📧', title: 'Email sign-in',
      what: 'Sign in with email, linked to your phone-number account (there are never phone-less accounts). Email + password, or an emailed one-time code, and password reset by email. Sign in with Google also needs email sign-in on.',
      admin: 'Settings → Email — outgoing mail setup (SMTP or form handler, tested on entry) and test-send; Settings → People & accounts — email sign-in switch and whether the phone number must be verified. Email options only appear when email sign-in is on AND outgoing mail is set up.',
      steps: [
        'Login tab → Email → type your email → Link this email.',
        'Type the 6-digit code we email you to verify it (and a phone PIN too, if the admin requires phone verification).',
        'After that: sign in with email + your password, or "Email me a one-time code instead". Forgot password resets by emailed code.',
        'One email belongs to one account — a duplicate email is refused plainly.',
      ],
      pass: 'Email shows verified ✓ on the Login tab, and email + password (or emailed code) signs you in.',
      fail: 'No email options on the sign-in page means the admin has email sign-in off or outgoing mail not set up yet. Code not arriving: check spam, then ask for a new code (one a minute).',
      failAdmin: 'Check email.* lines in Activity (recipient masked, codes never logged); test-send is in Settings → Email.' },
    { id: 'aikeys', icon: '🧠', title: 'AI keys (Brain)',
      what: 'The brain that answers runs on AI keys in a fallback chain (Gemini → Groq → Cloudflare → OpenRouter → …): a key that hits its limit rests and the next answers. System keys are the admin\'s; a person may also add their own keys (their keys first) when the admin allows it.',
      admin: 'AI keys tab — system keys in order, add/test/wake; Settings → Brain — whose keys answer new accounts (system / own / both) with per-person override in People → person. Usage monitor shows Brain = AI tokens today + 7 days and each key\'s status.',
      steps: [
        'Brain tab shows whose keys answer you.',
        'To add your own: Brain → Your AI keys → pick the provider, paste your key → Add my key. Keys are stored sealed, used only for you, never shown again.',
        'Nothing else to do — if your key rests on a limit, the next key in the chain answers.',
      ],
      pass: 'Brain tab shows your key saved, and answers keep coming; the monitor shows tokens and which key answered.',
      fail: '"Busy right now" means every key is resting on its free limit — the answer follows by itself when a key wakes. A dead key is named plainly when tested; replace it.',
      failAdmin: 'Check brain.* / key lines in Activity and the Usage monitor Brain section (resting-until, last error per key).' },
  ];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function helpHtml(h, admin) {
    return '<details class="help" data-help-detail="' + h.id + '"><summary>How it works / setup steps</summary>'
      + '<p class="muted small">' + esc(h.what) + '</p>'
      + (admin ? '<p class="muted small"><b>Admin switch:</b> ' + esc(h.admin) + '</p>' : '')
      + '<p class="muted small"><b>' + (admin ? 'User steps' : 'Setup steps') + ':</b></p><ol class="muted small">'
      + h.steps.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ol>'
      + '<p class="muted small"><b>Working looks like:</b> ' + esc(h.pass) + '</p>'
      + '<p class="muted small"><b>If it fails:</b> ' + esc(h.fail) + (admin && h.failAdmin ? ' ' + esc(h.failAdmin) : '') + '</p>'
      + '</details>';
  }
  window.MA_HELP = HELP;
  window.maHelpHtml = helpHtml;
  // Fill every <div class="help-slot" data-help="juliet"></div> on the page.
  window.maFillHelpSlots = function (admin) {
    document.querySelectorAll('.help-slot[data-help]').forEach((slot) => {
      const h = HELP.find((x) => x.id === slot.dataset.help);
      if (h && !slot.dataset.filled) { slot.innerHTML = helpHtml(h, !!admin); slot.dataset.filled = '1'; }
    });
  };
  // Admin Help page: every integration as its own card.
  window.maRenderHelpPage = function (el) {
    el.innerHTML = HELP.map((h) =>
      '<div class="card acc" data-help-card="' + h.id + '"><div class="acchead"><span class="gmark other" aria-hidden="true">' + h.icon + '</span>'
      + '<div><b>' + esc(h.title) + '</b></div></div>' + helpHtml(h, true) + '</div>').join('');
  };
})();
