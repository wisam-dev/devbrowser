import type { BrowserApi } from '../shared/ipc';
import { $ } from './dom.js';

const NOTICE_MS = 4000;

// Header bar for the Claude panel. claude.ai itself is a separate view placed under it by main.
export function initClaudePanel(browser: BrowserApi) {
  const panel = $('claude-panel');
  const toggleBtn = $<HTMLButtonElement>('claude-toggle');
  const notice = $('claude-notice');
  let noticeTimer: number | undefined;

  toggleBtn.addEventListener('click', () => browser.claude.toggle());
  $('claude-copy-page').addEventListener('click', () => browser.claude.copyPage());
  $('claude-close').addEventListener('click', () => browser.claude.close());

  browser.on('claude-state', ({ open }) => {
    panel.hidden = !open;
    toggleBtn.classList.toggle('on', open);
  });

  browser.on('claude-notice', (text) => {
    notice.textContent = text;
    clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => (notice.textContent = ''), NOTICE_MS);
  });
}
