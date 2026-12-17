import {
  memoryExportSchema,
  memorySchema,
  mergeImported,
  upsertMemory,
  type Memory,
  type MemoryDraft,
  type MemoryExport,
} from './core';

const KEY = 'memories';

/**
 * Every read-modify-write goes through this queue, so two writes from the same page (a search
 * bumping use counts while a rating lands) can't overwrite each other.
 */
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

export async function loadMemories(): Promise<Memory[]> {
  const r = await chrome.storage.local.get(KEY);
  const raw = Array.isArray(r[KEY]) ? (r[KEY] as unknown[]) : [];
  // Drop anything malformed instead of failing the whole agent.
  return raw.flatMap((m) => {
    const p = memorySchema.safeParse(m);
    return p.success ? [p.data] : [];
  });
}

export async function saveMemories(memories: Memory[]): Promise<void> {
  await chrome.storage.local.set({ [KEY]: memories });
}

export function upsert(draft: MemoryDraft) {
  return exclusive(async () => {
    const res = upsertMemory(await loadMemories(), draft);
    await saveMemories(res.memories);
    return res;
  });
}

export async function updateMemory(id: string, patch: (m: Memory) => Memory): Promise<Memory | null> {
  return (await updateMemories([id], patch))[0] ?? null;
}

/** Patches several notes in one write. Returns the updated notes; unknown ids are skipped. */
export function updateMemories(ids: string[], patch: (m: Memory) => Memory): Promise<Memory[]> {
  return exclusive(async () => {
    const all = await loadMemories();
    const out: Memory[] = [];
    for (const id of new Set(ids)) {
      const i = all.findIndex((m) => m.id === id);
      if (i < 0) continue;
      all[i] = memorySchema.parse(patch(all[i]));
      out.push(all[i]);
    }
    if (out.length) await saveMemories(all);
    return out;
  });
}

export function deleteMemory(id: string): Promise<void> {
  return exclusive(async () => saveMemories((await loadMemories()).filter((m) => m.id !== id)));
}

export async function exportMemories(): Promise<MemoryExport> {
  return { version: 1, exportedAt: new Date().toISOString(), memories: await loadMemories() };
}

export function importMemories(json: unknown) {
  const parsed = memoryExportSchema.parse(json);
  return exclusive(async () => {
    const res = mergeImported(await loadMemories(), parsed.memories);
    await saveMemories(res.memories);
    return res;
  });
}

export function onMemoriesChanged(cb: () => void): () => void {
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === 'local' && changes[KEY]) cb();
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
