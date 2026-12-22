/**
 * Pure logic for the file workspace: names, limits, text detection, reading and searching.
 * Storage lives in ./store.ts, so this file stays unit-testable.
 */
import { isTextAttachment } from '../servicenow/related';
import type { AgentMode } from '../settings';

export type FileSource = 'servicenow' | 'web' | 'upload';

export interface WorkspaceFile {
  id: string;
  name: string;
  contentType: string;
  /** Length of the stored text in characters, which is also what the limits count. */
  chars: number;
  source: FileSource;
  /** Where it came from: a URL, or the attachment's sys_id. Saving the same origin again replaces the file. */
  origin?: string;
  /** Mode it was saved in. Files from investigate mode need approval to open in browser mode. */
  mode: AgentMode;
  savedAt: string;
}

export const MAX_FILE_CHARS = 10_000_000;
export const MAX_TOTAL_CHARS = 100_000_000;
export const MAX_FILES = 200;

export const formatSize = (n: number) =>
  n < 1000 ? `${n} B` : n < 1_000_000 ? `${Math.round(n / 1000)} KB` : `${(n / 1_000_000).toFixed(1)} MB`;

export const tooLargeMessage = (name: string) =>
  `${name} is larger than the ${formatSize(MAX_FILE_CHARS)} limit for one workspace file.`;

/** A file name that is safe to show and to quote in a prompt: no paths, control characters or brackets. */
export function cleanName(raw: string | undefined | null): string {
  const base = (raw ?? '').split(/[/\\]/).pop() ?? '';
  const t = base
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069<>[\]"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return 'untitled.txt';
  if (t.length <= 120) return t;
  const ext = /\.[A-Za-z0-9]{1,10}$/.exec(t)?.[0] ?? '';
  return t.slice(0, 119 - ext.length) + '…' + ext;
}

export const notTextMessage = (name: string) =>
  `${name} is not a text file. The workspace keeps text files only (logs, txt, JSON, CSV, XML, ...); PDFs, images, Office files and archives can't be opened yet.`;

/**
 * Decodes a file's bytes as text, or throws a readable error if it is binary. A BOM wins over the
 * declared charset; unknown charsets fall back to UTF-8.
 */
export function decodeText(bytes: Uint8Array, name: string, contentType = ''): string {
  const bom =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  const declared = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1];
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(bom ?? declared ?? 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  const text = decoder.decode(bytes);
  const head = text.slice(0, 8000);
  if (head.includes('\0') || head.startsWith('%PDF-')) throw new Error(notTextMessage(name));
  // A log with a few bad bytes is still text. Unless the type or extension says text, many are not.
  const bad = head.split('\ufffd').length - 1;
  if (bad > head.length * (isTextAttachment(contentType, name) ? 0.3 : 0.02)) throw new Error(notTextMessage(name));
  return text;
}

/**
 * Part of a file. From `offset`, a page of up to maxChars with next_offset to continue. Without it,
 * the whole file, or the start and end of a long one: logs usually end with the failure.
 */
export function readPart(text: string, o: { maxChars: number; offset?: number }) {
  if (o.offset != null) {
    if (o.offset >= text.length && text.length) throw new Error(`offset is past the end of the file (${text.length} characters).`);
    const end = Math.min(text.length, o.offset + o.maxChars);
    return { text: text.slice(o.offset, end), offset: o.offset, ...(end < text.length ? { next_offset: end } : {}) };
  }
  if (text.length <= o.maxChars) return { text };
  const head = Math.floor(o.maxChars / 3);
  const tailStart = text.length - (o.maxChars - head);
  return {
    text: `${text.slice(0, head)}\n…[${tailStart - head} characters skipped]…\n${text.slice(tailStart)}`,
    truncated: true,
    note: `Start and end only. Pass offset (from ${head}) to page through the middle, or use workspace_search.`,
  };
}

export interface Match {
  line: number;
  /** Character position of the match, to pass to workspace_read. */
  offset: number;
  text: string;
}

const SNIPPET = 400;

/**
 * Lines containing any of the terms (case-insensitive). A very long line, such as minified JSON, is
 * cut to the part around the match. `total` counts every matching line, also past the limit.
 */
export function searchText(text: string, terms: string[], limit: number): { matches: Match[]; total: number } {
  const wanted = terms.map((t) => t.toLowerCase()).filter(Boolean);
  const matches: Match[] = [];
  let total = 0;
  let start = 0;
  for (let line = 1; start <= text.length; line++) {
    const nl = text.indexOf('\n', start);
    const end = nl < 0 ? text.length : nl;
    const raw = text.slice(start, end);
    const low = raw.toLowerCase();
    let at = -1;
    for (const t of wanted) {
      const i = low.indexOf(t);
      if (i >= 0 && (at < 0 || i < at)) at = i;
    }
    if (at >= 0) {
      total++;
      if (matches.length < limit) {
        const from = raw.length <= SNIPPET ? 0 : Math.max(0, at - SNIPPET / 4);
        const cut = raw.slice(from, from + SNIPPET).replace(/\r$/, '');
        matches.push({
          line,
          offset: start + at,
          text: `${from > 0 ? '…' : ''}${cut}${from + SNIPPET < raw.length ? '…' : ''}`,
        });
      }
    }
    if (nl < 0) break;
    start = nl + 1;
  }
  return { matches, total };
}
