// Find in page (⌘F). Results come back from main as "found-in-page" counts.

import type { BrowserApi } from '../shared/ipc';
import { $ } from './dom.js';

export function initFindBar(browser: BrowserApi) {
  const bar = $('findbar');
  const input = $<HTMLInputElement>('find-input');
  const count = $('find-count');

  function search(forward = true, newSession = true) {
    bar.classList.remove('no-match');
    if (!input.value) count.textContent = '';
    browser.find.find(input.value, forward, newSession);
  }

  function open() {
    bar.hidden = false;
    input.focus();
    input.select();
    if (input.value) search();
  }

  function close() {
    if (bar.hidden) return;
    bar.hidden = true;
    count.textContent = '';
    bar.classList.remove('no-match');
    browser.find.stop();
  }

  function step(forward: boolean) {
    if (bar.hidden || !input.value) open();
    else search(forward, false);
  }

  input.addEventListener('input', () => search());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      step(!e.shiftKey);
    } else if (e.key === 'Escape') {
      close();
    }
  });
  $('find-next').addEventListener('click', () => step(true));
  $('find-prev').addEventListener('click', () => step(false));
  $('find-close').addEventListener('click', close);

  browser.on('find-open', open);
  browser.on('find-close', close);
  browser.on('find-step', step);
  browser.on('find-result', ({ active, total }) => {
    if (!input.value) return;
    count.textContent = total ? `${active} of ${total}` : 'No results';
    bar.classList.toggle('no-match', total === 0);
  });
  browser.on('tab-activated', close);
}
