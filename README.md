# DevBrowser

A small desktop browser for web developers, built with Electron and TypeScript. It has the tools you reach for while building sites — responsive viewports, DevTools, view source, screenshots, quick access to local dev servers — plus family-safe filtering and ad & tracker blocking that are always on.

## Features

**Browsing**
- Tabs you can drag to reorder, mute, duplicate and reopen after closing (⇧⌘T)
- Split view: two tabs side by side with a resizable divider (⌘\\ or ⌘-click a tab)
- Address bar with suggestions from your history and bookmarks, a security indicator, and search shortcuts (`mdn grid`, `npm react`, `gh electron`, `so cors`, `caniuse :has`, `yt …`, `w …`)
- Bookmarks and a bookmarks bar (⌘D, ⇧⌘B)
- Find in page (⌘F)
- Downloads straight to `~/Downloads`, with progress in the toolbar
- Your tabs are restored when you reopen the browser
- Light and dark themes that follow the system

**For developers**
- Type a port (`3000` or `:3000`) to open `localhost:3000`; self-signed certificates are accepted on local addresses only
- Responsive viewport presets: mobile 375, tablet 768, laptop 1280 (⇧⌘M)
- DevTools (⌥⌘I), view source with line numbers (⌥⌘U), Inspect Element from the right-click menu
- Document Picture-in-Picture (`documentPictureInPicture`) on localhost and the meeting apps listed below: an always-on-top window for the page
- Page screenshots saved to `~/Downloads` (⇧⌘S)
- Clear cache and site data from the Develop menu
- An optional Claude panel (⇧⌘K) that loads claude.ai in its own signed-in session, with a button to copy the current page's text into it

**Filtering (always on)**
- Adult sites are blocked by a bundled domain list, keyword checks, and DNS over HTTPS through CleanBrowsing's Adult Filter
- Random/stranger video-chat sites are blocked, and WebRTC is turned off except on a short allowlist of meeting apps (Google Meet, Zoom, Teams, Discord, Slack) and localhost
- SafeSearch is enforced on Google, Bing, DuckDuckGo and Yahoo, and YouTube runs in Restricted Mode
- Third-party ads and trackers are blocked by domain, and tracking parameters such as `utm_*`, `fbclid` and `gclid` are removed from page URLs. Use the shield in the address bar to see what was blocked or to turn blocking off for a site.

## Getting started

You need [Node.js](https://nodejs.org/) 20 or later.

```bash
git clone https://github.com/wisam-dev/devbrowser.git
cd devbrowser
npm install
npm start
```

`npm start` compiles the TypeScript and launches the app.

To build a distributable app (a `.dmg` and `.zip` on macOS) into `dist/`:

```bash
npm run build
```

DevBrowser is developed on macOS. The shortcuts below use ⌘; on Windows and Linux, use Ctrl.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| ⌘T / ⌘W | New tab / close tab |
| ⇧⌘T | Reopen closed tab |
| ⌘1 … ⌘9 | Switch to tab (⌘9 is the last tab) |
| ⇧⌘] / ⇧⌘[ | Next / previous tab |
| ⌘\\ | Split view |
| ⌘L | Focus the address bar |
| ⌘F, ⌘G, ⇧⌘G | Find, next match, previous match |
| ⌘D / ⇧⌘B | Bookmark page / show bookmarks bar |
| ⇧⌘C | Copy page URL |
| ⌘R / ⇧⌘R | Reload / reload ignoring cache |
| ⌘= / ⌘- / ⌘0 | Zoom in / out / reset |
| ⌥⌘I / ⌥⌘U | DevTools / view source |
| ⇧⌘M | Cycle responsive viewport |
| ⇧⌘S | Screenshot |
| ⇧⌘K | Claude panel |

## Project structure

```
src/
  main/          Electron main process
    main.ts            windows, tabs, split view, menus, shortcuts
    content-filter.ts  adult and chat-site blocking, SafeSearch, WebRTC rules
    adblock.ts         ad & tracker blocking, tracking-parameter removal
    store.ts           history, bookmarks, session and settings (JSON in the user data folder)
    downloads.ts       downloads list and menu
  preload/       preload scripts (the browser UI's API, and WebRTC removal for web pages)
  renderer/      the browser UI: tab strip, address bar, find bar, bookmarks bar, split view
  shared/ipc.ts  typed messages between the main process and the UI
  pages/         start page script
renderer/        UI HTML and CSS
pages/           start page HTML and CSS
filters/         bundled domain blocklists
```

Web pages run in sandboxed views with context isolation and no Node.js access. Only the browser's own UI can send commands to the main process.

## Blocklists and credits

- `filters/adult-domains.txt` comes from the [StevenBlack/hosts](https://github.com/StevenBlack/hosts) "porn-only" list (MIT).
- `filters/ad-domains.txt` comes from the [StevenBlack/hosts](https://github.com/StevenBlack/hosts) base ads and malware list (MIT), which combines several sources under their own licenses. See that project for details.
- `filters/chat-domains.txt` is maintained in this repository.
- DNS filtering uses [CleanBrowsing](https://cleanbrowsing.org/)'s public Adult Filter.

To refresh the ad list, convert the latest StevenBlack `hosts` file to one domain per line, as the header of `filters/ad-domains.txt` describes.

## Contributing

Issues and pull requests are welcome. Before opening a pull request, run:

```bash
npm run typecheck
```

## License

[MIT](LICENSE)
