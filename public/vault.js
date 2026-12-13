// 1.1.26: the one-time secure entry page. The assistant sends this link when it needs a
// login that is not in the person's vault; what is typed here goes straight into the
// sealed vault. It never signs anyone in to Message Assistant.
'use strict';
const $ = (s) => document.querySelector(s);
const token = location.pathname.split('/').pop();
const msg = (t, ok = false) => { const n = $('#vaultEntryMsg'); n.textContent = t || ''; n.className = 'msg ' + (t ? (ok ? 'ok' : 'err') : ''); };
(async () => {
  try {
    const r = await fetch('/api/vault-entry/' + encodeURIComponent(token), { credentials: 'same-origin' });
    const d = await r.json().catch(() => null);
    if (!r.ok) throw new Error((d && d.error) || 'This secure link is old or was already used. Ask the assistant for a new one.');
    $('#vaultEntryWhat').innerHTML = 'The assistant needs your login for <b></b>' + (d.site ? ' (' + d.site.replace(/[<>&"]/g, '') + ')' : '') + '.';
    $('#vaultEntryWhat').querySelector('b').textContent = d.label;
    if (d.kind !== 'login') $('#veUserWrap').classList.add('hidden');
  } catch (e) {
    $('#vaultEntryMain').classList.add('hidden');
    msg(e.message);
  }
})();
$('#fVaultEntry').onsubmit = async (e) => {
  e.preventDefault();
  $('#veSave').disabled = true;
  try {
    const r = await fetch('/api/vault-entry/' + encodeURIComponent(token), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ username: $('#veUser').value, secret: $('#veSecret').value }),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok) throw new Error((d && d.error) || 'Could not save. Ask the assistant for a new link.');
    $('#veSecret').value = '';
    $('#vaultEntryMain').classList.add('hidden');
    msg('Saved in your secure vault ✓ Go back to your chat and tell the assistant you are done.', true);
  } catch (er) { msg(er.message); $('#veSave').disabled = false; }
};
