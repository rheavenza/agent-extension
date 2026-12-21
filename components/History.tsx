import { useEffect, useState } from 'react';
import { deleteChat, listChats, MAX_CHATS, type ChatMeta } from '@/lib/chat-store';
import { MODES } from '@/lib/modes';

function when(iso: string): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export default function History({
  currentId,
  onOpen,
  onBack,
  onDeletedCurrent,
}: {
  currentId: string;
  onOpen: (id: string) => void;
  onBack: () => void;
  onDeletedCurrent: () => void;
}) {
  const [chats, setChats] = useState<ChatMeta[] | null>(null);

  useEffect(() => {
    listChats().then(setChats).catch(() => setChats([]));
  }, []);

  const remove = async (c: ChatMeta) => {
    await deleteChat(c.id);
    setChats((list) => list?.filter((x) => x.id !== c.id) ?? null);
    if (c.id === currentId) onDeletedCurrent();
  };

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-2 border-b border-zinc-200 px-3 py-2 text-sm dark:border-zinc-800">
        <span className="font-medium">History</span>
        <span className="text-xs text-zinc-500">last {MAX_CHATS} chats</span>
        <button className="btn ml-auto" onClick={onBack}>
          Back
        </button>
      </header>
      <main className="flex-1 overflow-y-auto">
        {chats === null ? (
          <div className="p-3 text-sm text-zinc-500">Loading…</div>
        ) : chats.length === 0 ? (
          <div className="p-3 text-sm text-zinc-500">No past chats yet.</div>
        ) : (
          <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {chats.map((c) => (
              <li key={c.id} className="group flex items-start gap-2 px-3 py-2 hover:bg-zinc-50 dark:hover:bg-zinc-900">
                <button className="min-w-0 flex-1 text-left" onClick={() => onOpen(c.id)}>
                  <div className={`truncate text-sm ${c.id === currentId ? 'font-semibold' : ''}`} title={c.title}>
                    {c.title}
                  </div>
                  <div className="text-xs text-zinc-500">
                    {c.mode ? `${MODES[c.mode]?.label ?? c.mode} · ` : ''}
                    {when(c.updatedAt)}
                    {c.id === currentId ? ' · open now' : ''}
                  </div>
                </button>
                <button
                  className="shrink-0 rounded px-1 text-xs text-zinc-400 hover:text-red-600"
                  onClick={() => remove(c)}
                  title="Delete chat"
                  aria-label={`Delete ${c.title}`}
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
