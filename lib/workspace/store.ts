import {
  formatSize,
  MAX_FILE_CHARS,
  MAX_FILES,
  MAX_TOTAL_CHARS,
  tooLargeMessage,
  type WorkspaceFile,
} from './core';

// The list and each file's text have separate keys, so listing never loads the texts.
const INDEX_KEY = 'file:index';
const textKey = (id: string) => `file:text:${id}`;

/**
 * Every change to the list runs under one lock. It is a browser lock, not a queue in this page,
 * because each browser window has its own side panel and they share the workspace.
 */
const exclusive = <T>(fn: () => Promise<T>): Promise<T> => navigator.locks.request('workspace-files', fn) as Promise<T>;

/** Newest first. */
export async function listFiles(): Promise<WorkspaceFile[]> {
  const r = await chrome.storage.local.get(INDEX_KEY);
  return Array.isArray(r[INDEX_KEY]) ? (r[INDEX_KEY] as WorkspaceFile[]) : [];
}

export async function getFile(id: string): Promise<WorkspaceFile | undefined> {
  return (await listFiles()).find((f) => f.id === id);
}

/** A file's stored content: its text, or an image's base64. */
export async function readFileText(id: string): Promise<string> {
  const r = await chrome.storage.local.get(textKey(id));
  if (typeof r[textKey(id)] !== 'string') throw new Error(`No file ${id} in the workspace. Call workspace_files.`);
  return r[textKey(id)] as string;
}

export type NewFile = Omit<WorkspaceFile, 'id' | 'chars' | 'savedAt'>;

/**
 * Saves files, all or none. One from the same place (same attachment or URL) is replaced and keeps
 * its id. Nothing is deleted to make room: a full workspace is an error the user resolves.
 */
export function saveFiles(items: Array<{ file: NewFile; text: string }>): Promise<{ files: WorkspaceFile[]; replaced: string[] }> {
  return exclusive(async () => {
    let list = await listFiles();
    const texts: Record<string, string> = {};
    const files: WorkspaceFile[] = [];
    const replaced: string[] = [];
    for (const { file, text } of items) {
      if (text.length > MAX_FILE_CHARS) throw new Error(tooLargeMessage(file.name));
      const prev = file.origin ? list.find((f) => f.source === file.source && f.origin === file.origin) : undefined;
      const saved: WorkspaceFile = {
        ...file,
        id: prev?.id ?? `f_${crypto.randomUUID().slice(0, 8)}`,
        chars: text.length,
        savedAt: new Date().toISOString(),
      };
      if (prev) replaced.push(prev.id);
      files.push(saved);
      texts[textKey(saved.id)] = text;
      list = [saved, ...list.filter((f) => f !== prev)];
    }
    if (list.length > MAX_FILES || list.reduce((n, f) => n + f.chars, 0) > MAX_TOTAL_CHARS) {
      throw new Error(
        `The workspace is full (${MAX_FILES} files or ${formatSize(MAX_TOTAL_CHARS)}). Ask the user to delete files they no longer need under Files.`,
      );
    }
    await chrome.storage.local.set({ ...texts, [INDEX_KEY]: list });
    return { files, replaced };
  });
}

export function deleteFile(id: string): Promise<void> {
  return exclusive(async () => {
    await chrome.storage.local.set({ [INDEX_KEY]: (await listFiles()).filter((f) => f.id !== id) });
    await chrome.storage.local.remove(textKey(id));
  });
}

export function onFilesChanged(cb: () => void): () => void {
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === 'local' && changes[INDEX_KEY]) cb();
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
