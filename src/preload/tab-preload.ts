// Preload for web-page tabs: removes WebRTC peer connections from pages that aren't on the
// allowlist, so browser-based P2P chat can't connect. Runs in every frame
// (nodeIntegrationInSubFrames) and stays sandboxed, so no Node access is exposed.
//
// The allowlist comes from the main process via additionalArguments, since a sandboxed
// preload can't import local modules.
//
// It also provides documentPictureInPicture, which Electron exposes but can't open windows for.

import { contextBridge } from 'electron';

const ARG_PREFIX = '--webrtc-allow=';
const arg = process.argv.find((a) => a.startsWith(ARG_PREFIX));
const allowedHosts = arg ? arg.slice(ARG_PREFIX.length).split(',').filter(Boolean) : [];

function hostAllowed(host: string): boolean {
  return allowedHosts.some((a) => host === a || host.endsWith('.' + a));
}

// The frame and every frame above it must be allowlisted, so a blocked site can't borrow
// an allowed one (or vice versa) through an iframe. about:blank frames have no host of
// their own and inherit their parent's, which ancestorOrigins covers.
function webRtcAllowed(): boolean {
  // This tsconfig has no DOM lib (it also builds the main process).
  const loc = (globalThis as any).location as { hostname: string; ancestorOrigins?: ArrayLike<string> };
  const hosts: string[] = [];
  if (loc.hostname) hosts.push(loc.hostname);
  for (const origin of Array.from(loc.ancestorOrigins ?? [])) {
    try {
      hosts.push(new URL(origin).hostname);
    } catch {
      return false;
    }
  }
  return hosts.length > 0 && hosts.every(hostAllowed);
}

const WEBRTC_GLOBALS = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel'];

if (!webRtcAllowed()) {
  // Serialized and run in the page's own world before any page script.
  //
  // Electron runs this preload in every navigated frame (including srcdoc and data: ones),
  // but not in the empty about:blank document an iframe gets the moment script inserts it.
  // A page could reach a clean RTCPeerConnection there via frames[0], which can't be
  // intercepted. So after every DOM insertion, and on every frame load, all same-origin
  // child frames are swept: WebRTC is removed and these same hooks are installed inside
  // them, so frames nested in those frames are covered too.
  contextBridge.executeInMainWorld({
    args: [WEBRTC_GLOBALS],
    func: (keys: string[]) => {
      const root = globalThis as any;
      const PROTECTED = Symbol('webrtc-blocked'); // per realm: a navigated frame gets a new global

      // Anything that can put an <iframe> into a document.
      const METHODS: Record<string, string[]> = {
        Node: ['appendChild', 'insertBefore', 'replaceChild'],
        Element: ['append', 'prepend', 'before', 'after', 'replaceWith', 'replaceChildren',
          'insertAdjacentElement', 'insertAdjacentHTML', 'setHTMLUnsafe', 'moveBefore'],
        CharacterData: ['before', 'after', 'replaceWith'],
        DocumentType: ['before', 'after', 'replaceWith'],
        Document: ['append', 'prepend', 'replaceChildren', 'write', 'writeln', 'execCommand'],
        ShadowRoot: ['setHTMLUnsafe'],
        Range: ['insertNode', 'surroundContents'],
      };
      const SETTERS: Record<string, string[]> = {
        Element: ['innerHTML', 'outerHTML'],
        ShadowRoot: ['innerHTML'],
        Document: ['body'],
      };

      function sweep(w: any) {
        let count = 0;
        try {
          count = w.length;
        } catch {
          return;
        }
        for (let i = 0; i < count; i++) {
          let child: any;
          try {
            child = w[i];
          } catch {
            continue;
          }
          protect(child); // no-op for cross-origin frames, which have their own preload
          sweep(child); // but a cross-origin frame may hold same-origin ones
        }
      }

      function afterInsert<T>(run: () => T): T {
        try {
          return run();
        } finally {
          sweep(root);
        }
      }

      function protect(w: any) {
        try {
          if (w[PROTECTED]) return;
          w[PROTECTED] = true;
        } catch {
          return; // cross-origin
        }
        for (const k of keys) {
          try {
            delete w[k];
          } catch {
            // ignore
          }
        }
        for (const [ctorName, names] of Object.entries(METHODS)) {
          const proto = w[ctorName]?.prototype;
          for (const name of names) {
            const desc = proto && Object.getOwnPropertyDescriptor(proto, name);
            if (typeof desc?.value !== 'function') continue;
            const original = desc.value;
            Object.defineProperty(proto, name, {
              ...desc,
              value: function (this: unknown, ...args: unknown[]) {
                return afterInsert(() => original.apply(this, args));
              },
            });
          }
        }
        for (const [ctorName, names] of Object.entries(SETTERS)) {
          const proto = w[ctorName]?.prototype;
          for (const name of names) {
            const desc = proto && Object.getOwnPropertyDescriptor(proto, name);
            if (!desc?.set) continue;
            const set = desc.set;
            Object.defineProperty(proto, name, {
              ...desc,
              set(this: unknown, value: unknown) {
                afterInsert(() => set.call(this, value));
              },
            });
          }
        }
        // Reading an iframe's window or document is another way in.
        for (const ctorName of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
          const proto = w[ctorName]?.prototype;
          for (const prop of ['contentWindow', 'contentDocument']) {
            const desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
            if (!desc?.get) continue;
            const get = desc.get;
            Object.defineProperty(proto, prop, {
              ...desc,
              get(this: unknown) {
                const value = get.call(this);
                if (value) protect(prop === 'contentWindow' ? value : value.defaultView);
                return value;
              },
            });
          }
        }
        // Catches a frame re-navigated to about:blank. An iframe's load event never reaches
        // window (Chromium leaves window out of its path), but a capturing listener on the
        // document sees it, and registered here it runs before any page listener.
        try {
          w.document.addEventListener('load', () => sweep(root), true);
        } catch {
          // ignore
        }
      }

      protect(root);
    },
  });
}

// Allowlisted pages get a working documentPictureInPicture, built on a popup that main.ts keeps
// on top. Elsewhere it's removed, since a popup would hand the page a clean RTCPeerConnection,
// and pages that check for it first then don't offer a button that can't work.
const PIP_FRAME_PREFIX = 'devbrowser-pip-'; // must match main.ts

contextBridge.executeInMainWorld({
  args: [webRtcAllowed(), PIP_FRAME_PREFIX],
  func: (allowed: boolean, prefix: string) => {
    const root = globalThis as any;
    if (!('documentPictureInPicture' in root)) return; // not a secure page
    delete root.documentPictureInPicture;
    if (!allowed || root.top !== root) return;

    const openWindow = root.open.bind(root);
    const fail = (message: string, name: string) => new root.DOMException(message, name);
    let current: any = null;
    let count = 0;

    class DocumentPictureInPicture extends root.EventTarget {
      onenter: ((event: unknown) => void) | null = null;

      get window() {
        return current && !current.closed ? current : null;
      }

      async requestWindow({ width = 0, height = 0 }: { width?: number; height?: number } = {}) {
        if (!root.navigator.userActivation.isActive) {
          throw fail('Document PiP requires user activation', 'NotAllowedError');
        }
        if (!width !== !height) throw new RangeError('Give both width and height, or neither');
        this.window?.close(); // only one at a time
        const size = `width=${Math.round(width) || 320},height=${Math.round(height) || 240}`;
        const opened = openWindow('about:blank', `${prefix}${++count}`, `popup,${size}`);
        if (!opened) throw fail('The window could not be opened', 'InvalidStateError');
        current = opened;
        const event = Object.assign(new root.Event('enter'), { window: opened });
        this.dispatchEvent(event);
        this.onenter?.(event);
        return opened;
      }
    }

    Object.defineProperty(root, 'documentPictureInPicture', {
      value: new DocumentPictureInPicture(),
      configurable: true,
      enumerable: true,
    });
  },
});
