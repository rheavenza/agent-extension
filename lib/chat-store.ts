import type { UIMessage } from 'ai';
import type { AgentMode } from './settings';

// Each chat is stored under its own key, with a small index for the History list. Before history
// existed there was a single 'chat:current' record that New overwrote; it is migrated on first load.
const LEGACY_KEY = 'chat:current';
const CURRENT_KEY = 'chat:currentId';
const INDEX_KEY = 'chat:index';
const chatKey = (id: string) => `chat:item:${id}`;

/** How many past chats History keeps. Older ones are deleted when a new one is saved. */
export const MAX_CHATS = 50;
const TITLE_MAX = 80;

export interface StoredChat {
  id: string;
  messages: UIMessage[];
  /** Mode the chat was held in, so reopening it switches back to the right tools. */
  mode?: AgentMode;
}

export interface ChatMeta {
  id: string;
  title: string;
  mode?: AgentMode;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

const fresh = (): StoredChat => ({ id: crypto.randomUUID(), messages: [] });

/** Title for the History list: the first user message, on one line and cut short. */
export function chatTitle(messages: UIMessage[]): string {
  const first = messages.find((m) => m.role === 'user');
  const text = first?.parts
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'Untitled chat';
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text;
}

export async function listChats(): Promise<ChatMeta[]> {
  const r = await chrome.storage.local.get(INDEX_KEY);
  const list = r[INDEX_KEY];
  return Array.isArray(list) ? (list as ChatMeta[]) : [];
}

async function writeIndex(list: ChatMeta[]): Promise<void> {
  await chrome.storage.local.set({ [INDEX_KEY]: list });
}

async function migrateLegacy(): Promise<string | undefined> {
  const r = await chrome.storage.local.get(LEGACY_KEY);
  const old = r[LEGACY_KEY] as StoredChat | undefined;
  if (!old) return undefined;
  if (old.id && old.messages?.length) await saveChat(old);
  await chrome.storage.local.remove(LEGACY_KEY);
  if (old.id) await chrome.storage.local.set({ [CURRENT_KEY]: old.id });
  return old.id;
}

export async function getChat(id: string): Promise<StoredChat | undefined> {
  const r = await chrome.storage.local.get(chatKey(id));
  const c = r[chatKey(id)] as StoredChat | undefined;
  return c?.id ? c : undefined;
}

/** The chat the side panel had open last (or a new empty one). */
export async function loadChat(): Promise<StoredChat> {
  const migrated = await migrateLegacy();
  const r = await chrome.storage.local.get(CURRENT_KEY);
  const id = (r[CURRENT_KEY] as string | undefined) ?? migrated;
  if (!id) return fresh();
  return (await getChat(id)) ?? { id, messages: [] };
}

/**
 * Save a chat and make it the current one. Empty chats are not written or listed, so pressing
 * New repeatedly doesn't fill History with blanks.
 */
export async function saveChat(chat: StoredChat): Promise<void> {
  await chrome.storage.local.set({ [CURRENT_KEY]: chat.id });
  if (!chat.messages.length) return;

  const now = new Date().toISOString();
  const list = await listChats();
  const prev = list.find((c) => c.id === chat.id);
  const meta: ChatMeta = {
    id: chat.id,
    title: chatTitle(chat.messages),
    mode: chat.mode ?? prev?.mode,
    createdAt: prev?.createdAt ?? now,
    // Re-saving an unchanged chat (e.g. just reopening it) shouldn't move it to the top.
    updatedAt: prev && prev.messageCount === chat.messages.length ? prev.updatedAt : now,
    messageCount: chat.messages.length,
  };
  const next = [meta, ...list.filter((c) => c.id !== chat.id)].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  const dropped = next.slice(MAX_CHATS);
  await chrome.storage.local.set({ [chatKey(chat.id)]: { ...chat, mode: meta.mode } });
  await writeIndex(next.slice(0, MAX_CHATS));
  if (dropped.length) await chrome.storage.local.remove(dropped.map((c) => chatKey(c.id)));
}

/** Start a new empty chat and make it current. The previous chat stays in History. */
export async function newChat(): Promise<StoredChat> {
  const c = fresh();
  await saveChat(c);
  return c;
}

/** Make a stored chat current and return it. */
export async function openChat(id: string): Promise<StoredChat | undefined> {
  const c = await getChat(id);
  if (c) await chrome.storage.local.set({ [CURRENT_KEY]: id });
  return c;
}

export async function deleteChat(id: string): Promise<void> {
  const list = await listChats();
  await writeIndex(list.filter((c) => c.id !== id));
  await chrome.storage.local.remove(chatKey(id));
}
