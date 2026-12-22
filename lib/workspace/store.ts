import {
  cleanName,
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

export async function readFileText(id: string): Promise<string> {
  const r = await chrome.storage.local.get(textKey(id));
  if (typeof r[textKey(id)] !== 'string') throw new Error(`No file ${id} in the workspace. Call workspace_files.`);
  return r[textKey(id)] as string;
}

export type NewFile = Omit<WorkspaceFile, 'id' | 'chars' | 'savedAt'>;

/**
 * Saves a file. One from the same place (same attachment or URL) is replaced and keeps its id.
 * Nothing is deleted to make room: a full workspace is an error the user resolves.
 */
export function saveFile(file: NewFile, text: string): Promise<{ file: WorkspaceFile; replaced: boolean }> {
  const name = cleanName(file.name);
  return exclusive(async () => {
    if (text.length > MAX_FILE_CHARS) throw new Error(tooLargeMessage(name));
    const list = await listFiles();
    const prev = file.origin ? list.find((f) => f.source === file.source && f.origin === file.origin) : undefined;
    const others = list.filter((f) => f !== prev);
    if (others.length >= MAX_FILES || others.reduce((n, f) => n + f.chars, text.length) > MAX_TOTAL_CHARS) {
      throw new Error(
        `The workspace is full (${MAX_FILES} files or ${formatSize(MAX_TOTAL_CHARS)}). Ask the user to delete files they no longer need under Files.`,
      );
    }
    const saved: WorkspaceFile = {
      ...file,
      name,
      id: prev?.id ?? `f_${crypto.randomUUID().slice(0, 8)}`,
      chars: text.length,
      savedAt: new Date().toISOString(),
    };
    await chrome.storage.local.set({ [textKey(saved.id)]: text, [INDEX_KEY]: [saved, ...others] });
    return { file: saved, replaced: !!prev };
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
