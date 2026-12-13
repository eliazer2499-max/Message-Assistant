// 1.1.30: designed drop-downs everywhere (FLS: "do the drop-downs to be a design, not
// just the regular"). Every native <select> keeps its value/behaviour — it stays in the
// DOM as the source of truth — but what people see and tap is a styled button + a designed
// option list (rounded, shadow, checkmark on the current choice, big tap targets).
// Keyboard: Enter/Space/↓ opens, ↑/↓ move, Enter picks, Esc closes. Outside tap closes.
'use strict';
(function () {
  let openDD = null;
  function closeDD(refocus) {
    if (!openDD) return;
    openDD.list.classList.add('hidden');
    openDD.btn.setAttribute('aria-expanded', 'false');
    if (refocus) openDD.btn.focus();
    openDD = null;
  }
  document.addEventListener('pointerdown', (e) => {
    if (openDD && !openDD.wrap.contains(e.target) && !openDD.list.contains(e.target)) closeDD(false);
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDD(true); });
  window.addEventListener('resize', () => closeDD(false));
  window.addEventListener('scroll', (e) => {
    // scrolling the page closes it (it is fixed-positioned); scrolling the list itself doesn't
    if (openDD && Date.now() - (openDD.openedAt || 0) > 400 && !(e.target instanceof Node && openDD.list.contains(e.target))) closeDD(false);
  }, true);

  function enhance(sel) {
    if (sel.dataset.dd) return;
    sel.dataset.dd = '1';
    const wrap = document.createElement('span');
    wrap.className = 'dd';
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel.classList.add('dd-native');
    sel.setAttribute('aria-hidden', 'true');
    sel.tabIndex = -1;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dd-btn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    const label = sel.getAttribute('aria-label');
    if (label) btn.setAttribute('aria-label', label);
    btn.innerHTML = '<span class="dd-value"></span><span class="dd-chev" aria-hidden="true"></span>';
    wrap.appendChild(btn);
    const list = document.createElement('div');
    list.className = 'dd-list hidden';
    list.setAttribute('role', 'listbox');
    document.body.appendChild(list);
    const dd = { wrap, btn, list, sel };
    const valueEl = btn.querySelector('.dd-value');

    function sync() {
      const o = sel.options[sel.selectedIndex];
      valueEl.textContent = o ? o.textContent : '';
      btn.disabled = sel.disabled;
      for (const item of list.children) {
        const on = item.dataset.value === sel.value;
        item.classList.toggle('on', on);
        item.setAttribute('aria-selected', on ? 'true' : 'false');
      }
    }
    function build() {
      list.innerHTML = '';
      for (const o of sel.options) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'dd-item';
        item.setAttribute('role', 'option');
        item.dataset.value = o.value;
        item.disabled = o.disabled;
        item.innerHTML = '<span class="dd-item-text"></span><span class="dd-check" aria-hidden="true">✓</span>';
        item.querySelector('.dd-item-text').textContent = o.textContent;
        item.onclick = () => {
          if (sel.value !== o.value) {
            sel.value = o.value;
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
          sync(); closeDD(true);
        };
        item.onkeydown = (e) => {
          const items = [...list.querySelectorAll('.dd-item:not(:disabled)')];
          const i = items.indexOf(item);
          if (e.key === 'ArrowDown') { e.preventDefault(); (items[i + 1] || items[0]).focus(); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); (items[i - 1] || items[items.length - 1]).focus(); }
          else if (e.key === 'Home') { e.preventDefault(); items[0].focus(); }
          else if (e.key === 'End') { e.preventDefault(); items[items.length - 1].focus(); }
        };
        list.appendChild(item);
      }
      sync();
    }
    function open() {
      if (btn.disabled) return;
      build();
      const r = btn.getBoundingClientRect();
      const w = Math.min(Math.max(r.width, 220), window.innerWidth - 24);
      list.style.width = w + 'px';
      list.style.left = Math.max(12, Math.min(r.left, window.innerWidth - w - 12)) + 'px';
      list.classList.remove('hidden');
      const lh = Math.min(list.scrollHeight, 320);
      const below = window.innerHeight - r.bottom - 12;
      list.style.top = (below >= Math.min(lh, 180) || below > r.top ? r.bottom + 6 : Math.max(12, r.top - lh - 6)) + 'px';
      btn.setAttribute('aria-expanded', 'true');
      dd.openedAt = Date.now(); openDD = dd;
      const cur = list.querySelector('.dd-item.on:not(:disabled)') || list.querySelector('.dd-item:not(:disabled)');
      if (cur) cur.focus({ preventScroll: true });
    }
    btn.onclick = () => { if (openDD === dd) closeDD(false); else { closeDD(false); open(); } };
    btn.onkeydown = (e) => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); if (openDD !== dd) { closeDD(false); open(); } }
    };
    sel.addEventListener('change', sync);
    // options filled in later (provider presets) and programmatic value sets both refresh the button
    new MutationObserver(build).observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    Object.defineProperty(sel, 'value', {
      get() { return desc.get.call(sel); },
      set(v) { desc.set.call(sel, v); sync(); },
      configurable: true,
    });
    build();
  }
  function enhanceAll(root) { for (const s of (root || document).querySelectorAll('select:not([data-dd])')) enhance(s); }
  document.addEventListener('DOMContentLoaded', () => {
    enhanceAll(document);
    new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes)
        if (n instanceof Element) { if (n.tagName === 'SELECT') enhance(n); else enhanceAll(n); }
    }).observe(document.body, { childList: true, subtree: true });
  });
  window.__ddEnhance = enhanceAll;
})();
