import {
  app, BrowserWindow, WebContentsView, ipcMain, Menu, shell, session, net, clipboard, nativeTheme,
  type WebContents, type ContextMenuParams, type Input, type Event,
  type MenuItemConstructorOptions, type BrowserWindowConstructorOptions,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import * as contentFilter from './content-filter';
import * as adblock from './adblock';
import * as store from './store';
import * as downloads from './downloads';
import type {
  Rect, TabState, UiCommand, UiCommands, UiEvent, UiEventArgs, UiRequest, UiRequests, ViewSnapshot,
} from '../shared/ipc';

const APP_ROOT = app.getAppPath();
// Height of the browser UI above the page. The UI reports its real height (it changes with
// the find bar and bookmarks bar); this is only used until the first report.
const DEFAULT_CHROME_HEIGHT = 84;
const CLAUDE_PANEL_WIDTH = 420; // must match #claude-panel in styles.css
const CLAUDE_HEADER_HEIGHT = 36; // panel header drawn by the browser UI, must match styles.css
const CLAUDE_URL = 'https://claude.ai/new';
// Own persistent session: stays signed in, and "Clear Cache and Site Data" doesn't log you out.
const CLAUDE_PARTITION = 'persist:claude';
// Sign-in popups that must stay attached to claude.ai instead of opening as tabs.
const AUTH_POPUP_HOSTS = ['accounts.google.com', 'appleid.apple.com'];
const START_PAGE = path.join(APP_ROOT, 'pages', 'start.html');
const HOME_URL = 'about:home'; // resolved to START_PAGE by loadInTab
const SEARCH_URL = 'https://www.google.com/search?safe=active&q=';
const MAX_CLOSED_TABS = 25;
const ZOOM_STEP = 0.5;
// Split view: gap between the panes (the UI draws the drag handle there) and a strip above
// each pane (the UI marks the focused one).
const SPLIT_GAP = 6;
const SPLIT_BAR = 3;
const MIN_SPLIT_RATIO = 0.15;
// Marks the popups tab-preload.ts opens for documentPictureInPicture. Must match it.
const PIP_FRAME_PREFIX = 'devbrowser-pip-';

// Address-bar shortcuts: "mdn grid", "npm react", ...
const SEARCH_SHORTCUTS: Record<string, string> = {
  mdn: 'https://developer.mozilla.org/en-US/search?q=',
  npm: 'https://www.npmjs.com/search?q=',
  gh: 'https://github.com/search?q=',
  so: 'https://stackoverflow.com/search?q=',
  caniuse: 'https://caniuse.com/?search=',
  yt: 'https://www.youtube.com/results?search_query=',
  w: 'https://en.wikipedia.org/w/index.php?search=',
};

interface Viewport {
  label: string;
  width: number | null; // null = fill the window
}

// Viewport presets for testing responsive layouts
const VIEWPORTS: Viewport[] = [
  { label: 'Full', width: null },
  { label: 'Mobile 375', width: 375 },
  { label: 'Tablet 768', width: 768 },
  { label: 'Laptop 1280', width: 1280 },
];

interface Tab {
  view: WebContentsView;
  favicon: string | null;
  requestedUrl: string; // what the tab was opened with, until it has a URL of its own
  blocked: number; // ads & trackers blocked since the last page load
  blockedTimer?: NodeJS.Timeout; // batches UI updates while a page is loading
}

let win: BrowserWindow | null = null;
const tabs = new Map<number, Tab>();
let tabOrder: number[] = []; // left to right, as shown in the tab strip
let activeTabId: number | null = null;
let nextTabId = 1;
let viewportIndex = 0;
let chromeHeight = DEFAULT_CHROME_HEIGHT;
let contentHidden = false; // web views hidden while the UI shows a dropdown over them
let findActive = false;
const closedTabs: string[] = []; // URLs, most recent last
let claudeView: WebContentsView | null = null; // created the first time the panel opens
let claudeOpen = false;
let splitPair: [number, number] | null = null; // [left, right] tabs shown side by side
let splitRatio = 0.5; // width share of the left pane
let shownIds: number[] = []; // tabs whose views are on screen: the active tab, or its split pair

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 500,
    minHeight: 300,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f3f4f6',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadFile(path.join(APP_ROOT, 'renderer', 'index.html'));
  win.webContents.on('before-input-event', (event, input) => handleShortcut(event, input));
  win.on('resize', layoutViews);
  win.webContents.once('did-finish-load', () => {
    sendClaudeState();
    sendToUi('bookmarks-changed', store.getBookmarks());
    sendToUi('bookmarks-bar', store.getBookmarksBar());
    sendToUi('downloads-changed', downloads.summary());
    restoreSession();
  });
  win.on('close', () => {
    saveSession();
    store.flush();
  });
  win.on('closed', () => {
    win = null; // first, so closing the views below doesn't save an empty session
    for (const { view } of tabs.values()) view.webContents.close();
    claudeView?.webContents.close();
    claudeView = null;
    claudeOpen = false;
    tabs.clear();
    tabOrder = [];
    shownIds = [];
    splitPair = null;
    activeTabId = null;
  });
}

function sendToUi<K extends UiEvent>(channel: K, ...args: UiEventArgs<K>) {
  win?.webContents.send(channel, ...args);
}

function layoutViews() {
  layoutTabs();
  layoutClaude();
}

// ---------- URL handling ----------

function normalizeInput(input: string): string {
  const text = input.trim();
  if (!text) return HOME_URL;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(about|file|data):/i.test(text)) return text;
  // Bare port: "3000" or ":3000" -> localhost
  const port = text.match(/^:?(\d{2,5})$/);
  if (port) return `http://localhost:${port[1]}`;
  // Local hosts and IP addresses use plain http (dev servers rarely have TLS)
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3}|[\w-]+\.(local|test|localhost))(:\d+)?(\/.*)?$/i.test(text)) {
    return 'http://' + text;
  }
  // Looks like a domain (has a dot, no spaces)
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/i.test(text)) return 'https://' + text;
  // Search shortcut: "<keyword> <query>"
  const [keyword, ...rest] = text.split(/\s+/);
  const shortcut = SEARCH_SHORTCUTS[keyword.toLowerCase()];
  if (shortcut && rest.length) return shortcut + encodeURIComponent(rest.join(' '));
  return SEARCH_URL + encodeURIComponent(text);
}

function loadInTab(wc: WebContents, input: string): Promise<void> {
  const url = normalizeInput(input);
  const load = url === HOME_URL ? wc.loadFile(START_PAGE) : wc.loadURL(url);
  return load.catch(() => {}); // failures are shown by the did-fail-load handler
}

function isInternalPage(url: string): boolean {
  return (url.startsWith('file://') && url.includes('/pages/start.html')) || url.startsWith('data:');
}

function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function htmlDataUrl(html: string): string {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

// Shared look of the browser's own error/blocked pages; follows the system theme.
function messagePage(title: string, body: string): string {
  return htmlDataUrl(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
    <style>
      :root { color-scheme: dark light; --bg:#1e1f22; --fg:#e3e5e8; --muted:#9ca0a8; --card:#2b2d31; }
      @media (prefers-color-scheme: light) { :root { --bg:#f3f4f6; --fg:#1f2328; --muted:#5f6670; --card:#fff; } }
      body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--fg);
             font:15px/1.6 system-ui,-apple-system,sans-serif; }
      main { max-width:560px; padding:40px; border-radius:16px; background:var(--card); }
      h2 { margin:0 0 12px; font-size:22px; }
      p { margin:8px 0; word-break:break-word; }
      .muted { color:var(--muted); font-size:13px; }
    </style></head><body><main>${body}</main></body></html>`);
}

const BLOCK_REASON_TEXT: Record<contentFilter.BlockReason, string> = {
  adult: 'the adult-content blocklist',
  chat: 'the random/stranger chat blocklist',
};

function showBlockedPage(wc: WebContents, blockedUrl: string, block: contentFilter.UrlBlock) {
  if (wc.isDestroyed()) return;
  const host = new URL(blockedUrl).hostname;
  const message = block.phrase
    ? `<h2>🚫 This page or search is blocked</h2>
      <p>It contains “<b>${escapeHtml(block.phrase)}</b>”, which is on ${BLOCK_REASON_TEXT[block.reason]}.</p>`
    : `<h2>🚫 This site is blocked</h2>
      <p><b>${escapeHtml(host)}</b> is on ${BLOCK_REASON_TEXT[block.reason]}.</p>`;
  wc.loadURL(messagePage('Blocked', `${message}<p class="muted">Content filtering is always on in this browser.</p>`));
}

// ---------- Tabs ----------

function sendTabUpdate(id: number) {
  const tab = tabs.get(id);
  if (!tab) return;
  const wc = tab.view.webContents;
  if (wc.isDestroyed()) return;
  const url = wc.getURL();
  sendToUi('tab-updated', {
    id,
    title: wc.getTitle() || 'New Tab',
    url: isInternalPage(url) ? '' : url,
    favicon: tab.favicon,
    loading: wc.isLoading(),
    canGoBack: wc.navigationHistory.canGoBack(),
    canGoForward: wc.navigationHistory.canGoForward(),
    audible: wc.isCurrentlyAudible(),
    muted: wc.isAudioMuted(),
    zoom: Math.round(wc.getZoomFactor() * 100),
    blocked: tab.blocked,
    adblock: adblockState(url),
  });
}

// ---------- Ad & tracker blocking ----------

function adblockState(url: string): TabState['adblock'] {
  if (!isWebUrl(url)) return 'none';
  if (!store.getAdblock()) return 'off';
  return store.isAdblockPaused(adblock.siteOf(new URL(url).hostname)) ? 'paused' : 'on';
}

function countBlocked(webContentsId: number) {
  for (const [id, tab] of tabs) {
    if (tab.view.webContents.id !== webContentsId) continue;
    tab.blocked++;
    tab.blockedTimer ??= setTimeout(() => {
      tab.blockedTimer = undefined;
      sendTabUpdate(id);
    }, 300);
    return;
  }
}

function activeSite(): string | null {
  const url = activeWebContents()?.getURL();
  return url && isWebUrl(url) ? adblock.siteOf(new URL(url).hostname) : null;
}

function toggleAdblock() {
  store.setAdblock(!store.getAdblock());
  activeWebContents()?.reload();
  updateAllTabs();
  scheduleMenuRebuild();
}

function toggleAdblockForSite() {
  const site = activeSite();
  if (!site) return;
  store.setAdblockPaused(site, !store.isAdblockPaused(site));
  activeWebContents()?.reload();
  updateAllTabs();
}

function showAdblockMenu() {
  const tab = activeTab();
  const site = activeSite();
  const enabled = store.getAdblock();
  const n = tab?.blocked ?? 0;
  popup([
    {
      label: enabled ? `${n} ad${n === 1 ? '' : 's'} & trackers blocked on this page` : 'Ad & tracker blocking is off',
      enabled: false,
    },
    { type: 'separator' },
    ...(site ? [{
      label: `Block on ${site}`, type: 'checkbox', enabled, checked: enabled && !store.isAdblockPaused(site),
      click: toggleAdblockForSite,
    } as const] : []),
    { label: 'Block Ads & Trackers Everywhere', type: 'checkbox', checked: enabled, click: toggleAdblock },
  ]);
}

function updateAllTabs() {
  for (const id of tabs.keys()) sendTabUpdate(id);
}

interface TabOptions {
  index?: number; // position in the tab strip; default: at the end
  background?: boolean; // don't switch to it
}

function createTab(url: string = HOME_URL, { index, background = false }: TabOptions = {}): number {
  const id = nextTabId++;
  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Strips WebRTC from non-allowlisted pages; must run in iframes too.
      preload: path.join(__dirname, '..', 'preload', 'tab-preload.js'),
      nodeIntegrationInSubFrames: true,
      additionalArguments: [`--webrtc-allow=${contentFilter.WEBRTC_ALLOWED_HOSTS.join(',')}`],
    },
  });
  const tab: Tab = { view, favicon: null, requestedUrl: url, blocked: 0 };
  tabs.set(id, tab);
  const at = index === undefined ? tabOrder.length : Math.max(0, Math.min(index, tabOrder.length));
  tabOrder.splice(at, 0, id);

  const wc = view.webContents;
  const update = () => sendTabUpdate(id);
  wc.on('did-start-loading', update);
  wc.on('did-stop-loading', update);
  wc.on('did-navigate', (_e, navUrl) => {
    if (isWebUrl(navUrl)) store.recordVisit(navUrl, wc.getTitle());
    update();
    saveSession();
  });
  wc.on('did-navigate-in-page', (_e, navUrl, isMainFrame) => {
    // Single-page apps (YouTube search, for one) change the URL without a request the
    // filter can see, so check those URLs here.
    const block = isMainFrame ? contentFilter.checkUrl(navUrl) : null;
    if (block) {
      showBlockedPage(wc, navUrl, block);
      return;
    }
    if (isMainFrame && isWebUrl(navUrl)) {
      store.recordVisit(navUrl, wc.getTitle());
      saveSession();
    }
    update();
  });
  wc.on('page-title-updated', (_e, title) => {
    store.updateTitle(wc.getURL(), title);
    update();
  });
  wc.on('page-favicon-updated', (_e, favicons) => {
    tab.favicon = favicons[0] || null;
    update();
  });
  wc.on('audio-state-changed', update);
  wc.on('zoom-changed', (_e, direction) => zoom(direction === 'in' ? ZOOM_STEP : -ZOOM_STEP, wc));
  wc.on('found-in-page', (_e, result) => {
    if (id === activeTabId) sendToUi('find-result', { active: result.activeMatchOrdinal, total: result.matches });
  });
  wc.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      tab.favicon = null;
      tab.blocked = 0;
      // Backstop for the preload: off the allowlist, WebRTC may not open direct UDP
      // connections, which is how peer-to-peer chat traffic flows.
      wc.setWebRTCIPHandlingPolicy(
        contentFilter.isWebRtcAllowed(details.url) ? 'default' : 'disable_non_proxied_udp',
      );
    }
  });
  wc.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = aborted (e.g. user navigated away)
    const hint = /localhost|127\.0\.0\.1/.test(failedUrl)
      ? 'Is your dev server running?'
      : 'Check the address. If this site has adult content, the safe DNS filter may have blocked it.';
    wc.loadURL(messagePage('Page not found', `<h2>This page can't be reached</h2>
      <p>${escapeHtml(failedUrl)}</p>
      <p class="muted">${escapeHtml(desc)} (${code})</p><p class="muted">${hint}</p>`));
  });

  // Links with target="_blank" / window.open open in a new tab next to this one;
  // ⌘-click and middle-click open it in the background.
  wc.setWindowOpenHandler(({ url: newUrl, disposition, frameName }) => {
    // Allowlisted sites only: a popup has its own, unstripped WebRTC.
    if (frameName.startsWith(PIP_FRAME_PREFIX) && newUrl === 'about:blank'
      && contentFilter.isWebRtcAllowed(wc.getURL())) {
      return { action: 'allow', overrideBrowserWindowOptions: PIP_WINDOW_OPTIONS };
    }
    createTab(newUrl, { index: tabOrder.indexOf(id) + 1, background: disposition === 'background-tab' });
    return { action: 'deny' };
  });

  wc.on('did-create-window', (pip) => setUpPipWindow(pip, wc));

  // Clicking into the other split pane makes it the active tab.
  wc.on('focus', () => {
    if (id !== activeTabId && shownIds.includes(id)) activateTab(id);
  });
  wc.on('context-menu', (_e, params) => showContextMenu(wc, params));
  wc.on('before-input-event', (event, input) => handleShortcut(event, input));

  sendToUi('tab-created', { id, index: at });
  if (!background || activeTabId === null) activateTab(id);
  loadInTab(wc, url);
  update();
  saveSession();
  return id;
}

const PIP_WINDOW_OPTIONS: BrowserWindowConstructorOptions = {
  alwaysOnTop: true,
  useContentSize: true,
  minWidth: 160,
  minHeight: 100,
  minimizable: false,
  maximizable: false,
  fullscreenable: false,
  title: 'Picture in Picture',
};

/** A page's picture-in-picture window: closes with its page, and never becomes a browser window. */
function setUpPipWindow(pip: BrowserWindow, opener: WebContents) {
  const close = () => {
    if (!pip.isDestroyed()) pip.close();
  };
  const onNavigate = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (details.isMainFrame && !details.isSameDocument) close();
  };
  opener.on('did-start-navigation', onNavigate);
  opener.once('destroyed', close);
  pip.once('closed', () => {
    if (opener.isDestroyed()) return;
    opener.off('did-start-navigation', onNavigate);
    opener.off('destroyed', close);
  });

  const wc = pip.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    createTab(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event) => {
    event.preventDefault();
    close();
  });
  // Without this, ⌘W would close the active tab instead of this window.
  wc.on('before-input-event', (event, input) => {
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    if (input.type === 'keyDown' && mod && !input.shift && !input.alt && input.key.toLowerCase() === 'w') {
      event.preventDefault();
      close();
    }
  });
}

function activateTab(id: number) {
  const tab = tabs.get(id);
  if (!tab || !win) return;
  setContentHidden(false);
  const current = activeTab();
  if (current && current !== tab && findActive) current.view.webContents.stopFindInPage('keepSelection');
  findActive = false;
  activeTabId = id;
  syncViews();
  if (!tab.view.webContents.isFocused()) tab.view.webContents.focus();
  sendToUi('tab-activated', { id });
  sendTabUpdate(id);
  saveSession();
}

function closeTab(id: number | null) {
  const tab = id !== null ? tabs.get(id) : undefined;
  if (id === null || !tab || !win) return;
  const index = tabOrder.indexOf(id);
  const url = tab.view.webContents.getURL();
  if (url && !isInternalPage(url)) {
    closedTabs.push(url);
    if (closedTabs.length > MAX_CLOSED_TABS) closedTabs.shift();
  }

  if (shownIds.includes(id)) {
    win.contentView.removeChildView(tab.view);
    shownIds = shownIds.filter((t) => t !== id);
  }
  // Closing one side of a split leaves the partner as the active tab.
  const partner = splitPair?.includes(id) ? splitPair.find((t) => t !== id) : undefined;
  if (partner !== undefined) splitPair = null;
  tab.view.webContents.close();
  tabs.delete(id);
  tabOrder.splice(index, 1);
  sendToUi('tab-closed', { id });

  if (tabs.size === 0) {
    win.close();
    return;
  }
  if (activeTabId === id) {
    activeTabId = null;
    activateTab(partner ?? tabOrder[Math.min(index, tabOrder.length - 1)]);
  } else {
    syncViews();
  }
  saveSession();
}

function closeOtherTabs(keepId: number) {
  for (const id of tabOrder.filter((t) => t !== keepId)) closeTab(id);
}

function closeTabsToRight(id: number) {
  for (const t of tabOrder.slice(tabOrder.indexOf(id) + 1)) closeTab(t);
}

function reopenClosedTab() {
  const url = closedTabs.pop();
  if (url) createTab(url);
}

function moveTab(id: number, index: number) {
  const from = tabOrder.indexOf(id);
  if (from === -1) return;
  tabOrder.splice(from, 1);
  tabOrder.splice(Math.max(0, Math.min(index, tabOrder.length)), 0, id);
  saveSession();
}

function duplicateTab(id: number) {
  const url = tabs.get(id)?.view.webContents.getURL();
  createTab(url && !url.startsWith('data:') ? url : HOME_URL, { index: tabOrder.indexOf(id) + 1 });
}

function toggleMute(id: number) {
  const wc = tabs.get(id)?.view.webContents;
  if (!wc) return;
  wc.setAudioMuted(!wc.isAudioMuted());
  sendTabUpdate(id);
}

function activeTab(): Tab | undefined {
  return activeTabId !== null ? tabs.get(activeTabId) : undefined;
}

function activeWebContents(): WebContents | undefined {
  return activeTab()?.view.webContents;
}

// The tabs to show: the active one, or both sides of its split view.
function shownTabIds(): number[] {
  if (activeTabId === null) return [];
  if (splitPair?.includes(activeTabId)) return [...splitPair];
  return [activeTabId];
}

// Puts exactly the shown tabs' views on screen, then lays them out.
function syncViews() {
  if (!win) return;
  const next = shownTabIds();
  for (const id of shownIds) {
    const tab = tabs.get(id);
    if (tab && !next.includes(id)) win.contentView.removeChildView(tab.view);
  }
  // Views already on screen stay put: re-adding one reorders it, which can swallow the
  // click that just focused it.
  const added = next.filter((id) => !shownIds.includes(id));
  for (const id of added) {
    const view = tabs.get(id)!.view;
    view.setVisible(!contentHidden);
    win.contentView.addChildView(view);
  }
  shownIds = next;
  // Keep the Claude panel above the tabs so a wide viewport can't cover it.
  if (added.length && claudeOpen && claudeView) win.contentView.addChildView(claudeView);
  layoutTabs();
}

// Places a tab in a pane, narrowed and centred if a responsive viewport is selected.
function placeView(view: WebContentsView, x: number, width: number, top: number, height: number) {
  const viewWidth = Math.min(VIEWPORTS[viewportIndex].width ?? width, width);
  view.setBounds({
    x: x + Math.floor((width - viewWidth) / 2),
    y: chromeHeight + top,
    width: Math.max(viewWidth, 0),
    height: Math.max(height, 0),
  });
}

function layoutTabs() {
  if (!win) return;
  const bounds = win.getContentBounds();
  const width = Math.max(bounds.width - (claudeOpen ? CLAUDE_PANEL_WIDTH : 0), 0);
  const height = Math.max(bounds.height - chromeHeight, 0);
  const panes: Rect[] = [];
  if (shownIds.length === 2) {
    const usable = Math.max(width - SPLIT_GAP, 0);
    const left = Math.round(usable * splitRatio);
    panes.push(
      { x: 0, y: chromeHeight, width: left, height },
      { x: left + SPLIT_GAP, y: chromeHeight, width: usable - left, height },
    );
    shownIds.forEach((id, i) => {
      placeView(tabs.get(id)!.view, panes[i].x, panes[i].width, SPLIT_BAR, height - SPLIT_BAR);
    });
  } else if (shownIds.length === 1) {
    placeView(tabs.get(shownIds[0])!.view, 0, width, 0, height);
  }
  sendToUi('split-state', {
    pair: splitPair,
    panes,
    active: panes.length && activeTabId !== null ? shownIds.indexOf(activeTabId) : -1,
  });
}

// ---------- Split view ----------

// Shows `otherId` next to `baseId`. A tab already in another split leaves it.
function splitWith(otherId: number, baseId: number | null = activeTabId) {
  if (baseId === null || otherId === baseId || !tabs.has(otherId) || !tabs.has(baseId)) return;
  const pair: [number, number] = [baseId, otherId];
  pair.sort((a, b) => tabOrder.indexOf(a) - tabOrder.indexOf(b)); // same order as the tab strip
  splitPair = pair;
  activateTab(otherId);
}

// ⌘\: splits the active tab with a new tab, or ends its split view.
function toggleSplit() {
  if (activeTabId === null) return;
  if (splitPair?.includes(activeTabId)) {
    exitSplit();
    return;
  }
  const base = activeTabId;
  const id = createTab(HOME_URL, { index: tabOrder.indexOf(base) + 1, background: true });
  splitWith(id, base);
  focusAddressBar();
}

function exitSplit() {
  if (!splitPair) return;
  splitPair = null;
  syncViews();
}

function swapSplit() {
  if (!splitPair) return;
  splitPair = [splitPair[1], splitPair[0]];
  splitRatio = 1 - splitRatio;
  layoutTabs();
}

function setSplitRatio(ratio: number) {
  if (!Number.isFinite(ratio)) return;
  splitRatio = Math.min(Math.max(ratio, MIN_SPLIT_RATIO), 1 - MIN_SPLIT_RATIO);
  layoutTabs();
}

function tabIdOf(wc: WebContents): number | undefined {
  for (const [id, tab] of tabs) if (tab.view.webContents === wc) return id;
  return undefined;
}

// Opens a link beside the tab it came from.
function openInSplit(url: string, sourceWc: WebContents) {
  const source = tabIdOf(sourceWc) ?? activeTabId;
  if (source === null) return;
  const id = createTab(url, { index: tabOrder.indexOf(source) + 1, background: true });
  splitWith(id, source);
}

function cycleViewport() {
  viewportIndex = (viewportIndex + 1) % VIEWPORTS.length;
  layoutTabs();
  sendToUi('viewport-changed', VIEWPORTS[viewportIndex].label);
}

function cycleTab(direction: 1 | -1) {
  if (activeTabId === null) return;
  const i = tabOrder.indexOf(activeTabId);
  activateTab(tabOrder[(i + direction + tabOrder.length) % tabOrder.length]);
}

// ⌘1–⌘8 pick that tab, ⌘9 always the last one (as in Chrome).
function selectTabByNumber(n: number) {
  const id = n === 9 ? tabOrder.at(-1) : tabOrder[n - 1];
  if (id !== undefined) activateTab(id);
}

function toggleDevTools() {
  activeWebContents()?.toggleDevTools();
}

// Zoom is per site in Chromium, so other tabs on the same site change too.
function zoom(delta: number, wc = activeWebContents()) {
  if (!wc) return;
  wc.setZoomLevel(delta === 0 ? 0 : wc.getZoomLevel() + delta);
  updateAllTabs();
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname || 'page';
  } catch {
    return 'page';
  }
}

async function captureScreenshot() {
  const wc = activeWebContents();
  if (!wc) return;
  const image = await wc.capturePage();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(app.getPath('downloads'), `screenshot-${hostnameOf(wc.getURL())}-${stamp}.png`);
  await fs.promises.writeFile(file, image.toPNG());
  shell.showItemInFolder(file);
}

async function viewSource() {
  const wc = activeWebContents();
  const url = wc?.getURL();
  if (!url || !isWebUrl(url)) return;
  let source: string;
  try {
    source = await (await net.fetch(url)).text();
  } catch (err) {
    source = `Could not load source: ${err instanceof Error ? err.message : String(err)}`;
  }
  const lines = source.split('\n');
  const width = String(lines.length).length;
  const numbered = lines
    .map((line, i) => `<span class="n">${String(i + 1).padStart(width)}</span>${escapeHtml(line)}`)
    .join('\n');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Source of ${escapeHtml(url)}</title>
    <style>
      :root { color-scheme: dark light; }
      body { margin:0; background:Canvas; color:CanvasText; }
      pre { margin:0; padding:16px; font:12px/1.55 ui-monospace,Menlo,monospace; white-space:pre-wrap; word-break:break-all; }
      .n { display:inline-block; margin-right:16px; color:GrayText; user-select:none; }
    </style></head><body><pre>${numbered}</pre></body></html>`;
  createTab(htmlDataUrl(html), { index: activeTabId !== null ? tabOrder.indexOf(activeTabId) + 1 : undefined });
}

async function clearSiteData() {
  await session.defaultSession.clearCache();
  await session.defaultSession.clearStorageData();
  activeWebContents()?.reloadIgnoringCache();
}

function copyPageUrl() {
  const url = activeWebContents()?.getURL();
  if (url && !isInternalPage(url)) clipboard.writeText(url);
}

function focusAddressBar() {
  win?.webContents.focus();
  sendToUi('focus-address-bar');
}

// Hides the web views so a dropdown drawn by the UI can appear over the page.
function setContentHidden(hidden: boolean) {
  if (hidden === contentHidden) return;
  contentHidden = hidden;
  for (const id of shownIds) tabs.get(id)?.view.setVisible(!hidden);
  claudeView?.setVisible(!hidden);
}

// Pictures of the visible web views, shown by the UI in their place while they're hidden.
async function captureContent(): Promise<ViewSnapshot[]> {
  const views = [...shownIds.map((id) => tabs.get(id)?.view), claudeOpen ? claudeView : null]
    .filter((v): v is WebContentsView => !!v);
  const shots = await Promise.all(views.map(async (view) => {
    try {
      const image = await view.webContents.capturePage();
      if (image.isEmpty()) return null;
      return { image: 'data:image/jpeg;base64,' + image.toJPEG(85).toString('base64'), bounds: view.getBounds() };
    } catch {
      return null;
    }
  }));
  return shots.filter((s): s is ViewSnapshot => s !== null);
}

// ---------- Session ----------

function saveSession() {
  if (!win) return;
  const urls = tabOrder.map((id) => {
    const tab = tabs.get(id);
    const url = (tab?.view.webContents.getURL() || tab?.requestedUrl) ?? '';
    return url && !isInternalPage(url) ? url : HOME_URL;
  });
  const active = activeTabId !== null ? Math.max(tabOrder.indexOf(activeTabId), 0) : 0;
  store.setSession(urls, active);
}

function restoreSession() {
  const { urls, active } = store.getSession();
  if (!urls.length) {
    createTab(HOME_URL);
    return;
  }
  urls.forEach((url, i) => createTab(url, { background: i !== active }));
}

// ---------- Find in page ----------

function find(text: string, forward: boolean, newSession: boolean) {
  const wc = activeWebContents();
  if (!wc) return;
  if (!text) {
    stopFind();
    sendToUi('find-result', { active: 0, total: 0 });
    return;
  }
  findActive = true;
  wc.findInPage(text, { forward, findNext: newSession });
}

function stopFind() {
  if (findActive) activeWebContents()?.stopFindInPage('keepSelection');
  findActive = false;
}

function openFind() {
  win?.webContents.focus();
  sendToUi('find-open');
}

// ---------- Bookmarks ----------

function toggleBookmark() {
  const tab = activeTab();
  const wc = tab?.view.webContents;
  const url = wc?.getURL();
  if (!tab || !wc || !url || isInternalPage(url)) return;
  if (store.isBookmarked(url)) store.removeBookmark(url);
  else store.addBookmark({ url, title: wc.getTitle() || url, favicon: tab.favicon });
}

function openBookmark(url: string, newTab: boolean) {
  const wc = activeWebContents();
  if (newTab || !wc) createTab(url, { background: newTab });
  else loadInTab(wc, url);
}

function toggleBookmarksBar() {
  store.setBookmarksBar(!store.getBookmarksBar());
  sendToUi('bookmarks-bar', store.getBookmarksBar());
}

// ---------- Claude panel (claude.ai, signed in with your own account) ----------

function sendClaudeState() {
  sendToUi('claude-state', { open: claudeOpen });
}

function createClaudeView(): WebContentsView {
  const claudeSession = session.fromPartition(CLAUDE_PARTITION);
  // Google refuses sign-in from user agents that advertise Electron.
  claudeSession.setUserAgent(app.userAgentFallback.replace(/ (Electron|electron-browser|DevBrowser)\/\S+/g, ''));

  const view = new WebContentsView({
    webPreferences: { partition: CLAUDE_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const wc = view.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (AUTH_POPUP_HOSTS.includes(hostnameOf(url))) return { action: 'allow' };
    createTab(url);
    return { action: 'deny' };
  });
  wc.on('context-menu', (_e, params) => showContextMenu(wc, params));
  wc.on('before-input-event', (event, input) => handleShortcut(event, input));
  wc.loadURL(CLAUDE_URL);
  return view;
}

function layoutClaude() {
  if (!win || !claudeView) return;
  const { width, height } = win.getContentBounds();
  const top = chromeHeight + CLAUDE_HEADER_HEIGHT;
  claudeView.setBounds({
    x: Math.max(width - CLAUDE_PANEL_WIDTH, 0),
    y: top,
    width: Math.min(CLAUDE_PANEL_WIDTH, width),
    height: Math.max(height - top, 0),
  });
}

function setClaudeOpen(open: boolean) {
  if (!win || open === claudeOpen) return;
  claudeOpen = open;
  if (open) {
    claudeView ??= createClaudeView();
    claudeView.setVisible(!contentHidden);
    win.contentView.addChildView(claudeView);
    layoutClaude();
    claudeView.webContents.focus();
  } else if (claudeView) {
    win.contentView.removeChildView(claudeView);
    activeWebContents()?.focus();
  }
  layoutTabs();
  sendClaudeState();
}

function toggleClaude() {
  setClaudeOpen(!claudeOpen);
}

// Reads the active tab in an isolated world so the page's own scripts can't tamper with it.
async function activePageText(): Promise<{ selection: string; text: string }> {
  const wc = activeWebContents();
  if (!wc) return { selection: '', text: '' };
  try {
    const [selection, text] = await wc.executeJavaScriptInIsolatedWorld(999, [
      { code: `[String(getSelection() ?? ''), document.body ? document.body.innerText : '']` },
    ]);
    return { selection, text };
  } catch {
    return { selection: '', text: '' };
  }
}

// Copies the page (or just the selection) to the clipboard, ready to paste into claude.ai.
async function copyForClaude(selectionOnly?: string) {
  const wc = activeWebContents();
  if (!wc || isInternalPage(wc.getURL())) {
    sendToUi('claude-notice', 'Open a web page first.');
    return;
  }
  const header = `Page: ${wc.getTitle()}\nURL: ${wc.getURL()}`;
  let content: string;
  let notice: string;
  if (selectionOnly !== undefined) {
    content = `${header}\n\nSelected text:\n${selectionOnly}`;
    notice = 'Selection copied. Paste it into Claude (⌘V).';
  } else {
    const { selection, text } = await activePageText();
    content = `${header}\n${selection ? `\nSelected text:\n${selection}\n` : ''}\nPage text:\n${text}`;
    notice = 'Page copied. Paste it into Claude (⌘V).';
  }
  clipboard.writeText(content);
  setClaudeOpen(true);
  claudeView?.webContents.focus();
  sendToUi('claude-notice', notice);
}

// ---------- Shortcuts & menus ----------

const SHORTCUTS: Record<string, () => void> = {
  t: () => createTab(),
  w: () => closeTab(activeTabId),
  l: focusAddressBar,
  r: () => activeWebContents()?.reload(),
  f: openFind,
  g: () => sendToUi('find-step', true),
  d: toggleBookmark,
  '\\': toggleSplit,
  '[': () => activeWebContents()?.navigationHistory.goBack(),
  ']': () => activeWebContents()?.navigationHistory.goForward(),
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [String(n), () => selectTabByNumber(n)])),
};

// With shift held, input.key is the shifted character on most layouts ("}" for "]").
const SHIFT_SHORTCUTS: Record<string, () => void> = {
  ']': () => cycleTab(1),
  '}': () => cycleTab(1),
  '[': () => cycleTab(-1),
  '{': () => cycleTab(-1),
  r: () => activeWebContents()?.reloadIgnoringCache(),
  t: reopenClosedTab,
  g: () => sendToUi('find-step', false),
  b: toggleBookmarksBar,
  c: copyPageUrl,
  m: cycleViewport,
  k: toggleClaude,
};

const ALT_SHORTCUTS: Record<string, () => void> = {
  i: toggleDevTools,
};

// Called from every view so shortcuts still work while a web page has focus. Handling a
// key here also stops the matching menu accelerator, so nothing runs twice.
function handleShortcut(event: Event, input: Input) {
  if (input.type !== 'keyDown') return;
  if (input.key === 'Escape' && findActive && !input.meta && !input.control) {
    sendToUi('find-close');
    return; // let the page see Escape too
  }
  const mod = process.platform === 'darwin' ? input.meta : input.control;
  if (!mod) return;
  const key = input.key.toLowerCase();
  const table = input.shift ? SHIFT_SHORTCUTS : input.alt ? ALT_SHORTCUTS : SHORTCUTS;
  const action = Object.hasOwn(table, key) ? table[key] : undefined;
  if (action) {
    event.preventDefault();
    action();
  }
}

function popup(items: MenuItemConstructorOptions[]) {
  Menu.buildFromTemplate(items).popup(win ? { window: win } : undefined);
}

function showContextMenu(wc: WebContents, params: ContextMenuParams) {
  const items: MenuItemConstructorOptions[] = [];
  if (params.linkURL) {
    items.push(
      { label: 'Open Link in New Tab', click: () => createTab(params.linkURL, { background: true }) },
      ...(wc === claudeView?.webContents ? [] : [
        { label: 'Open Link in Split View', click: () => openInSplit(params.linkURL, wc) },
      ]),
      { label: 'Open Link in Default Browser', click: () => shell.openExternal(params.linkURL) },
      { label: 'Copy Link Address', click: () => clipboard.writeText(params.linkURL) },
      { type: 'separator' },
    );
  }
  if (params.mediaType === 'image' && params.srcURL) {
    items.push(
      { label: 'Open Image in New Tab', click: () => createTab(params.srcURL, { background: true }) },
      { label: 'Save Image', click: () => wc.downloadURL(params.srcURL) },
      { label: 'Copy Image', click: () => wc.copyImageAt(params.x, params.y) },
      { label: 'Copy Image Address', click: () => clipboard.writeText(params.srcURL) },
      { type: 'separator' },
    );
  }
  if (params.selectionText) {
    items.push(
      { role: 'copy' },
      { label: `Search for “${params.selectionText.slice(0, 30)}”`, click: () => createTab(params.selectionText) },
      ...(wc === claudeView?.webContents ? [] : [
        { label: 'Copy Selection for Claude', click: () => void copyForClaude(params.selectionText) },
      ]),
      { type: 'separator' },
    );
  }
  if (params.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' });
  items.push(
    { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
    { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
    { label: 'Reload', click: () => wc.reload() },
    { type: 'separator' },
    { label: 'Inspect Element', click: () => wc.inspectElement(params.x, params.y) },
  );
  popup(items);
}

function showTabContextMenu(id: number) {
  const wc = tabs.get(id)?.view.webContents;
  if (!wc) return;
  const isLast = tabOrder.indexOf(id) === tabOrder.length - 1;
  popup([
    { label: 'New Tab to the Right', click: () => createTab(HOME_URL, { index: tabOrder.indexOf(id) + 1 }) },
    { type: 'separator' },
    { label: 'Reload', click: () => wc.reload() },
    { label: 'Duplicate', click: () => duplicateTab(id) },
    ...splitMenuItems(id),
    { label: wc.isAudioMuted() ? 'Unmute Tab' : 'Mute Tab', click: () => toggleMute(id) },
    { type: 'separator' },
    { label: 'Close Tab', click: () => closeTab(id) },
    { label: 'Close Other Tabs', enabled: tabs.size > 1, click: () => closeOtherTabs(id) },
    { label: 'Close Tabs to the Right', enabled: !isLast, click: () => closeTabsToRight(id) },
    { type: 'separator' },
    { label: 'Reopen Closed Tab', enabled: closedTabs.length > 0, click: reopenClosedTab },
  ]);
}

function splitMenuItems(id: number): MenuItemConstructorOptions[] {
  if (splitPair?.includes(id)) {
    return [
      { type: 'separator' },
      { label: 'Swap Split Sides', click: swapSplit },
      { label: 'Exit Split View', click: exitSplit },
      { type: 'separator' },
    ];
  }
  if (activeTabId === null || id === activeTabId) {
    return [{ label: 'New Split View', click: () => { activateTab(id); toggleSplit(); } }];
  }
  return [{ label: 'Open in Split View with Current Tab', click: () => splitWith(id) }];
}

function openAllBookmarks() {
  for (const b of store.getBookmarks()) createTab(b.url, { background: true });
}

function showBookmarkContextMenu(url: string) {
  popup([
    { label: 'Open', click: () => openBookmark(url, false) },
    { label: 'Open in New Tab', click: () => openBookmark(url, true) },
    { label: 'Open in Split View', click: () => { const wc = activeWebContents(); if (wc) openInSplit(url, wc); } },
    { label: 'Copy Address', click: () => clipboard.writeText(url) },
    { type: 'separator' },
    { label: 'Open All Bookmarks in New Tabs', click: openAllBookmarks },
    { label: 'Delete Bookmark', click: () => store.removeBookmark(url) },
  ]);
}

function truncate(s: string, n = 60): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function buildAppMenu() {
  const bookmarkItems: MenuItemConstructorOptions[] = store.getBookmarks().map((b) => ({
    label: truncate(b.title || b.url),
    click: () => openBookmark(b.url, false),
  }));
  const historyItems: MenuItemConstructorOptions[] = store.recentHistory(15).map((h) => ({
    label: truncate(h.title || h.url),
    click: () => openBookmark(h.url, false),
  }));

  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' } as const] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => createTab() },
        { label: 'Reopen Closed Tab', accelerator: 'Shift+CmdOrCtrl+T', click: reopenClosedTab },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => closeTab(activeTabId) },
        { type: 'separator' },
        { label: 'Open Location…', accelerator: 'CmdOrCtrl+L', click: focusAddressBar },
        { label: 'Copy Page URL', accelerator: 'Shift+CmdOrCtrl+C', click: copyPageUrl },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Find…', accelerator: 'CmdOrCtrl+F', click: openFind },
        { label: 'Find Next', accelerator: 'CmdOrCtrl+G', click: () => sendToUi('find-step', true) },
        { label: 'Find Previous', accelerator: 'Shift+CmdOrCtrl+G', click: () => sendToUi('find-step', false) },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => activeWebContents()?.reload() },
        { label: 'Hard Reload (Ignore Cache)', accelerator: 'Shift+CmdOrCtrl+R', click: () => activeWebContents()?.reloadIgnoringCache() },
        { type: 'separator' },
        {
          label: 'Show Bookmarks Bar', type: 'checkbox', checked: store.getBookmarksBar(),
          accelerator: 'Shift+CmdOrCtrl+B', click: toggleBookmarksBar,
        },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => zoom(ZOOM_STEP) },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => zoom(-ZOOM_STEP) },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
        { type: 'separator' },
        { label: 'Split View', accelerator: 'CmdOrCtrl+\\', click: toggleSplit },
        { label: 'Swap Split Sides', click: swapSplit },
        { type: 'separator' },
        { label: 'Block Ads & Trackers', type: 'checkbox', checked: store.getAdblock(), click: toggleAdblock },
        { type: 'separator' },
        { label: 'Claude Panel', accelerator: 'Shift+CmdOrCtrl+K', click: toggleClaude },
        { label: 'Copy Page for Claude', click: () => void copyForClaude() },
      ],
    },
    {
      label: 'History',
      submenu: [
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: () => activeWebContents()?.navigationHistory.goBack() },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: () => activeWebContents()?.navigationHistory.goForward() },
        { label: 'Home', click: () => activeWebContents()?.loadFile(START_PAGE) },
        { type: 'separator' },
        { label: 'Recently Visited', enabled: false },
        ...(historyItems.length ? historyItems : [{ label: 'No history yet', enabled: false }]),
        { type: 'separator' },
        { label: 'Clear Browsing History', enabled: historyItems.length > 0, click: store.clearHistory },
      ],
    },
    {
      label: 'Bookmarks',
      submenu: [
        { label: 'Bookmark This Page', accelerator: 'CmdOrCtrl+D', click: toggleBookmark },
        { label: 'Open All Bookmarks in New Tabs', enabled: bookmarkItems.length > 0, click: openAllBookmarks },
        { type: 'separator' },
        ...(bookmarkItems.length ? bookmarkItems : [{ label: 'No bookmarks yet', enabled: false }]),
      ],
    },
    {
      label: 'Develop',
      submenu: [
        { label: 'Developer Tools', accelerator: 'Alt+CmdOrCtrl+I', click: toggleDevTools },
        { label: 'View Page Source', accelerator: 'Alt+CmdOrCtrl+U', click: viewSource },
        { label: 'Responsive Viewport', accelerator: 'Shift+CmdOrCtrl+M', click: cycleViewport },
        { label: 'Capture Screenshot', accelerator: 'Shift+CmdOrCtrl+S', click: captureScreenshot },
        { type: 'separator' },
        { label: 'Clear Cache and Site Data', click: clearSiteData },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { label: 'Next Tab', accelerator: 'Shift+CmdOrCtrl+]', click: () => cycleTab(1) },
        { label: 'Previous Tab', accelerator: 'Shift+CmdOrCtrl+[', click: () => cycleTab(-1) },
        { label: 'Downloads', click: showDownloadsMenu },
        ...(process.platform === 'darwin' ? [{ type: 'separator' } as const, { role: 'front' } as const] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let menuTimer: NodeJS.Timeout | undefined;
function scheduleMenuRebuild() {
  clearTimeout(menuTimer);
  menuTimer = setTimeout(buildAppMenu, 500);
}

function showDownloadsMenu() {
  popup(downloads.menuTemplate());
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

// ---------- IPC from the browser UI ----------

// Only the browser UI may send commands; tab and Claude views have no access to ipcRenderer,
// but check anyway.
function fromUi(sender: WebContents): boolean {
  return !!win && sender === win.webContents;
}

function onCommand<K extends UiCommand>(channel: K, handler: (...args: UiCommands[K]) => void) {
  ipcMain.on(channel, (e, ...args) => {
    if (fromUi(e.sender)) handler(...(args as UiCommands[K]));
  });
}

function onRequest<K extends UiRequest>(
  channel: K,
  handler: (...args: UiRequests[K]['args']) => UiRequests[K]['result'] | Promise<UiRequests[K]['result']>,
) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!fromUi(e.sender)) throw new Error('Not allowed');
    return handler(...(args as UiRequests[K]['args']));
  });
}

onCommand('new-tab', (url) => createTab(url));
onCommand('close-tab', (id) => closeTab(id));
onCommand('activate-tab', (id) => activateTab(id));
onCommand('move-tab', (id, index) => moveTab(id, index));
onCommand('tab-context-menu', (id) => showTabContextMenu(id));
onCommand('toggle-mute', (id) => toggleMute(id));
onCommand('navigate', (input) => {
  const wc = activeWebContents();
  if (wc) {
    loadInTab(wc, input);
    wc.focus();
  }
});
onCommand('go-back', () => activeWebContents()?.navigationHistory.goBack());
onCommand('go-forward', () => activeWebContents()?.navigationHistory.goForward());
onCommand('reload', () => activeWebContents()?.reload());
onCommand('stop', () => activeWebContents()?.stop());
onCommand('go-home', () => activeWebContents()?.loadFile(START_PAGE));
onCommand('reset-zoom', () => zoom(0));
onCommand('toggle-devtools', toggleDevTools);
onCommand('cycle-viewport', cycleViewport);
onCommand('toggle-bookmark', toggleBookmark);
onCommand('open-bookmark', (url, newTab) => openBookmark(url, newTab));
onCommand('bookmark-context-menu', (url) => showBookmarkContextMenu(url));
onCommand('find', (text, forward, newSession) => find(text, forward, newSession));
onCommand('find-stop', () => {
  stopFind();
  activeWebContents()?.focus(); // closing the find bar hands focus back to the page
});
onCommand('downloads-menu', showDownloadsMenu);
onCommand('adblock-menu', showAdblockMenu);
onCommand('toggle-split', toggleSplit);
onCommand('split-with', (id) => splitWith(id));
onCommand('set-split-ratio', (ratio) => setSplitRatio(Number(ratio)));
onCommand('set-chrome-height', (height) => {
  const h = Math.round(Number(height));
  if (!Number.isFinite(h) || h < 0 || h === chromeHeight) return;
  chromeHeight = h;
  layoutViews();
});
onCommand('set-content-hidden', (hidden) => setContentHidden(!!hidden));
onCommand('claude-toggle', toggleClaude);
onCommand('claude-copy-page', () => void copyForClaude());
onCommand('claude-close', () => setClaudeOpen(false));

onRequest('suggest', (query) => store.suggest(String(query)));
onRequest('capture-content', captureContent);

// ---------- App lifecycle ----------

// Dev servers often use self-signed certificates; trust them on local addresses only.
app.on('certificate-error', (event, _wc, url, _error, _cert, callback) => {
  const host = new URL(url).hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')) {
    event.preventDefault();
    callback(true);
  } else {
    callback(false);
  }
});

app.whenReady().then(() => {
  adblock.configure(
    { enabled: store.getAdblock, pausedOn: store.isAdblockPaused },
    countBlocked,
  );
  contentFilter.install({ onBlocked: showBlockedPage });
  store.load();
  store.onChange(() => {
    sendToUi('bookmarks-changed', store.getBookmarks());
    scheduleMenuRebuild();
  });
  downloads.install((summary) => {
    sendToUi('downloads-changed', summary);
    win?.setProgressBar(summary.progress ?? -1);
  });
  buildAppMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => store.flush());

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
