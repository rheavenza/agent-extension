import { originOf, originPattern } from '../browser/site';
import { cleanName, formatSize, MAX_RAW_BYTES } from './core';

/** File name from Content-Disposition (filename* first), else from the URL. */
export function fileNameFrom(disposition: string | null, url: string): string {
  const ext = /filename\*\s*=\s*(?:UTF-8|ISO-8859-1)?'[^']*'([^;]+)/i.exec(disposition ?? '')?.[1];
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition ?? '');
  const raw = ext?.trim() ?? plain?.[1] ?? plain?.[2] ?? new URL(url).pathname.split('/').pop() ?? '';
  try {
    return cleanName(decodeURIComponent(raw));
  } catch {
    return cleanName(raw);
  }
}

const tooLarge = (name: string) => new Error(`${name} is larger than ${formatSize(MAX_RAW_BYTES)}, the most one file can be.`);

/** Reads a body, giving up as soon as it passes the limit instead of buffering all of it. */
async function readCapped(res: Response, name: string): Promise<Uint8Array> {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_RAW_BYTES) throw tooLarge(name);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_RAW_BYTES) {
      await reader.cancel();
      throw tooLarge(name);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * Fetches a file with the user's session. It runs in the extension page, where a granted host
 * permission lifts CORS and sends the site's cookies; the caller's approval asks for that grant.
 */
export async function downloadFile(url: string, signal?: AbortSignal) {
  const origin = originOf(url)!;
  if (!(await chrome.permissions.contains({ origins: [originPattern(origin)] }))) {
    throw new Error(`The extension has no access to ${origin}, so it can't download from it.`);
  }
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'include', signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(
      `The download from ${origin} failed (${(e as Error).message}). The link may redirect to another site the extension has no access to.`,
    );
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`The download failed: HTTP ${res.status}.`);
  }
  const type = res.headers.get('content-type') ?? '';
  const disposition = res.headers.get('content-disposition');
  const name = fileNameFrom(disposition, res.url || url);
  // A web page where a file was expected is usually a login or error page.
  if (/^text\/html|^application\/xhtml/i.test(type) && !/^\s*attachment/i.test(disposition ?? '') && !/\.x?html?$/i.test(name)) {
    await res.body?.cancel();
    throw new Error(
      'That address returned a web page, not a file (it may be a login, preview or error page). Open it with browser_navigate and look for the real download link, or use read_page_text to read it.',
    );
  }
  return { name, contentType: type, bytes: await readCapped(res, name) };
}
