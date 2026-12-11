// Bookmarks bar (⇧⌘B). Click opens, ⌘-click or middle-click opens in a new tab,
// right-click shows a menu with Delete.

import type { Bookmark, BrowserApi } from '../shared/ipc';
import { $, displayUrl } from './dom.js';

export function initBookmarksBar(browser: BrowserApi) {
  const bar = $('bookmarks-bar');
  let urls = new Set<string>();

  function icon(b: Bookmark): HTMLElement {
    const letter = () => {
      const span = document.createElement('span');
      span.className = 'favicon letter';
      span.textContent = (b.title || displayUrl(b.url)).trim().charAt(0).toUpperCase() || '•';
      return span;
    };
    if (!b.favicon) return letter();
    const img = document.createElement('img');
    img.className = 'favicon';
    img.src = b.favicon;
    img.onerror = () => img.replaceWith(letter());
    return img;
  }

  function render(bookmarks: Bookmark[]) {
    if (!bookmarks.length) {
      const empty = document.createElement('span');
      empty.className = 'empty';
      empty.textContent = 'Bookmark pages with ⌘D or the ☆ in the address bar.';
      bar.replaceChildren(empty);
      return;
    }
    bar.replaceChildren(...bookmarks.map((b) => {
      const btn = document.createElement('button');
      btn.className = 'bookmark';
      btn.title = `${b.title}\n${displayUrl(b.url)}`;
      const label = document.createElement('span');
      label.textContent = b.title || displayUrl(b.url);
      btn.append(icon(b), label);
      btn.addEventListener('click', (e) => browser.bookmarks.open(b.url, e.metaKey || e.ctrlKey));
      btn.addEventListener('auxclick', (e) => {
        if (e.button === 1) browser.bookmarks.open(b.url, true);
      });
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        browser.bookmarks.contextMenu(b.url);
      });
      return btn;
    }));
  }

  browser.on('bookmarks-changed', (bookmarks) => {
    urls = new Set(bookmarks.map((b) => b.url));
    render(bookmarks);
  });
  browser.on('bookmarks-bar', (visible) => {
    bar.hidden = !visible;
  });

  return {
    isBookmarked: (url: string) => !!url && urls.has(url),
  };
}
