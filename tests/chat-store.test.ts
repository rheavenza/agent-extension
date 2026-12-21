import { beforeEach, describe, expect, it } from 'vitest';
import {
  chatTitle,
  deleteChat,
  listChats,
  loadChat,
  MAX_CHATS,
  newChat,
  openChat,
  saveChat,
} from '../lib/chat-store';

let store: Record<string, unknown>;

beforeEach(() => {
  store = {};
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (k: string) => (k in store ? { [k]: structuredClone(store[k]) } : {}),
        set: async (o: Record<string, unknown>) => Object.assign(store, structuredClone(o)),
        remove: async (k: string | string[]) => {
          for (const x of Array.isArray(k) ? k : [k]) delete store[x];
        },
      },
    },
  };
});

const msg = (id: string, text: string, role: 'user' | 'assistant' = 'user') =>
  ({ id, role, parts: [{ type: 'text', text }] }) as any;

describe('chat store', () => {
  it('keeps the old chat in history when New is pressed', async () => {
    await saveChat({ id: 'a', messages: [msg('1', 'Investigate INC0012345')], mode: 'investigate' });
    const b = await newChat();
    expect((await loadChat()).id).toBe(b.id);
    const list = await listChats();
    expect(list.map((c) => c.id)).toEqual(['a']);
    expect(list[0]).toMatchObject({ title: 'Investigate INC0012345', mode: 'investigate', messageCount: 1 });
    expect((await openChat('a'))?.messages).toHaveLength(1);
    expect((await loadChat()).id).toBe('a');
  });

  it('does not list empty chats', async () => {
    await newChat();
    await newChat();
    expect(await listChats()).toEqual([]);
  });

  it('migrates the single chat saved by older versions', async () => {
    store['chat:current'] = { id: 'old', messages: [msg('1', 'hello')] };
    const c = await loadChat();
    expect(c.id).toBe('old');
    expect(c.messages).toHaveLength(1);
    expect(store['chat:current']).toBeUndefined();
    expect((await listChats()).map((x) => x.id)).toEqual(['old']);
  });

  it('puts the most recently changed chat first, but not one that was only reopened', async () => {
    await saveChat({ id: 'a', messages: [msg('1', 'first')] });
    await new Promise((r) => setTimeout(r, 5));
    await saveChat({ id: 'b', messages: [msg('1', 'second')] });
    await new Promise((r) => setTimeout(r, 5));
    await saveChat({ id: 'a', messages: [msg('1', 'first')] });
    expect((await listChats()).map((c) => c.id)).toEqual(['b', 'a']);
    await new Promise((r) => setTimeout(r, 5));
    await saveChat({ id: 'a', messages: [msg('1', 'first'), msg('2', 'reply', 'assistant')] });
    expect((await listChats()).map((c) => c.id)).toEqual(['a', 'b']);
  });

  it(`keeps only the last ${MAX_CHATS} chats and deletes the rest`, async () => {
    for (let i = 0; i < MAX_CHATS + 2; i++) {
      await saveChat({ id: `c${i}`, messages: [msg('1', `chat ${i}`)] });
      await new Promise((r) => setTimeout(r, 1));
    }
    const list = await listChats();
    expect(list).toHaveLength(MAX_CHATS);
    expect(list.some((c) => c.id === 'c0')).toBe(false);
    expect(store['chat:item:c0']).toBeUndefined();
    expect(store['chat:item:c1']).toBeUndefined();
    expect(store[`chat:item:c${MAX_CHATS + 1}`]).toBeDefined();
  });

  it('deletes a chat and its messages', async () => {
    await saveChat({ id: 'a', messages: [msg('1', 'x')] });
    await deleteChat('a');
    expect(await listChats()).toEqual([]);
    expect(await openChat('a')).toBeUndefined();
  });

  it('titles a chat from its first user message', () => {
    expect(chatTitle([msg('1', '  look   at\nthis ')])).toBe('look at this');
    expect(chatTitle([])).toBe('Untitled chat');
    expect(chatTitle([msg('1', 'x'.repeat(200))])).toHaveLength(80);
  });
});
