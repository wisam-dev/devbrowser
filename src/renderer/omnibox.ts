// Address bar: site security indicator, bookmark star, zoom badge and a suggestions dropdown
// fed by history and bookmarks.
//
// Web views are native layers drawn above this UI, so a dropdown can't simply overlap
// them. While it's open, main hides the views and the UI shows pictures of them instead.

import type { BrowserApi, Suggestion, TabState } from '../shared/ipc';
import { $, displayUrl, place } from './dom.js';

type ItemKind = 'input' | Suggestion['kind'];

interface Item {
  kind: ItemKind;
  input: string; // what to navigate to
  title: string;
  detail: string;
}

const SEARCH_NAMES: Record<string, string> = {
  mdn: 'MDN', npm: 'npm', gh: 'GitHub', so: 'Stack Overflow', caniuse: 'Can I use', yt: 'YouTube', w: 'Wikipedia',
};

const ICONS: Record<ItemKind, string> = {
  input: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  history: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  bookmark: '<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/>',
};

function looksLikeAddress(text: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(text) || /^:?\d{2,5}$/.test(text) || /^[^\s]+\.[^\s]{2,}$/.test(text)
    || /^localhost(:\d+)?(\/|$)/i.test(text);
}

function inputItem(text: string): Item {
  const trimmed = text.trim();
  if (looksLikeAddress(trimmed)) return { kind: 'input', input: trimmed, title: trimmed, detail: 'Open' };
  const [keyword, ...rest] = trimmed.split(/\s+/);
  const engine = SEARCH_NAMES[keyword.toLowerCase()];
  if (engine && rest.length) return { kind: 'input', input: trimmed, title: rest.join(' '), detail: `Search ${engine}` };
  return { kind: 'input', input: trimmed, title: trimmed, detail: 'Search Google' };
}

type SiteKind = 'search' | 'lock' | 'warn' | 'local' | 'file';

function siteInfoFor(url: string): { kind: SiteKind; label: string; title: string } {
  if (!url) return { kind: 'search', label: '', title: '' };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { kind: 'search', label: '', title: '' };
  }
  const host = u.hostname;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(host) || /\.(localhost|local|test)$/.test(host);
  if (local && /^https?:$/.test(u.protocol)) return { kind: 'local', label: 'Local', title: 'Local development server' };
  if (u.protocol === 'https:') return { kind: 'lock', label: '', title: 'Connection is secure (HTTPS)' };
  if (u.protocol === 'http:') return { kind: 'warn', label: 'Not secure', title: 'This connection is not encrypted' };
  return { kind: 'file', label: u.protocol === 'file:' ? 'File' : '', title: '' };
}

export function initOmnibox(browser: BrowserApi) {
  const box = $('omnibox');
  const address = $<HTMLInputElement>('address');
  const siteInfo = $('site-info');
  const siteLabel = $('site-label');
  const star = $<HTMLButtonElement>('bookmark-star');
  const zoomBtn = $<HTMLButtonElement>('zoom-indicator');
  const shield = $<HTMLButtonElement>('shield');
  const shieldCount = $('shield-count');
  const overlay = $('overlay');
  const snapshots = $('snapshots');
  const list = $('suggestions');

  let pageUrl = '';
  let items: Item[] = [];
  let selected = 0;
  let overlayState: 'closed' | 'opening' | 'open' = 'closed';
  let requestSeq = 0;
  let hideTimer: number | undefined;

  // ---------- Page state ----------

  function setPage(state: TabState, bookmarked: boolean) {
    pageUrl = state.url;
    // Don't overwrite what the user is typing
    if (document.activeElement !== address) address.value = state.url;

    const info = siteInfoFor(state.url);
    siteInfo.dataset.kind = info.kind;
    siteInfo.title = info.title;
    siteLabel.textContent = info.label;

    star.hidden = !state.url;
    star.classList.toggle('on', bookmarked);
    star.title = bookmarked ? 'Remove bookmark (⌘D)' : 'Bookmark this page (⌘D)';

    shield.hidden = state.adblock === 'none';
    shield.dataset.state = state.adblock;
    shieldCount.textContent = state.adblock === 'on' && state.blocked ? String(state.blocked > 99 ? '99+' : state.blocked) : '';
    shield.title = state.adblock === 'on'
      ? `${state.blocked} ad${state.blocked === 1 ? '' : 's'} & trackers blocked`
      : state.adblock === 'paused' ? 'Ad blocking paused on this site' : 'Ad & tracker blocking is off';

    zoomBtn.hidden = state.zoom === 100;
    zoomBtn.textContent = `${state.zoom}%`;
  }

  // ---------- Overlay ----------

  async function openOverlay() {
    if (overlayState !== 'closed') return;
    overlayState = 'opening';
    clearTimeout(hideTimer);
    const shots = await browser.captureContent();
    if (overlayState !== 'opening') return; // closed while capturing
    snapshots.replaceChildren(...shots.map(({ image, bounds }) => {
      const img = document.createElement('img');
      img.src = image;
      place(img, { left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height });
      return img;
    }));
    const rect = box.getBoundingClientRect();
    place(list, { left: rect.left, top: rect.bottom + 6, width: rect.width });
    overlay.hidden = false;
    list.hidden = false;
    overlayState = 'open';
    // Wait for the pictures to paint before hiding the real views, so nothing flashes.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (overlayState === 'open') browser.setContentHidden(true);
    }));
  }

  function closeOverlay() {
    if (overlayState === 'closed') return;
    overlayState = 'closed';
    requestSeq++; // ignore suggestions still on their way
    list.hidden = true;
    browser.setContentHidden(false);
    // Keep the pictures up until the real views are back on screen.
    clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      if (overlayState !== 'closed') return;
      overlay.hidden = true;
      snapshots.replaceChildren();
    }, 80);
  }

  function renderList() {
    list.replaceChildren(...items.map((item, i) => {
      const li = document.createElement('li');
      li.className = `item ${item.kind}`;
      li.setAttribute('role', 'option');
      li.classList.toggle('selected', i === selected);
      li.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[item.kind]}</svg><span class="text"><span class="title"></span><span class="detail"></span></span>`;
      li.querySelector('.title')!.textContent = item.title || item.detail;
      li.querySelector('.detail')!.textContent = item.title ? item.detail : '';
      li.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the input
      li.addEventListener('mousemove', () => {
        if (selected !== i) {
          selected = i;
          renderList();
        }
      });
      li.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey) browser.newTab(item.input);
        else go(item.input);
      });
      return li;
    }));
  }

  async function updateSuggestions() {
    const text = address.value;
    if (!text.trim()) {
      closeOverlay();
      return;
    }
    const seq = ++requestSeq;
    const typed = inputItem(text);
    items = [typed, ...items.filter((it) => it.kind !== 'input')];
    selected = 0;
    renderList();
    void openOverlay();

    const results = await browser.suggest(text);
    if (seq !== requestSeq || document.activeElement !== address) return;
    items = [typed, ...results
      .filter((s) => s.url !== typed.input)
      .map((s): Item => ({ kind: s.kind, input: s.url, title: s.title || displayUrl(s.url), detail: displayUrl(s.url) }))];
    selected = Math.min(selected, items.length - 1);
    renderList();
  }

  function go(input: string) {
    browser.navigate(input);
    address.blur();
  }

  // ---------- Input events ----------

  $('address-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const item = overlayState !== 'closed' ? items[selected] : undefined;
    go(item ? item.input : address.value);
  });

  address.addEventListener('input', () => void updateSuggestions());
  address.addEventListener('focus', () => address.select());
  address.addEventListener('blur', () => {
    closeOverlay();
    items = [];
  });

  address.addEventListener('keydown', (e) => {
    const open = overlayState !== 'closed';
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && open && items.length) {
      e.preventDefault();
      selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      renderList();
    } else if (e.key === 'Escape') {
      if (open) {
        closeOverlay();
      } else {
        address.value = pageUrl; // restore the real URL
        address.blur();
      }
    }
  });

  $('overlay-backdrop').addEventListener('mousedown', (e) => {
    e.preventDefault();
    address.blur();
  });
  window.addEventListener('resize', () => address.blur());

  star.addEventListener('click', () => browser.bookmarks.toggle());
  zoomBtn.addEventListener('click', () => browser.resetZoom());
  shield.addEventListener('click', () => browser.adblockMenu());

  return {
    setPage,
    focus() {
      address.focus();
      address.select();
    },
    blur() {
      address.blur();
    },
  };
}
