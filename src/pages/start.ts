// Start page: toggles the "Local servers" links between http and https.

const STORAGE_KEY = 'localServersHttps';

const toggle = document.getElementById('https-toggle') as HTMLInputElement;
const links = document.querySelectorAll<HTMLAnchorElement>('#local-servers a');

function readSetting(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function applyScheme(https: boolean) {
  const scheme = https ? 'https:' : 'http:';
  for (const link of links) {
    const url = new URL(link.href);
    url.protocol = scheme;
    link.href = url.toString();
  }
}

toggle.checked = readSetting();
applyScheme(toggle.checked);

toggle.addEventListener('change', () => {
  applyScheme(toggle.checked);
  try {
    localStorage.setItem(STORAGE_KEY, String(toggle.checked));
  } catch {
    // Not persisted; the toggle still works for this page.
  }
});

export {};
