import { contextBridge, ipcRenderer } from 'electron';
import type { BrowserApi, UiCommand, UiCommands, UiEvent, UiRequest, UiRequests } from '../shared/ipc';

// `satisfies` makes the compiler flag any UI event missing from the allowlist.
const allowedEvents = {
  'tab-created': true,
  'tab-updated': true,
  'tab-activated': true,
  'tab-closed': true,
  'focus-address-bar': true,
  'viewport-changed': true,
  'claude-state': true,
  'claude-notice': true,
  'bookmarks-changed': true,
  'bookmarks-bar': true,
  'find-open': true,
  'find-close': true,
  'find-step': true,
  'find-result': true,
  'downloads-changed': true,
  'split-state': true,
} satisfies Record<UiEvent, true>;

function send<K extends UiCommand>(channel: K, ...args: UiCommands[K]) {
  ipcRenderer.send(channel, ...args);
}

function request<K extends UiRequest>(channel: K, ...args: UiRequests[K]['args']): Promise<UiRequests[K]['result']> {
  return ipcRenderer.invoke(channel, ...args);
}

// Minimal, explicit API exposed to the browser UI (not to web pages).
const api: BrowserApi = {
  newTab: (url) => send('new-tab', url),
  closeTab: (id) => send('close-tab', id),
  activateTab: (id) => send('activate-tab', id),
  moveTab: (id, index) => send('move-tab', id, index),
  tabContextMenu: (id) => send('tab-context-menu', id),
  toggleMute: (id) => send('toggle-mute', id),
  navigate: (input) => send('navigate', input),
  back: () => send('go-back'),
  forward: () => send('go-forward'),
  reload: () => send('reload'),
  stop: () => send('stop'),
  home: () => send('go-home'),
  resetZoom: () => send('reset-zoom'),
  toggleDevTools: () => send('toggle-devtools'),
  cycleViewport: () => send('cycle-viewport'),
  setChromeHeight: (height) => send('set-chrome-height', height),
  setContentHidden: (hidden) => send('set-content-hidden', hidden),
  captureContent: () => request('capture-content'),
  suggest: (query) => request('suggest', query),
  bookmarks: {
    toggle: () => send('toggle-bookmark'),
    open: (url, newTab) => send('open-bookmark', url, newTab),
    contextMenu: (url) => send('bookmark-context-menu', url),
  },
  find: {
    find: (text, forward, newSession) => send('find', text, forward, newSession),
    stop: () => send('find-stop'),
  },
  downloadsMenu: () => send('downloads-menu'),
  adblockMenu: () => send('adblock-menu'),
  split: {
    toggle: () => send('toggle-split'),
    with: (id) => send('split-with', id),
    setRatio: (ratio) => send('set-split-ratio', ratio),
  },
  claude: {
    toggle: () => send('claude-toggle'),
    copyPage: () => send('claude-copy-page'),
    close: () => send('claude-close'),
  },
  platform: process.platform,

  on: (channel, callback) => {
    if (Object.hasOwn(allowedEvents, channel)) ipcRenderer.on(channel, (_e, data) => callback(data));
  },
};

contextBridge.exposeInMainWorld('browser', api);
