export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

// Sets CSS pixel properties through the CSSOM (inline style attributes are blocked by the CSP).
export function place(el: HTMLElement, box: Partial<Record<'left' | 'top' | 'width' | 'height', number>>) {
  for (const [key, value] of Object.entries(box)) el.style.setProperty(key, `${value}px`);
}

// "https://www.example.com/path" -> "example.com/path"
export function displayUrl(url: string): string {
  return url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
}
