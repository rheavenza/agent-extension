import { ToolLoopAgent, stepCountIs } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSystemPrompt } from '../lib/agent/system-prompt';
import { mergeImported, renderMemoryIndex, searchMemories, upsertMemory, type Memory } from '../lib/memory/core';
import { loadMemories } from '../lib/memory/store';
import { DEFAULT_SETTINGS } from '../lib/settings';
import { buildTools, toolApproval } from '../lib/tools';

const T = '2026-11-19T10:00:00.000Z';
let n = 0;
const gen = () => `mem_${++n}`;

const oracle = {
  title: 'Oracle login failures on db-prod-*',
  appliesTo: 'category Database, CI db-prod-*, error ORA-01017',
  keywords: ['ORA-01017', 'db-prod', 'oracle', 'login'],
  fastRoute: '1. index=db_oracle sourcetype=oracle:alert host=<ci> "ORA-01017" | stats count by user',
  sourceTicket: 'inc0012345',
};

describe('upsertMemory', () => {
  it('creates, then refines the same note by title instead of duplicating', () => {
    const a = upsertMemory([], oracle, T, gen);
    expect(a.created).toBe(true);
    expect(a.memory.sourceTickets).toEqual(['INC0012345']);
    const b = upsertMemory(a.memories, { ...oracle, title: 'oracle LOGIN failures on db-prod-*', keywords: ['locked account'], sourceTicket: 'INC0099999' }, T, gen);
    expect(b.created).toBe(false);
    expect(b.memories).toHaveLength(1);
    expect(b.memory.keywords).toEqual(['ORA-01017', 'db-prod', 'oracle', 'login', 'locked account']);
    expect(b.memory.sourceTickets).toEqual(['INC0012345', 'INC0099999']);
  });

  it('updates by id and rejects unknown ids', () => {
    const a = upsertMemory([], oracle, T, gen);
    const b = upsertMemory(a.memories, { ...oracle, id: a.memory.id, title: 'Renamed', fastRoute: 'new route here' }, T, gen);
    expect(b.memories).toHaveLength(1);
    expect(b.memory.title).toBe('Renamed');
    expect(() => upsertMemory(a.memories, { ...oracle, id: 'mem_nope' })).toThrow(/No memory/);
  });
});

describe('searchMemories / index', () => {
  const mk = (over: Partial<Memory>): Memory => ({
    ...upsertMemory([], { ...oracle, ...over } as never, T, gen).memory,
    ...over,
  });
  const all = [
    mk({ title: 'Oracle login failures', keywords: ['ORA-01017', 'oracle'] }),
    mk({ title: 'Payment API 502s', appliesTo: 'app payments-api, nginx', keywords: ['502', 'payments-api'], fastRoute: 'index=web sourcetype=nginx status=502' }),
  ];

  it('ranks by keyword, then head, then body', () => {
    expect(searchMemories(all, 'ORA-01017 timeout')[0].memory.title).toBe('Oracle login failures');
    expect(searchMemories(all, 'payments-api 502 errors')[0].memory.title).toBe('Payment API 502s');
    expect(searchMemories(all, 'nginx')[0].memory.title).toBe('Payment API 502s');
    expect(searchMemories(all, 'kubernetes')).toEqual([]);
    expect(searchMemories(all, '')).toEqual([]);
  });

  it('renders a compact index, most helpful first', () => {
    const idx = renderMemoryIndex([all[0], { ...all[1], successes: 4 }]);
    const lines = idx.split('\n');
    expect(lines[0]).toContain('Payment API 502s');
    expect(lines[0]).toContain('Helped 4×');
    expect(renderMemoryIndex([])).toBe('');
    expect(renderMemoryIndex(all, 1)).toContain('and 1 more');
  });

  it('puts the index into the system prompt only when enabled', () => {
    const on = buildSystemPrompt('', undefined, { enabled: true, autoOffer: true, index: '- [mem_1] Oracle' });
    expect(on).toContain('# Memory');
    expect(on).toContain('[mem_1] Oracle');
    expect(on).toContain('call save_memory once');
    expect(buildSystemPrompt('', undefined, { enabled: true, autoOffer: false, index: '' })).toContain('Only call save_memory when the user asks');
    expect(buildSystemPrompt('', undefined, { enabled: false, autoOffer: true, index: 'x' })).not.toContain('# Memory');
  });

  it('merges imports, keeping the newer copy', () => {
    const older = { ...all[0], title: 'old' };
    const newer = { ...all[0], title: 'new', updatedAt: '2027-01-01T00:00:00.000Z' };
    const r = mergeImported([older], [newer, all[1]]);
    expect(r).toMatchObject({ added: 1, updated: 1 });
    expect(r.memories.find((m) => m.id === all[0].id)?.title).toBe('new');
  });
});

describe('memory tools in the agent loop', () => {
  let store: Record<string, unknown>;
  beforeEach(() => {
    store = {};
    (globalThis as any).chrome = {
      storage: {
        local: {
          get: async (k: string) => ({ [k]: store[k] }),
          set: async (o: Record<string, unknown>) => void Object.assign(store, o),
        },
      },
    };
  });

  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  const calling = (toolName: string, input: unknown) => {
    let c = 0;
    return new MockLanguageModelV4({
      doGenerate: async () =>
        (++c === 1
          ? { content: [{ type: 'tool-call', toolCallId: 'c1', toolName, input: JSON.stringify(input) }], finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage, warnings: [] }
          : { content: [{ type: 'text', text: 'ok' }], finishReason: { unified: 'stop', raw: 'end_turn' }, usage, warnings: [] }) as never,
    });
  };
  const agent = (m: MockLanguageModelV4) =>
    new ToolLoopAgent({ model: m, tools: buildTools(DEFAULT_SETTINGS), toolApproval, stopWhen: stepCountIs(4) });

  it('save_memory waits for approval and writes nothing before it', async () => {
    const r = await agent(calling('save_memory', oracle)).generate({ prompt: 'x' });
    expect(r.steps.flatMap((s) => s.content).filter((c) => c.type === 'tool-approval-request')).toHaveLength(1);
    expect(await loadMemories()).toEqual([]);
  });

  it('search_memory and rate_memory run without approval against stored notes', async () => {
    const { memories, memory } = upsertMemory([], oracle, T, gen);
    store.memories = memories;
    const r = await agent(calling('search_memory', { query: 'ORA-01017 db-prod-03' })).generate({ prompt: 'x' });
    const res = r.steps[0].content.find((c) => c.type === 'tool-result') as any;
    expect(res.output[0].id).toBe(memory.id);
    expect((await loadMemories())[0].uses).toBe(1);

    await agent(calling('rate_memory', { id: memory.id, helped: true })).generate({ prompt: 'x' });
    expect((await loadMemories())[0].successes).toBe(1);
  });
});
