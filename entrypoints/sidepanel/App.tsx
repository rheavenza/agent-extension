import { useEffect, useState } from 'react';
import Chat from '@/components/Chat';
import History from '@/components/History';
import { loadChat, newChat, openChat, type StoredChat } from '@/lib/chat-store';
import { loadSettings, onSettingsChanged, saveSettings, type Settings } from '@/lib/settings';

export default function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [chat, setChat] = useState<StoredChat | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    loadSettings().then(setSettings);
    loadChat().then(setChat);
    return onSettingsChanged(setSettings);
  }, []);

  if (!settings || !chat) return <div className="p-4 text-sm text-zinc-500">Loading…</div>;

  // Chat stays mounted (just hidden) while History is open, so going Back shows it exactly as it was.
  return (
    <>
      {showHistory && (
        <History
        currentId={chat.id}
        onBack={() => setShowHistory(false)}
        onOpen={async (id) => {
          const c = await openChat(id);
          if (c) {
            // Reopen in the mode it was held in, so its tools are available again.
            if (c.mode && c.mode !== settings.mode) await saveSettings({ ...settings, mode: c.mode });
            setChat(c);
          }
          setShowHistory(false);
        }}
        onDeletedCurrent={async () => setChat(await newChat())}
        />
      )}
      <div className={showHistory ? 'hidden' : 'h-full'}>
        <Chat
          key={chat.id}
          chat={chat}
          settings={settings}
          onNewChat={async () => setChat(await newChat())}
          onShowHistory={() => setShowHistory(true)}
        />
      </div>
    </>
  );
}
