// IPC contract between the main process and the browser UI. Types only: the sandboxed
// preload can't require local files, so nothing here may exist at runtime.

export interface TabState {
  id: number;
  title: string;
  url: string;
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  audible: boolean;
  muted: boolean;
  zoom: number; // percent, 100 = actual size
  blocked: number; // ads & trackers blocked on this page
  adblock: 'on' | 'paused' | 'off' | 'none'; // 'paused' = off for this site, 'none' = not a web page
}

export interface Bookmark {
  url: string;
  title: string;
  favicon: string | null;
}

export interface Suggestion {
  kind: 'bookmark' | 'history';
  url: string;
  title: string;
}

export interface DownloadsSummary {
  total: number; // downloads in the list
  active: number; // still downloading
  progress: number | null; // 0..1 across active downloads, null if unknown or none
}

export interface FindResult {
  active: number;
  total: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// A picture of a web view, shown by the UI while the view is hidden behind a dropdown.
export interface ViewSnapshot {
  image: string; // data: URL
  bounds: Rect;
}

export interface SplitState {
  pair: [number, number] | null; // tabs shown side by side, left first
  panes: Rect[]; // on-screen panes when the split is showing, else empty
  active: number; // index of the focused pane in `panes`, -1 if none
}

// main -> UI: channel -> payload
export interface UiEvents {
  'tab-created': { id: number; index: number };
  'tab-updated': TabState;
  'tab-activated': { id: number };
  'tab-closed': { id: number };
  'focus-address-bar': void;
  'viewport-changed': string;
  'claude-state': { open: boolean };
  'claude-notice': string; // short status message shown in the panel header
  'bookmarks-changed': Bookmark[];
  'bookmarks-bar': boolean; // visible?
  'find-open': void;
  'find-close': void;
  'find-step': boolean; // true = next, false = previous
  'find-result': FindResult;
  'downloads-changed': DownloadsSummary;
  'split-state': SplitState;
}

export type UiEvent = keyof UiEvents;

// Lets void-payload events be sent without an argument.
export type UiEventArgs<K extends UiEvent> = UiEvents[K] extends void ? [] : [UiEvents[K]];

// UI -> main, fire and forget: channel -> argument list
export interface UiCommands {
  'new-tab': [url?: string];
  'close-tab': [id: number];
  'activate-tab': [id: number];
  'move-tab': [id: number, index: number];
  'tab-context-menu': [id: number];
  'toggle-mute': [id: number];
  'navigate': [input: string];
  'go-back': [];
  'go-forward': [];
  'reload': [];
  'stop': [];
  'go-home': [];
  'reset-zoom': [];
  'toggle-devtools': [];
  'cycle-viewport': [];
  'toggle-bookmark': [];
  'open-bookmark': [url: string, newTab: boolean];
  'bookmark-context-menu': [url: string];
  'find': [text: string, forward: boolean, newSession: boolean];
  'find-stop': [];
  'downloads-menu': [];
  'adblock-menu': [];
  'toggle-split': [];
  'split-with': [id: number];
  'set-split-ratio': [ratio: number];
  'set-chrome-height': [height: number];
  'set-content-hidden': [hidden: boolean];
  'claude-toggle': [];
  'claude-copy-page': [];
  'claude-close': [];
}

export type UiCommand = keyof UiCommands;

// UI -> main with a reply: channel -> { args, result }
export interface UiRequests {
  'suggest': { args: [query: string]; result: Suggestion[] };
  'capture-content': { args: []; result: ViewSnapshot[] };
}

export type UiRequest = keyof UiRequests;

// Exposed to the browser UI as `window.browser` by the preload script.
export interface BrowserApi {
  newTab(url?: string): void;
  closeTab(id: number): void;
  activateTab(id: number): void;
  moveTab(id: number, index: number): void;
  tabContextMenu(id: number): void;
  toggleMute(id: number): void;
  navigate(input: string): void;
  back(): void;
  forward(): void;
  reload(): void;
  stop(): void;
  home(): void;
  resetZoom(): void;
  toggleDevTools(): void;
  cycleViewport(): void;
  setChromeHeight(height: number): void;
  setContentHidden(hidden: boolean): void;
  captureContent(): Promise<ViewSnapshot[]>;
  suggest(query: string): Promise<Suggestion[]>;
  bookmarks: {
    toggle(): void;
    open(url: string, newTab: boolean): void;
    contextMenu(url: string): void;
  };
  find: {
    find(text: string, forward: boolean, newSession: boolean): void;
    stop(): void;
  };
  downloadsMenu(): void;
  adblockMenu(): void;
  split: {
    toggle(): void;
    with(id: number): void;
    setRatio(ratio: number): void;
  };
  claude: {
    toggle(): void;
    copyPage(): void;
    close(): void;
  };
  platform: string;
  on<K extends UiEvent>(channel: K, callback: (data: UiEvents[K]) => void): void;
}
