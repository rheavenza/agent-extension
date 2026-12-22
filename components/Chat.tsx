import { useChat } from '@ai-sdk/react';
import { lastAssistantMessageIsCompleteWithApprovalResponses, type UIMessage } from 'ai';
import { useEffect, useMemo, useRef, useState } from 'react';
import { LocalAgentTransport } from '@/lib/agent/agent';
import { canResume, prepareResume } from '@/lib/agent/resume';
import { saveChat, type StoredChat } from '@/lib/chat-store';
import { MODE_IDS, MODES, modeInfo } from '@/lib/modes';
import { PROVIDER_LABELS, saveSettings, type AgentMode, type ProviderId, type Settings } from '@/lib/settings';
import { formatSize, type WorkspaceFile } from '@/lib/workspace/core';
import { attachedText, saveUploads } from '@/lib/workspace/upload';
import { formatBuildDetails, formatBuildLabel } from '@/lib/build-info';
import ErrorBoundary from './ErrorBoundary';
import Message from './Message';

export const SUMMARIZE_PROMPT = MODES.investigate.summarizePrompt;

export default function Chat({
  chat,
  settings,
  onNewChat,
  onShowHistory,
  onShowFiles,
}: {
  chat: StoredChat;
  settings: Settings;
  onNewChat: () => void;
  onShowHistory?: () => void;
  onShowFiles?: () => void;
}) {
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const transport = useMemo(() => new LocalAgentTransport(() => settingsRef.current), []);

  const { messages, setMessages, sendMessage, status, stop, error, regenerate, addToolApprovalResponse, clearError } =
    useChat({
      id: chat.id,
      messages: chat.messages,
      transport,
      sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
    });

  const busy = status === 'submitted' || status === 'streaming';

  // A turn that ended without any assistant text (stopped by the user, cut off, or an empty final
  // step) leaves the user with nothing. Offer a one-click follow-up that asks for a report.
  const last = messages[messages.length - 1];
  const lastAssistantHasText =
    last?.role === 'assistant' && last.parts.some((p) => p.type === 'text' && p.text.trim().length > 0);
  const awaitingApproval =
    last?.role === 'assistant' &&
    last.parts.some((p) => 'state' in p && (p as { state?: string }).state === 'approval-requested');
  const showSummarize = !busy && !!last && last.role === 'assistant' && !lastAssistantHasText && !awaitingApproval;

  // Save the conversation whenever a turn settles.
  useEffect(() => {
    if (!busy) saveChat({ id: chat.id, messages: messages as UIMessage[], mode: settingsRef.current.mode ?? 'investigate' }).catch(console.error);
  }, [busy, messages, chat.id]);

  const bottomRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Block body on purpose: newer Chrome returns a Promise from scrollIntoView(), and React
    // would treat any returned value as the effect's cleanup and crash calling it.
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messages]);

  // After an error, Retry continues the same turn from what it already gathered (half-finished tool
  // calls are marked interrupted); Start over drops the turn's reply and runs it again from scratch.
  const resumable = !!error && !busy && canResume(messages as UIMessage[]);
  const retry = () => {
    if (busy) return;
    if (!canResume(messages as UIMessage[])) {
      regenerate();
      return;
    }
    setMessages(prepareResume(messages as UIMessage[]) as typeof messages);
    sendMessage();
  };

  const [input, setInput] = useState('');
  // Files attached to the message being written. They are already in the workspace; the message
  // tells the agent their ids.
  const [attached, setAttached] = useState<WorkspaceFile[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const attach = async (files: File[]) => {
    setAttaching(true);
    const { saved, errors } = await saveUploads(files, settingsRef.current.mode ?? 'investigate');
    setAttached((a) => [...a, ...saved]);
    setAttachError(errors.length ? errors.join('\n') : null);
    setAttaching(false);
  };

  const canSend = !attaching && (!!input.trim() || attached.length > 0);
  const submit = (text = input) => {
    const t = attachedText(text, attached);
    if (!t || busy || attaching) return;
    clearError();
    sendMessage({ text: t });
    setInput('');
    setAttached([]);
    setAttachError(null);
  };

  const p = settings.providers[settings.provider];
  const mode = modeInfo(settings.mode);
  const needsKey = !p.apiKey && settings.provider !== 'nim';

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-2 border-b border-zinc-200 px-3 py-2 text-sm dark:border-zinc-800">
        <select
          className="rounded border border-zinc-300 bg-transparent px-1 py-0.5 text-xs font-medium dark:border-zinc-700"
          value={settings.mode ?? 'investigate'}
          onChange={(e) => saveSettings({ ...settings, mode: e.target.value as AgentMode })}
          disabled={busy}
          title="Mode"
          aria-label="Mode"
        >
          {MODE_IDS.map((id) => (
            <option key={id} value={id} className="bg-white dark:bg-zinc-900">
              {MODES[id].label}
            </option>
          ))}
        </select>
        <select
          className="rounded border border-zinc-300 bg-transparent px-1 py-0.5 text-xs dark:border-zinc-700"
          value={settings.provider}
          onChange={(e) => saveSettings({ ...settings, provider: e.target.value as ProviderId })}
          title="Provider"
        >
          {(Object.keys(PROVIDER_LABELS) as ProviderId[]).map((id) => (
            <option key={id} value={id} className="bg-white dark:bg-zinc-900">
              {PROVIDER_LABELS[id]}
            </option>
          ))}
        </select>
        <span className="truncate text-xs text-zinc-500" title={p.model}>
          {p.model}
        </span>
        <div className="ml-auto flex gap-1">
          {onShowHistory && (
            <button className="btn" onClick={onShowHistory} disabled={busy} title="Past chats">
              History
            </button>
          )}
          <button className="btn" onClick={onNewChat} disabled={busy} title="New chat">
            New
          </button>
          <button
            className="btn"
            onClick={() => chrome.runtime.openOptionsPage()}
            title={`Settings (${formatBuildDetails()})`}
          >
            Settings
          </button>
        </div>
      </header>

      <main className="flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {needsKey && (
          <div className="rounded border border-amber-400 bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            No API key set for {PROVIDER_LABELS[settings.provider]}.{' '}
            <button className="underline" onClick={() => chrome.runtime.openOptionsPage()}>
              Open Settings
            </button>
          </div>
        )}
        {messages.length === 0 && (
          <div className="space-y-2 pt-6 text-sm">
            <p className="text-zinc-500">{mode.intro}</p>
            {mode.suggestions.map((s) => (
              <button
                key={s}
                className="block w-full rounded border border-zinc-200 px-3 py-2 text-left hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900"
                onClick={() => submit(s)}
              >
                {s}
              </button>
            ))}
          </div>
        )}
        {messages.map((m) => (
          <ErrorBoundary key={m.id} inline>
            <Message message={m as UIMessage} onApproval={addToolApprovalResponse} />
          </ErrorBoundary>
        ))}
        {status === 'submitted' && <div className="text-xs text-zinc-500">Thinking…</div>}
        {showSummarize && (
          <div className="rounded border border-amber-400 bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            The agent stopped without writing a {settings.mode === 'browser' ? 'summary' : 'report'}.{' '}
            <button className="underline" onClick={() => submit(mode.summarizePrompt)}>
              {settings.mode === 'browser' ? 'Summarize what you did' : 'Summarize what you found'}
            </button>
          </div>
        )}
        {error && (
          <div className="rounded border border-red-400 bg-red-50 p-2 text-xs text-red-900 dark:bg-red-950 dark:text-red-200">
            <div className="font-medium">Error</div>
            <div className="whitespace-pre-wrap break-words">{error.message}</div>
            <div className="mt-1 flex items-center gap-3">
              <button
                className="underline"
                onClick={retry}
                title={resumable ? 'Continue from where it stopped, keeping the results so far' : 'Send again'}
              >
                Retry
              </button>
              {resumable && (
                <button
                  className="underline opacity-75"
                  onClick={() => regenerate()}
                  title="Discard this reply and run the request again from the start"
                >
                  Start over
                </button>
              )}
            </div>
            {resumable && <div className="mt-1 opacity-75">Retry keeps the steps and results so far.</div>}
          </div>
        )}
        <div ref={bottomRef} />
      </main>

      <form
        className="border-t border-zinc-200 p-2 dark:border-zinc-800"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {attached.length > 0 && (
          <ul className="mb-1 flex flex-wrap gap-1" aria-label="Attached files">
            {attached.map((f) => (
              <li key={f.id} className="flex max-w-full items-center gap-1 rounded bg-zinc-100 px-1.5 py-0.5 text-xs dark:bg-zinc-800">
                <span className="truncate" title={f.name}>
                  {f.name}
                </span>
                <span className="shrink-0 text-zinc-500">{formatSize(f.chars)}</span>
                <button
                  type="button"
                  className="shrink-0 text-zinc-500 hover:text-red-600"
                  onClick={() => setAttached((a) => a.filter((x) => x.id !== f.id))}
                  title="Remove from this message (the file stays under Files)"
                  aria-label={`Remove ${f.name}`}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {attachError && (
          <div role="alert" className="mb-1 whitespace-pre-wrap break-words text-xs text-red-700 dark:text-red-300">
            {attachError}
          </div>
        )}
        <textarea
          className="w-full resize-none rounded border border-zinc-300 bg-transparent p-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700"
          rows={3}
          placeholder={mode.placeholder}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="mt-1 flex items-center justify-end gap-2">
          <span
            className="mr-auto select-text truncate text-[11px] text-zinc-400"
            title={formatBuildDetails()}
            data-testid="build-version"
          >
            {formatBuildLabel()}
          </span>
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            aria-label="Attach files"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = ''; // so picking the same file again fires a change
              if (files.length) attach(files);
            }}
          />
          <button
            type="button"
            className="btn"
            onClick={() => fileRef.current?.click()}
            disabled={attaching}
            title="Attach files (text, PDF, images, Excel, zip)"
          >
            {attaching ? 'Attaching…' : 'Attach'}
          </button>
          {onShowFiles && (
            <button type="button" className="btn" onClick={onShowFiles} title="Files in the agent's workspace">
              Files
            </button>
          )}
          {busy ? (
            <button type="button" className="btn btn-danger" onClick={() => stop()}>
              Stop
            </button>
          ) : (
            <button type="submit" className="btn btn-primary" disabled={!canSend}>
              Send
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
