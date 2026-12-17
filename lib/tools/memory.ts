import { tool } from 'ai';
import { z } from 'zod';
import { searchMemories } from '../memory/core';
import { loadMemories, updateMemories, updateMemory, upsert } from '../memory/store';

export function buildMemoryTools() {
  return {
    search_memory: tool({
      description:
        'Search your saved investigation playbooks (notes from past incidents the user approved). Query with ticket indicators: category, CI/host, app, error codes/messages, assignment group. Returns the full matching notes with their fast route.',
      inputSchema: z.object({
        query: z.string().min(2).describe('Space-separated terms, e.g. "ORA-01017 db-prod-03 login failure database"'),
        limit: z.number().int().min(1).max(10).optional().describe('Default 3'),
      }),
      execute: async ({ query, limit = 3 }) => {
        const hits = searchMemories(await loadMemories(), query, limit);
        if (hits.length) await updateMemories(hits.map((h) => h.memory.id), (m) => ({ ...m, uses: m.uses + 1 }));
        return hits.map(({ memory: m, score }) => ({
          id: m.id,
          score: Math.round(score * 10) / 10,
          title: m.title,
          appliesTo: m.appliesTo,
          keywords: m.keywords,
          fastRoute: m.fastRoute,
          deadEnds: m.deadEnds,
          rootCause: m.rootCause,
          resolution: m.resolution,
          sourceTickets: m.sourceTickets,
          helped: m.successes,
          updatedAt: m.updatedAt,
        }));
      },
    }),

    save_memory: tool({
      description:
        'Save (or update) a reusable playbook note for this kind of incident so future sessions solve it faster. The user must approve. ' +
        'Write it as guidance for a future you: generalize (patterns, not one-off values) and be specific where it matters (exact index, sourcetype, field mappings, working SPL with placeholders like <host>). ' +
        'To refine an existing note pass its id; otherwise omit id. Never include secrets, passwords, tokens or personal data.',
      inputSchema: z.object({
        id: z.string().optional().describe('Existing note id to update (from the memory index or search_memory)'),
        title: z.string().min(3).max(200).describe('Kind of incident, e.g. "Oracle login failures on db-prod-*"'),
        appliesTo: z.string().max(1000).describe('How to recognise this kind of ticket: category, CI pattern, error text, assignment group'),
        keywords: z.array(z.string().max(80)).min(1).max(30).describe('Terms that should find this note: error codes, CI/host patterns, apps, symptoms'),
        fastRoute: z
          .string()
          .min(10)
          .max(6000)
          .describe('Numbered steps of the fastest route: which index/sourcetype, field mappings, the SPL that found the answer (with placeholders), what to look for'),
        deadEnds: z.string().max(3000).optional().describe('What was tried and did not help, so it can be skipped next time'),
        rootCause: z.string().max(3000).optional(),
        resolution: z.string().max(3000).optional(),
        sourceTicket: z.string().max(40).optional().describe('Ticket number this was learned from'),
      }),
      execute: async (draft) => {
        const { memory, created } = await upsert(draft);
        return { ok: true, created, id: memory.id, title: memory.title };
      },
    }),

    rate_memory: tool({
      description:
        'Record whether a saved note actually helped in this investigation, after you used it. This ranks reliable playbooks first in future sessions.',
      inputSchema: z.object({
        id: z.string(),
        helped: z.boolean(),
      }),
      execute: async ({ id, helped }) => {
        const m = await updateMemory(id, (x) => (helped ? { ...x, successes: x.successes + 1 } : x));
        if (!m) throw new Error(`No memory with id ${id}`);
        return { ok: true, id, helped: m.successes };
      },
    }),
  };
}
