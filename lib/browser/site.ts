/** Pure URL helpers for browser mode. */

export function originOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** The host-permission pattern that covers one origin, e.g. https://example.com/* */
export const originPattern = (origin: string) => `${origin}/*`;

const BLOCKED_HOSTS = new Set(['chrome.google.com', 'chromewebstore.google.com', 'microsoftedge.microsoft.com']);

/**
 * Why Chrome won't let an extension script this URL, or null if it can. Internal pages, other
 * extensions, local files and the extension stores are off limits.
 */
export function restrictedReason(url: string | undefined | null): string | null {
  if (!url) return 'This tab has no page loaded.';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `Not a web page: ${url}`;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return `Chrome doesn't let extensions act on ${u.protocol}// pages (${url}). Open a normal web page.`;
  }
  if (BLOCKED_HOSTS.has(u.hostname) && (u.hostname !== 'chrome.google.com' || u.pathname.startsWith('/webstore'))) {
    return `Chrome doesn't let extensions act on the extension store (${u.hostname}).`;
  }
  return null;
}

/**
 * Only plain http(s) URLs may be opened. A path (/x, ./x, ?q, #h) resolves against the current
 * page; a bare host gets https://.
 */
export function normalizeNavUrl(raw: string, base?: string): string {
  const t = raw.trim();
  const relative = /^[/.?#]/.test(t) && !t.startsWith('//');
  if (relative && !base) throw new Error(`Relative URL ${raw} needs a current page to resolve against.`);
  const withScheme = relative || /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t.replace(/^\/\//, '')}`;
  let u: URL;
  try {
    u = relative ? new URL(withScheme, base) : new URL(withScheme);
  } catch {
    throw new Error(`Not a valid URL: ${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Only http and https URLs can be opened (got ${u.protocol}).`);
  return u.href;
}
