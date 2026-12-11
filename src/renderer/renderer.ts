import type { BrowserApi, TabState } from '../shared/ipc';
import { $, displayUrl } from './dom.js';
import { initClaudePanel } from './claude-panel.js';
import { initOmnibox } from './omnibox.js';
import { initFindBar } from './find-bar.js';
import { initBookmarksBar } from './bookmarks-bar.js';
import { initSplitView } from './split-view.js';

declare global {
  interface Window {
    browser: BrowserApi;
  }
}

const { browser } = window;

const chromeEl = $('chrome');
const tabsEl = $('tabs');
const backBtn = $<HTMLButtonElement>('back');
const forwardBtn = $<HTMLButtonElement>('forward');
const reloadBtn = $<HTMLButtonElement>('reload');
const viewportBtn = $<HTMLButtonElement>('viewport');
const viewportLabel = $('viewport-label');
const downloadsBtn = $<HTMLButtonElement>('downloads');
const progress = $('progress');

interface TabEntry {
  el: HTMLElement;
  state: TabState | null; // null until the first update from main
}

const tabs = new Map<number, TabEntry>();
let activeId: number | null = null;

document.body.classList.add(browser.platform);

// The web view sits right under the browser UI, whose height changes with the find bar
// and bookmarks bar, so keep main told.
new ResizeObserver(() => {
  const height = chromeEl.offsetHeight;
  document.documentElement.style.setProperty('--chrome-height', `${height}px`);
  browser.setChromeHeight(height);
}).observe(chromeEl);

const bookmarksBar = initBookmarksBar(browser);
const omnibox = initOmnibox(browser);
initFindBar(browser);
initClaudePanel(browser);
initSplitView(browser);

// ---------- Tab elements ----------

const SPEAKER = `<svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4z"/>
  <path class="waves" d="M16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11"/>
  <path class="cross" d="M16 9l5 6M21 9l-5 6"/></svg>`;

let dragId: number | null = null;

function createTabElement(id: number, index: number) {
  const el = document.createElement('div');
  el.className = 'tab';
  el.dataset.id = String(id);
  el.draggable = true;
  el.innerHTML = `
    <span class="favicon placeholder"></span>
    <span class="title">New Tab</span>
    <button class="audio" title="Mute tab" hidden>${SPEAKER}</button>
    <button class="close" title="Close tab (⌘W)"><svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg></button>`;

  el.addEventListener('mousedown', (e) => {
    if (e.button === 1) {
      e.preventDefault();
      browser.closeTab(id); // middle-click closes
    } else if (e.button === 0 && !(e.target as HTMLElement).closest('button')) {
      // ⌘-click shows the tab side by side with the current one.
      if (e.metaKey || e.ctrlKey) browser.split.with(id);
      else browser.activateTab(id);
    }
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    browser.tabContextMenu(id);
  });
  el.querySelector('.close')!.addEventListener('click', () => browser.closeTab(id));
  el.querySelector('.audio')!.addEventListener('click', () => browser.toggleMute(id));

  // Drag to reorder: the element moves live, main is told the final position on drop.
  el.addEventListener('dragstart', (e) => {
    dragId = id;
    el.classList.add('dragging');
    e.dataTransfer!.effectAllowed = 'move';
    e.dataTransfer!.setData('text/plain', '');
  });
  el.addEventListener('dragend', () => {
    el.classList.remove('dragging');
    dragId = null;
    browser.moveTab(id, [...tabsEl.children].indexOf(el));
  });

  tabsEl.insertBefore(el, tabsEl.children[index] ?? null);
  tabs.set(id, { el, state: null });
}

tabsEl.addEventListener('dragover', (e) => {
  if (dragId === null) return;
  e.preventDefault();
  const dragged = tabs.get(dragId)?.el;
  const target = (e.target as HTMLElement).closest<HTMLElement>('.tab');
  if (!dragged || !target || target === dragged) return;
  const rect = target.getBoundingClientRect();
  const after = e.clientX > rect.left + rect.width / 2;
  tabsEl.insertBefore(dragged, after ? target.nextSibling : target);
});

function renderTab(id: number) {
  const tab = tabs.get(id);
  if (!tab?.state) return;
  const { el, state } = tab;

  el.classList.toggle('loading', state.loading);
  el.querySelector('.title')!.textContent = state.title;
  el.title = state.url ? `${state.title}\n${displayUrl(state.url)}` : state.title;

  // Only swap the icon when it changes, so it doesn't flicker on every update.
  const iconKey = state.loading ? 'loading' : state.favicon ?? '';
  if (el.dataset.icon !== iconKey) {
    el.dataset.icon = iconKey;
    let icon: HTMLElement;
    if (state.favicon && !state.loading) {
      const img = document.createElement('img');
      img.src = state.favicon;
      img.onerror = () => img.replaceWith(placeholderIcon());
      icon = img;
    } else {
      icon = placeholderIcon();
    }
    icon.classList.add('favicon');
    el.querySelector('.favicon')!.replaceWith(icon);
  }

  const audio = el.querySelector<HTMLButtonElement>('.audio')!;
  audio.hidden = !state.audible && !state.muted;
  audio.classList.toggle('muted', state.muted);
  audio.title = state.muted ? 'Unmute tab' : 'Mute tab';

  if (id === activeId) renderToolbar();
}

function placeholderIcon(): HTMLElement {
  const span = document.createElement('span');
  span.className = 'favicon placeholder';
  return span;
}

function activeState(): TabState | null {
  return activeId !== null ? tabs.get(activeId)?.state ?? null : null;
}

// ---------- Toolbar ----------

let progressTabId: number | null = null;

function renderProgress(state: TabState) {
  const sameTab = progressTabId === state.id;
  progressTabId = state.id;
  const wasLoading = progress.classList.contains('loading');
  if (state.loading) {
    if (!wasLoading || !sameTab) {
      progress.className = '';
      void progress.offsetWidth; // restart the animation
      progress.className = 'loading';
    }
  } else if (wasLoading && sameTab) {
    progress.className = 'done';
  } else if (!sameTab) {
    progress.className = '';
  }
}

function renderToolbar() {
  const state = activeState();
  if (!state) return;
  backBtn.disabled = !state.canGoBack;
  forwardBtn.disabled = !state.canGoForward;
  reloadBtn.classList.toggle('loading', state.loading);
  reloadBtn.title = state.loading ? 'Stop' : 'Reload (⌘R)';
  renderProgress(state);
  omnibox.setPage(state, bookmarksBar.isBookmarked(state.url));
  document.title = state.title || 'DevBrowser';
}

// ---------- Events from main ----------

browser.on('tab-created', ({ id, index }) => createTabElement(id, index));

browser.on('tab-updated', (state) => {
  const tab = tabs.get(state.id);
  if (!tab) return;
  tab.state = state;
  renderTab(state.id);
});

browser.on('tab-activated', ({ id }) => {
  activeId = id;
  for (const [tabId, { el }] of tabs) el.classList.toggle('active', tabId === id);
  tabs.get(id)?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  omnibox.blur();
  renderToolbar();
});

browser.on('tab-closed', ({ id }) => {
  tabs.get(id)?.el.remove();
  tabs.delete(id);
});

browser.on('focus-address-bar', () => omnibox.focus());

browser.on('bookmarks-changed', () => renderToolbar());

browser.on('viewport-changed', (label) => {
  viewportLabel.textContent = label;
  viewportBtn.classList.toggle('on', label !== 'Full');
});

let lastActiveDownloads = 0;
let doneTimer: number | undefined;
browser.on('downloads-changed', ({ total, active, progress: p }) => {
  downloadsBtn.hidden = total === 0;
  downloadsBtn.classList.toggle('active', active > 0);
  downloadsBtn.style.setProperty('--p', String(p ?? 0));
  downloadsBtn.title = active ? `Downloading ${active} file${active > 1 ? 's' : ''}` : 'Downloads';
  if (active < lastActiveDownloads) {
    downloadsBtn.classList.add('done');
    clearTimeout(doneTimer);
    doneTimer = window.setTimeout(() => downloadsBtn.classList.remove('done'), 1500);
  }
  lastActiveDownloads = active;
});

// ---------- Toolbar controls ----------

$('new-tab').addEventListener('click', () => browser.newTab());
$('home').addEventListener('click', () => browser.home());
$('devtools').addEventListener('click', () => browser.toggleDevTools());
viewportBtn.addEventListener('click', () => browser.cycleViewport());
downloadsBtn.addEventListener('click', () => browser.downloadsMenu());
backBtn.addEventListener('click', () => browser.back());
forwardBtn.addEventListener('click', () => browser.forward());
reloadBtn.addEventListener('click', () => {
  if (activeState()?.loading) browser.stop();
  else browser.reload();
});
