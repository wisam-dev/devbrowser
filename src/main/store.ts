// Persistent browser data: history, bookmarks, the last session's tabs and settings.
// Kept in memory and written to <userData>/browser-data.json shortly after each change.

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { Bookmark, Suggestion } from '../shared/ipc';

export interface HistoryEntry {
  url: string;
  title: string;
  visits: number;
  lastVisit: number; // ms since epoch
}

interface Data {
  history: HistoryEntry[];
  bookmarks: Bookmark[];
  session: { urls: string[]; active: number };
  bookmarksBar: boolean;
  adblock: boolean;
  adblockPaused: string[]; // sites where ad blocking is off
}

const MAX_HISTORY = 5000;
const SAVE_DELAY_MS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const history = new Map<string, HistoryEntry>(); // insertion order = oldest first
let bookmarks: Bookmark[] = [];
let sessionState: Data['session'] = { urls: [], active: 0 };
let bookmarksBar = true;
let adblock = true;
let adblockPaused = new Set<string>();
let saveTimer: NodeJS.Timeout | undefined;
const listeners = new Set<() => void>();

function file(): string {
  return path.join(app.getPath('userData'), 'browser-data.json');
}

function isString(v: unknown): v is string {
  return typeof v === 'string';
}

// Must be called after app 'ready'. A missing or corrupt file starts empty.
export function load(): void {
  let raw: Partial<Data>;
  try {
    raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    return;
  }
  if (Array.isArray(raw.history)) {
    const entries = raw.history
      .filter((e) => e && isString(e.url))
      .sort((a, b) => a.lastVisit - b.lastVisit);
    for (const e of entries) {
      history.set(e.url, {
        url: e.url,
        title: isString(e.title) ? e.title : '',
        visits: Number(e.visits) || 1,
        lastVisit: Number(e.lastVisit) || 0,
      });
    }
  }
  if (Array.isArray(raw.bookmarks)) {
    bookmarks = raw.bookmarks
      .filter((b) => b && isString(b.url))
      .map((b) => ({ url: b.url, title: isString(b.title) ? b.title : b.url, favicon: isString(b.favicon) ? b.favicon : null }));
  }
  if (raw.session && Array.isArray(raw.session.urls)) {
    sessionState = { urls: raw.session.urls.filter(isString), active: Number(raw.session.active) || 0 };
  }
  if (typeof raw.bookmarksBar === 'boolean') bookmarksBar = raw.bookmarksBar;
  if (typeof raw.adblock === 'boolean') adblock = raw.adblock;
  if (Array.isArray(raw.adblockPaused)) adblockPaused = new Set(raw.adblockPaused.filter(isString));
}

function snapshot(): Data {
  return {
    history: [...history.values()], bookmarks, session: sessionState, bookmarksBar,
    adblock, adblockPaused: [...adblockPaused],
  };
}

function writeNow() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const target = file();
  const tmp = target + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(snapshot()));
    fs.renameSync(tmp, target); // atomic: a crash mid-write can't corrupt the real file
  } catch (err) {
    console.error('Could not save browser data:', err);
  }
}

function changed(notify = true) {
  saveTimer ??= setTimeout(writeNow, SAVE_DELAY_MS);
  if (notify) for (const fn of listeners) fn();
}

// Writes pending changes immediately (call on quit).
export function flush(): void {
  if (saveTimer) writeNow();
}

// Called after history or bookmarks change (used to rebuild menus).
export function onChange(fn: () => void): void {
  listeners.add(fn);
}

// ---------- History ----------

export function recordVisit(url: string, title: string): void {
  const prev = history.get(url);
  history.delete(url); // re-insert so the map stays ordered by last visit
  history.set(url, {
    url,
    title: title || prev?.title || '',
    visits: (prev?.visits ?? 0) + 1,
    lastVisit: Date.now(),
  });
  while (history.size > MAX_HISTORY) history.delete(history.keys().next().value!);
  changed();
}

export function updateTitle(url: string, title: string): void {
  const entry = history.get(url);
  if (!entry || !title || entry.title === title) return;
  entry.title = title;
  changed();
}

export function recentHistory(limit: number): HistoryEntry[] {
  return [...history.values()].slice(-limit).reverse();
}

export function clearHistory(): void {
  history.clear();
  changed();
}

// ---------- Bookmarks ----------

export function getBookmarks(): Bookmark[] {
  return bookmarks;
}

export function isBookmarked(url: string): boolean {
  return bookmarks.some((b) => b.url === url);
}

export function addBookmark(bookmark: Bookmark): void {
  if (isBookmarked(bookmark.url)) return;
  bookmarks = [...bookmarks, bookmark];
  changed();
}

export function removeBookmark(url: string): void {
  bookmarks = bookmarks.filter((b) => b.url !== url);
  changed();
}

// ---------- Session & settings ----------

export function getSession(): Data['session'] {
  return sessionState;
}

export function setSession(urls: string[], active: number): void {
  sessionState = { urls, active };
  changed(false);
}

export function getBookmarksBar(): boolean {
  return bookmarksBar;
}

export function setBookmarksBar(visible: boolean): void {
  bookmarksBar = visible;
  changed();
}

export function getAdblock(): boolean {
  return adblock;
}

export function setAdblock(enabled: boolean): void {
  adblock = enabled;
  changed();
}

export function isAdblockPaused(site: string): boolean {
  return adblockPaused.has(site);
}

export function setAdblockPaused(site: string, paused: boolean): void {
  if (paused) adblockPaused.add(site);
  else adblockPaused.delete(site);
  changed();
}

// ---------- Address-bar suggestions ----------

function stripScheme(url: string): string {
  return url.replace(/^https?:\/\/(www\.)?/i, '').toLowerCase();
}

// Bookmarks and history entries containing every word of the query, best first:
// bookmarks, then frecency (visits, decayed by age). A URL starting with the query wins.
export function suggest(query: string, limit = 6): Suggestion[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/);
  const matches = (url: string, title: string) => {
    const text = (url + ' ' + title).toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const prefixBoost = (url: string) => (stripScheme(url).startsWith(q) ? 10 : 1);

  const scored = new Map<string, { s: Suggestion; score: number }>();
  for (const b of bookmarks) {
    if (matches(b.url, b.title)) {
      scored.set(b.url, { s: { kind: 'bookmark', url: b.url, title: b.title }, score: 1000 * prefixBoost(b.url) });
    }
  }
  const now = Date.now();
  for (const h of history.values()) {
    if (scored.has(h.url) || !matches(h.url, h.title)) continue;
    const ageDays = (now - h.lastVisit) / DAY_MS;
    const score = (h.visits / (1 + ageDays / 7)) * prefixBoost(h.url);
    scored.set(h.url, { s: { kind: 'history', url: h.url, title: h.title }, score });
  }
  return [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.s);
}
