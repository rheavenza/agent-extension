import { z } from 'zod';

/**
 * A playbook note the agent saved (with user approval) after an investigation.
 * Pure logic only: storage lives in ./store.ts so this file stays unit-testable.
 */
export const memorySchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(200),
  /** When this note applies, e.g. "category=Database, CI db-prod-*, error ORA-01017". */
  appliesTo: z.string().max(1000),
  keywords: z.array(z.string().max(80)).max(30),
  /** The fastest route: exact SPL, index/sourcetype, field mappings, order of steps. */
  fastRoute: z.string().max(6000),
  deadEnds: z.string().max(3000).default(''),
  rootCause: z.string().max(3000).default(''),
  resolution: z.string().max(3000).default(''),
  sourceTickets: z.array(z.string().max(40)).max(50).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  uses: z.number().int().min(0).default(0),
  successes: z.number().int().min(0).default(0),
});
export type Memory = z.infer<typeof memorySchema>;

export const memoryExportSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string().optional(),
  memories: z.array(memorySchema),
});
export type MemoryExport = z.infer<typeof memoryExportSchema>;

export interface MemoryDraft {
  id?: string;
  title: string;
  appliesTo: string;
  keywords: string[];
  fastRoute: string;
  deadEnds?: string;
  rootCause?: string;
  resolution?: string;
  sourceTicket?: string;
}

export const MAX_MEMORIES = 500;

const uniq = (xs: string[]) => [...new Map(xs.map((x) => [x.trim().toLowerCase(), x.trim()])).values()].filter(Boolean);

export function newMemoryId(): string {
  return `mem_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Insert or update a note. Updates the note with draft.id, or failing that one with the same title
 * (case-insensitive), so repeat investigations refine a single playbook instead of piling up duplicates.
 */
/**
 * Which stored note a save would overwrite: the one with draft.id, or failing that one with the same
 * title. The approval card uses this to tell the user a save replaces an existing note.
 * Returns -1 for a new note; throws for an id that doesn't exist.
 */
export function findUpsertTarget(all: Memory[], draft: Pick<MemoryDraft, 'id' | 'title'>): number {
  const idx = draft.id
    ? all.findIndex((m) => m.id === draft.id)
    : all.findIndex((m) => m.title.trim().toLowerCase() === String(draft.title ?? '').trim().toLowerCase());
  if (draft.id && idx < 0) throw new Error(`No memory with id ${draft.id}. Omit id to create a new note.`);
  return idx;
}

export function upsertMemory(
  all: Memory[],
  draft: MemoryDraft,
  now = new Date().toISOString(),
  genId = newMemoryId,
): { memories: Memory[]; memory: Memory; created: boolean } {
  const idx = findUpsertTarget(all, draft);

  const tickets = draft.sourceTicket ? [draft.sourceTicket.trim().toUpperCase()] : [];
  if (idx >= 0) {
    const prev = all[idx];
    const memory: Memory = {
      ...prev,
      title: draft.title,
      appliesTo: draft.appliesTo,
      keywords: uniq([...prev.keywords, ...draft.keywords]).slice(0, 30),
      fastRoute: draft.fastRoute,
      deadEnds: draft.deadEnds ?? prev.deadEnds,
      rootCause: draft.rootCause ?? prev.rootCause,
      resolution: draft.resolution ?? prev.resolution,
      sourceTickets: uniq([...prev.sourceTickets, ...tickets]).slice(-50),
      updatedAt: now,
    };
    const memories = [...all];
    memories[idx] = memorySchema.parse(memory);
    return { memories, memory: memories[idx], created: false };
  }

  if (all.length >= MAX_MEMORIES) throw new Error(`Memory is full (${MAX_MEMORIES} notes). Delete some in Settings → Memory.`);
  const memory = memorySchema.parse({
    id: genId(),
    title: draft.title,
    appliesTo: draft.appliesTo,
    keywords: uniq(draft.keywords).slice(0, 30),
    fastRoute: draft.fastRoute,
    deadEnds: draft.deadEnds ?? '',
    rootCause: draft.rootCause ?? '',
    resolution: draft.resolution ?? '',
    sourceTickets: tickets,
    createdAt: now,
    updatedAt: now,
    uses: 0,
    successes: 0,
  });
  return { memories: [...all, memory], memory, created: true };
}

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9_.:\-*]+/)
    .map((t) => t.replace(/^[.:\-]+|[.:\-]+$/g, ''))
    .filter((t) => t.length >= 2);
}

/** Simple keyword relevance: exact keyword hits count most, then title/appliesTo, then body text. */
export function searchMemories(all: Memory[], query: string, limit = 5): Array<{ memory: Memory; score: number }> {
  const terms = [...new Set(tokens(query))];
  if (!terms.length) return [];
  return all
    .map((m) => {
      const kw = new Set(m.keywords.flatMap((k) => tokens(k)));
      const head = `${m.title} ${m.appliesTo}`.toLowerCase();
      const body = `${m.fastRoute} ${m.rootCause} ${m.resolution} ${m.sourceTickets.join(' ')}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (kw.has(t)) score += 3;
        else if (head.includes(t)) score += 2;
        else if (body.includes(t)) score += 1;
      }
      if (score > 0) score += Math.log2(1 + m.successes) * 0.5;
      return { memory: m, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || b.memory.updatedAt.localeCompare(a.memory.updatedAt))
    .slice(0, limit);
}

/** One-line-per-note index placed in the system prompt so the agent knows what it already knows. */
export function renderMemoryIndex(all: Memory[], maxEntries = 60, maxChars = 8000): string {
  if (!all.length) return '';
  const sorted = [...all].sort(
    (a, b) => b.successes - a.successes || b.updatedAt.localeCompare(a.updatedAt),
  );
  const lines: string[] = [];
  let size = 0;
  for (const m of sorted.slice(0, maxEntries)) {
    const line = `- [${m.id}] ${m.title}. Applies to: ${m.appliesTo || '—'}. Keywords: ${m.keywords.join(', ') || '—'}${m.successes ? `. Helped ${m.successes}×` : ''}`;
    if (size + line.length > maxChars) break;
    lines.push(line);
    size += line.length + 1;
  }
  const hidden = all.length - lines.length;
  return lines.join('\n') + (hidden > 0 ? `\n- …and ${hidden} more (use search_memory)` : '');
}

/**
 * Merge imported notes: same id → keep whichever was updated last. New notes past MAX_MEMORIES are
 * skipped (and counted) rather than silently dropped.
 */
export function mergeImported(
  existing: Memory[],
  incoming: Memory[],
): { memories: Memory[]; added: number; updated: number; skipped: number } {
  const byId = new Map(existing.map((m) => [m.id, m]));
  const addedIds = new Set<string>();
  let updated = 0;
  let skipped = 0;
  for (const m of incoming) {
    const prev = byId.get(m.id);
    if (!prev) {
      if (byId.size >= MAX_MEMORIES) {
        skipped++;
        continue;
      }
      byId.set(m.id, m);
      addedIds.add(m.id);
    } else if (m.updatedAt > prev.updatedAt) {
      byId.set(m.id, m);
      // A note repeated within the same file is still one added note.
      if (!addedIds.has(m.id)) updated++;
    }
  }
  return { memories: [...byId.values()], added: addedIds.size, updated, skipped };
}
