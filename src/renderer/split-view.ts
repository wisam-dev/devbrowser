// Split view: two tabs side by side. Main places the web views; this draws what sits around
// them: a strip above each pane (the focused one highlighted), the drag handle between them,
// and the markers on the paired tabs in the tab strip.

import type { BrowserApi, SplitState } from '../shared/ipc';
import { $, place } from './dom.js';

export function initSplitView(browser: BrowserApi) {
  const ui = $('split-ui');
  const bars = [...ui.querySelectorAll<HTMLElement>('.pane-bar')];
  const divider = $('split-divider');
  const button = $<HTMLButtonElement>('split');
  let state: SplitState = { pair: null, panes: [], active: -1 };
  let dragging = false;
  let pendingRatio: number | null = null;

  function markTabs() {
    for (const el of document.querySelectorAll<HTMLElement>('#tabs .tab')) {
      const id = Number(el.dataset.id);
      const side = state.pair ? state.pair.indexOf(id) : -1;
      el.classList.toggle('split', side !== -1);
      el.classList.toggle('split-left', side === 0);
      el.classList.toggle('split-right', side === 1);
    }
  }

  function render() {
    markTabs();
    const showing = state.panes.length === 2;
    button.classList.toggle('on', showing);
    button.title = showing ? 'Exit split view (⌘\\)' : 'Split view (⌘\\)';
    ui.hidden = !showing;
    if (!showing) return;
    const [a, b] = state.panes;
    state.panes.forEach((p, i) => {
      place(bars[i], { left: p.x, top: p.y, width: p.width, height: 3 });
      bars[i].classList.toggle('active', i === state.active);
    });
    place(divider, { left: a.x + a.width, top: a.y, width: b.x - (a.x + a.width), height: a.height });
  }

  browser.on('split-state', (s) => {
    state = s;
    render();
  });
  // New tab elements need their markers too.
  browser.on('tab-created', () => queueMicrotask(markTabs));

  button.addEventListener('click', () => browser.split.toggle());

  // Dragging the handle. Mouse events keep coming to the element that got the mousedown,
  // even while the pointer is over a web view.
  divider.addEventListener('pointerdown', (e) => {
    if (state.panes.length !== 2) return;
    dragging = true;
    divider.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
  });
  divider.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const [a, b] = state.panes;
    const gap = b.x - (a.x + a.width);
    const usable = b.x + b.width - a.x - gap;
    if (usable <= 0) return;
    const ratio = (e.clientX - a.x - gap / 2) / usable;
    if (pendingRatio === null) {
      requestAnimationFrame(() => {
        if (pendingRatio !== null) browser.split.setRatio(pendingRatio);
        pendingRatio = null;
      });
    }
    pendingRatio = ratio;
  });
  const endDrag = () => {
    dragging = false;
    document.body.classList.remove('resizing');
  };
  divider.addEventListener('pointerup', endDrag);
  divider.addEventListener('pointercancel', endDrag);
  divider.addEventListener('dblclick', () => browser.split.setRatio(0.5));
}
