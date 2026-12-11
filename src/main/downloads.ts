// Downloads go straight to ~/Downloads (no save dialog) and are listed in a toolbar menu.

import { app, session, shell, type DownloadItem, type MenuItemConstructorOptions } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { DownloadsSummary } from '../shared/ipc';

type State = 'progressing' | 'completed' | 'cancelled' | 'interrupted';

interface Entry {
  item: DownloadItem;
  file: string;
  state: State;
}

const MAX_LISTED = 15;
const entries: Entry[] = []; // newest first
let notify: (summary: DownloadsSummary) => void = () => {};

// "file.zip" -> "file (1).zip" while the name is taken.
function uniquePath(file: string): string {
  const { dir, name, ext } = path.parse(file);
  let candidate = file;
  for (let i = 1; fs.existsSync(candidate); i++) candidate = path.join(dir, `${name} (${i})${ext}`);
  return candidate;
}

export function summary(): DownloadsSummary {
  const active = entries.filter((e) => e.state === 'progressing');
  const total = active.reduce((sum, e) => sum + e.item.getTotalBytes(), 0);
  const received = active.reduce((sum, e) => sum + e.item.getReceivedBytes(), 0);
  return {
    total: entries.length,
    active: active.length,
    progress: active.length && total > 0 ? Math.min(received / total, 1) : null,
  };
}

function changed() {
  notify(summary());
}

// Must be called after app 'ready'.
export function install(onChange: (summary: DownloadsSummary) => void): void {
  notify = onChange;
  session.defaultSession.on('will-download', (_e, item) => {
    const file = uniquePath(path.join(app.getPath('downloads'), item.getFilename()));
    item.setSavePath(file);
    const entry: Entry = { item, file, state: 'progressing' };
    entries.unshift(entry);
    entries.length = Math.min(entries.length, MAX_LISTED);
    item.on('updated', (_ev, state) => {
      entry.state = state === 'interrupted' ? 'interrupted' : 'progressing';
      changed();
    });
    item.once('done', (_ev, state) => {
      entry.state = state;
      if (state === 'completed' && process.platform === 'darwin') app.dock?.downloadFinished(file);
      changed();
    });
    changed();
  });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < units.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

function describe(e: Entry): string {
  const name = path.basename(e.file);
  switch (e.state) {
    case 'completed':
      return `${name} — ${formatBytes(e.item.getTotalBytes() || e.item.getReceivedBytes())}`;
    case 'cancelled':
      return `${name} — cancelled`;
    case 'interrupted':
      return `${name} — failed`;
    default: {
      const total = e.item.getTotalBytes();
      const got = e.item.getReceivedBytes();
      return total > 0
        ? `${name} — ${Math.floor((got / total) * 100)}% of ${formatBytes(total)}`
        : `${name} — ${formatBytes(got)}`;
    }
  }
}

export function menuTemplate(): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = entries.length
    ? entries.map((e): MenuItemConstructorOptions => {
      if (e.state === 'progressing') {
        return {
          label: describe(e),
          submenu: [
            e.item.isPaused()
              ? { label: 'Resume', click: () => e.item.resume() }
              : { label: 'Pause', click: () => e.item.pause() },
            { label: 'Cancel', click: () => e.item.cancel() },
          ],
        };
      }
      return {
        label: describe(e),
        enabled: e.state === 'completed',
        click: () => shell.showItemInFolder(e.file),
      };
    })
    : [{ label: 'No downloads', enabled: false }];

  items.push(
    { type: 'separator' },
    { label: 'Open Downloads Folder', click: () => void shell.openPath(app.getPath('downloads')) },
    {
      label: 'Clear Finished',
      enabled: entries.some((e) => e.state !== 'progressing'),
      click: () => {
        for (let i = entries.length - 1; i >= 0; i--) if (entries[i].state !== 'progressing') entries.splice(i, 1);
        changed();
      },
    },
  );
  return items;
}
