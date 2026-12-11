// Ad & tracker blocking.
//   - Third-party requests to domains on filters/ad-domains.txt (StevenBlack/hosts base list)
//     are cancelled. Pages themselves are never blocked, and neither are requests to the
//     site you're on, so visiting a listed site directly still works.
//   - Tracking parameters (utm_*, fbclid, gclid, ...) are stripped from page URLs.
//   - Can be turned off everywhere, or paused for single sites (stored in store.ts).
//
// Hooked into content-filter.ts, since a session allows only one onBeforeRequest listener.

import { app, type OnBeforeRequestListenerDetails } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

// Common trackers the hosts list leaves out because blocking them breaks some sites when
// visited directly. Only ever blocked as third parties here, so that's safe.
const EXTRA_DOMAINS = ['connect.facebook.net', 'pixel.facebook.com', 'analytics.tiktok.com', 'bat.bing.com'];

const TRACKING_PARAMS = [
  /^utm_/i, /^fbclid$/i, /^gclid$/i, /^gclsrc$/i, /^dclid$/i, /^gbraid$/i, /^wbraid$/i,
  /^msclkid$/i, /^mc_eid$/i, /^mc_cid$/i, /^yclid$/i, /^_hsenc$/i, /^_hsmi$/i,
  /^igshid$/i, /^twclid$/i, /^ttclid$/i, /^li_fat_id$/i, /^oly_(anon|enc)_id$/i, /^vero_id$/i,
];

// Second-level labels under which registrations happen one level deeper ("bbc.co.uk").
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

let domains: Set<string> | null = null;

function blocklist(): Set<string> {
  if (!domains) {
    domains = new Set(EXTRA_DOMAINS);
    const text = fs.readFileSync(path.join(app.getAppPath(), 'filters', 'ad-domains.txt'), 'utf8');
    for (const line of text.split('\n')) {
      const d = line.trim();
      if (d && !d.startsWith('#')) domains.add(d);
    }
  }
  return domains;
}

// Approximate registrable domain: "a.b.example.co.uk" -> "example.co.uk".
export function siteOf(hostname: string): string {
  const parts = hostname.toLowerCase().replace(/\.$/, '').split('.');
  if (parts.length <= 2 || /^\d+$/.test(parts.at(-1)!)) return parts.join('.');
  const take = parts.at(-1)!.length === 2 && SECOND_LEVEL.has(parts.at(-2)!) ? 3 : 2;
  return parts.slice(-take).join('.');
}

export function isListed(hostname: string): boolean {
  const list = blocklist();
  const parts = hostname.toLowerCase().replace(/\.$/, '').split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    if (list.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}

export interface Settings {
  enabled(): boolean;
  pausedOn(site: string): boolean; // site = siteOf(hostname)
}

let settings: Settings = { enabled: () => true, pausedOn: () => false };
let onBlocked: (webContentsId: number) => void = () => {};

export function configure(s: Settings, blocked: (webContentsId: number) => void): void {
  settings = s;
  onBlocked = blocked;
  blocklist(); // load now rather than on the first request
}

// The site of the top-level page a request belongs to, or null if unknown.
function pageSite(details: OnBeforeRequestListenerDetails): string | null {
  const page = details.webContents?.getURL() || details.referrer;
  try {
    const host = new URL(page).hostname;
    return host ? siteOf(host) : null;
  } catch {
    return null;
  }
}

// True if the request should be cancelled.
export function shouldBlock(details: OnBeforeRequestListenerDetails, url: URL): boolean {
  if (details.resourceType === 'mainFrame' || !settings.enabled()) return false;
  if (!isListed(url.hostname)) return false;
  const site = pageSite(details);
  if (site && (site === siteOf(url.hostname) || settings.pausedOn(site))) return false;
  if (details.webContents) onBlocked(details.webContents.id);
  return true;
}

// Returns the URL without tracking parameters, or null if there were none.
export function stripTrackingParams(url: URL): string | null {
  if (!settings.enabled()) return null;
  const params = url.searchParams;
  const remove = [...params.keys()].filter((k) => TRACKING_PARAMS.some((re) => re.test(k)));
  if (!remove.length || settings.pausedOn(siteOf(url.hostname))) return null;
  for (const k of new Set(remove)) params.delete(k);
  return url.toString();
}
