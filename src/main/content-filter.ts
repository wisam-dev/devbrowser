// Family-safe browsing: adult-site and stranger-chat blocking + enforced SafeSearch.
//
// Layers, so one failing doesn't open the gate:
//   1. DNS over HTTPS through CleanBrowsing's Adult Filter, which refuses to resolve adult
//      domains and maps Google/Bing/YouTube to their safe-search endpoints.
//   2. Bundled domain blocklists (adult, random/stranger chat) + hostname keywords,
//      checked on every request.
//   3. Search URLs are rewritten to force SafeSearch and YouTube gets Restricted Mode.
//   4. WebRTC (what browser P2P chat runs on) is off except on WEBRTC_ALLOWED_HOSTS:
//      tab-preload.ts removes RTCPeerConnection, camera/mic requests are denied here, and
//      main.ts sets a WebRTC policy that refuses direct UDP peer connections.
//
// The same request handler also runs the ad & tracker blocker (adblock.ts), since a session
// allows only one onBeforeRequest listener.

import { app, session, type WebContents } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import * as adblock from './adblock';

const SAFE_DNS = 'https://doh.cleanbrowsing.org/doh/adult-filter/';

export type BlockReason = 'adult' | 'chat';

const BLOCKED_KEYWORDS: Record<BlockReason, string[]> = {
  adult: [
    'porn', 'xxx', 'hentai', 'xvideo', 'xhamster', 'redtube', 'youporn', 'brazzers',
    'onlyfans', 'chaturbate', 'nsfw', 'camgirl', 'livejasmin', 'stripchat', 'bongacams',
  ],
  // Catches the endless Omegle clones. Keep these specific: short ones like "ometv" also
  // match innocent hosts ("hometv").
  chat: [
    'omegle', 'chatroulette', 'chatrandom', 'randomchat', 'strangerchat', 'talktostranger',
    'randomvideochat',
  ],
};

function loadList(file: string): Set<string> {
  return new Set(
    fs.readFileSync(path.join(app.getAppPath(), 'filters', file), 'utf8')
      .split('\n')
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line && !line.startsWith('#')),
  );
}

// Chat first: some chat sites are on both lists, and "stranger chat" is the clearer message.
const BLOCKED_DOMAINS: Record<BlockReason, Set<string>> = {
  chat: loadList('chat-domains.txt'),
  adult: loadList('adult-domains.txt'),
};

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

// True if host is domain or a subdomain of it.
function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

// Returns which blocklist the host is on, or null if it's allowed.
export function blockReason(hostname: string): BlockReason | null {
  const host = normalizeHost(hostname);
  const parts = host.split('.');
  for (const reason of Object.keys(BLOCKED_DOMAINS) as BlockReason[]) {
    if (BLOCKED_KEYWORDS[reason].some((k) => host.includes(k))) return reason;
    // Check the host and every parent domain: a.b.example.com, b.example.com, example.com
    for (let i = 0; i < parts.length - 1; i++) {
      if (BLOCKED_DOMAINS[reason].has(parts.slice(i).join('.'))) return reason;
    }
  }
  return null;
}

// Phrases people use to find stranger-chat sites. Matched in hostnames, page URLs and
// search queries (Google, YouTube, Bing, ...). Words may be joined by spaces, dashes,
// dots, underscores, "+" or nothing, so "random chat", "random-chat" and "randomchat" all
// match. A phrase only matches whole words ("some tv" isn't "ome tv"), except a trailing
// "*", which allows anything after it ("omegle*" also catches "omegleweb").
const CHAT_PHRASES = [
  'random chat', 'random video chat', 'random text chat', 'random cam',
  'chat with strangers?', 'talk to strangers?', 'meet strangers?', 'strangers? chat',
  'chat with random people', 'talk to random people', 'chat with random',
  'anonymous chat', 'anon chat', 'anonymous video chat',
  'omegle*', 'chat ?roulette', 'cam roulette', 'video roulette', 'dirty roulette',
  'chatrandom', 'ome tv', 'emerald chat', 'chathub', 'coomeet', 'shagle', 'camsurf',
  'chatspin', 'bazoocam', 'flingster', 'monkey app', 'azar live', 'holla app',
];

const SEP = '[\\s._+\\-]*';
const CHAT_PHRASE_RE = new RegExp(
  CHAT_PHRASES.map((phrase) => {
    const open = phrase.endsWith('*');
    const words = phrase.replace(/\*$/, '').split(' ').join(SEP);
    return `(?<![a-z0-9])${words}${open ? '' : '(?![a-z0-9])'}`;
  }).join('|'),
  'i',
);

// Lowercased, percent-decoded text of a URL's path, query and fragment.
function urlText(url: URL): string {
  const raw = (url.pathname + url.search + url.hash).replace(/\+/g, ' ');
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

// Returns the blocked chat phrase found in a URL's host, path or query, or null.
export function blockedPhrase(url: URL): string | null {
  const match = CHAT_PHRASE_RE.exec(url.hostname) ?? CHAT_PHRASE_RE.exec(urlText(url));
  return match ? match[0] : null;
}

export interface UrlBlock {
  reason: BlockReason;
  phrase?: string; // set when a phrase matched rather than the domain lists
}

// Full check for a page URL: blocklists by host, then chat phrases anywhere in the URL.
export function checkUrl(rawUrl: string): UrlBlock | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/^(https?|wss?):$/.test(url.protocol)) return null;
  const reason = blockReason(url.hostname);
  if (reason) return { reason };
  const phrase = blockedPhrase(url);
  return phrase ? { reason: 'chat', phrase } : null;
}

export function isBlockedHost(hostname: string): boolean {
  return blockReason(hostname) !== null;
}

// Sites allowed to use WebRTC (calls, screen sharing). Subdomains are included.
// Everything else gets no RTCPeerConnection and no camera/microphone.
export const WEBRTC_ALLOWED_HOSTS = [
  'meet.google.com',
  'zoom.us',
  'teams.microsoft.com',
  'discord.com',
  'app.slack.com',
  'localhost',
  '127.0.0.1',
];

export function isWebRtcAllowed(url: string | undefined): boolean {
  if (!url) return false;
  let host: string;
  try {
    host = normalizeHost(new URL(url).hostname);
  } catch {
    return false;
  }
  return WEBRTC_ALLOWED_HOSTS.some((domain) => hostMatches(host, domain));
}

// Returns a rewritten URL with SafeSearch forced on, or null if no change is needed.
function enforceSafeSearch(url: URL): string | null {
  const host = url.hostname;
  const params = url.searchParams;
  let key: string, value: string;
  if (/^(www\.)?google\.[a-z.]+$/.test(host) && /^\/(search|images|webhp)?$/.test(url.pathname)) {
    [key, value] = ['safe', 'active'];
  } else if (/(^|\.)bing\.com$/.test(host) && /^\/(search|images|videos)/.test(url.pathname)) {
    [key, value] = ['adlt', 'strict'];
  } else if (/(^|\.)duckduckgo\.com$/.test(host) && params.has('q')) {
    [key, value] = ['kp', '1'];
  } else if (/(^|\.)search\.yahoo\.com$/.test(host)) {
    [key, value] = ['vm', 'r'];
  } else {
    return null;
  }
  if (params.get(key) === value) return null;
  params.set(key, value);
  return url.toString();
}

export interface InstallOptions {
  // Fires for blocked main-frame page loads.
  onBlocked: (webContents: WebContents, url: string, block: UrlBlock) => void;
}

const PHRASE_CHECKED_TYPES = new Set(['mainFrame', 'subFrame', 'xhr']);

// Must be called after app 'ready'.
export function install({ onBlocked }: InstallOptions): void {
  app.configureHostResolver({
    secureDnsMode: 'secure',
    secureDnsServers: [SAFE_DNS],
  });

  const { webRequest } = session.defaultSession;

  webRequest.onBeforeRequest((details, callback) => {
    let url: URL;
    try {
      url = new URL(details.url);
    } catch {
      return callback({});
    }
    if (!/^(https?|wss?):$/.test(url.protocol)) return callback({});

    // Hosts are checked for every request. Phrases only for pages, frames and XHR/fetch
    // (which covers search suggestions), so an unrelated image or script whose URL
    // happens to contain a phrase doesn't break a page.
    const reason = blockReason(url.hostname);
    const phrase = !reason && PHRASE_CHECKED_TYPES.has(details.resourceType) ? blockedPhrase(url) : null;
    if (reason || phrase) {
      callback({ cancel: true });
      const wc = details.webContents;
      if (details.resourceType === 'mainFrame' && wc) {
        const block: UrlBlock = reason ? { reason } : { reason: 'chat', phrase: phrase! };
        setImmediate(() => onBlocked(wc, details.url, block));
      }
      return;
    }

    if (adblock.shouldBlock(details, url)) return callback({ cancel: true });

    // Both of these edit `url` in place, so a page can need one redirect for both.
    const stripped = details.resourceType === 'mainFrame' && adblock.stripTrackingParams(url) !== null;
    const safeUrl = enforceSafeSearch(url) ?? (stripped ? url.toString() : null);
    callback(safeUrl ? { redirectURL: safeUrl } : {});
  });

  webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders;
    if (/^https:\/\/(([\w-]+\.)*youtube\.com|youtube(i)?\.googleapis\.com|www\.youtube-nocookie\.com)\//.test(details.url)) {
      headers['YouTube-Restrict'] = 'Moderate';
    }
    callback({ requestHeaders: headers });
  });

  // Camera/microphone only for allowlisted sites, and only when the top-level page is
  // allowlisted too (so a blocked site can't embed an allowed one to get the camera).
  // Other permissions keep Electron's default of granting.
  const defaultSession = session.defaultSession;
  defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission !== 'media') return callback(true);
    callback(isWebRtcAllowed(details.requestingUrl) && isWebRtcAllowed(wc.getURL()));
  });
  defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    if (permission !== 'media') return true;
    return isWebRtcAllowed(requestingOrigin) && isWebRtcAllowed(wc?.getURL());
  });
}
