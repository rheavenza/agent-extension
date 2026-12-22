import { useEffect, useState } from 'react';
import type { AgentMode } from '@/lib/settings';
import { formatSize, MAX_TOTAL_CHARS, type WorkspaceFile } from '@/lib/workspace/core';
import { deleteFile, listFiles, onFilesChanged } from '@/lib/workspace/store';
import { saveUploads } from '@/lib/workspace/upload';

const SOURCES: Record<WorkspaceFile['source'], string> = {
  servicenow: 'ServiceNow',
  web: 'Web',
  upload: 'Added by you',
};

/** The agent's workspace: what is in it, with add and delete. */
export default function Files({ mode, onBack }: { mode: AgentMode; onBack: () => void }) {
  const [files, setFiles] = useState<WorkspaceFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () => {
      listFiles().then(setFiles).catch(() => setFiles([]));
    };
    load();
    return onFilesChanged(load); // the agent may save files while this is open
  }, []);

  const add = async (picked: File[]) => {
    const { errors } = await saveUploads(picked, mode);
    setError(errors.length ? errors.join('\n') : null);
  };

  const used = (files ?? []).reduce((n, f) => n + f.chars, 0);

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-2 border-b border-zinc-200 px-3 py-2 text-sm dark:border-zinc-800">
        <span className="font-medium">Files</span>
        <span className="truncate text-xs text-zinc-500">
          {formatSize(used)} of {formatSize(MAX_TOTAL_CHARS)}
        </span>
        <label className="btn ml-auto cursor-pointer focus-within:border-blue-500">
          Add
          <input
            type="file"
            multiple
            className="sr-only"
            aria-label="Add files"
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (picked.length) add(picked);
            }}
          />
        </label>
        <button className="btn" onClick={onBack}>
          Back
        </button>
      </header>
      {error && (
        <div role="alert" className="whitespace-pre-wrap break-words px-3 py-2 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      <main className="flex-1 overflow-y-auto">
        {files === null ? (
          <div className="p-3 text-sm text-zinc-500">Loading…</div>
        ) : files.length === 0 ? (
          <div className="p-3 text-sm text-zinc-500">
            No files yet. The agent can save files here from tickets and web links, and you can add your own: text, PDFs, images, Excel (.xlsx) and zips. They stay in
            this browser until you delete them; parts the agent opens are sent to your model provider.
          </div>
        ) : (
          <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {files.map((f) => (
              <li key={f.id} className="flex items-start gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm" title={f.name}>
                    {f.name}
                  </div>
                  <div className="truncate text-xs text-zinc-500" title={f.source === 'web' ? f.origin : undefined}>
                    {SOURCES[f.source]} · {f.note ? `${f.note.split(/[,;]/)[0]} · ` : ''}{formatSize(f.chars)} · {new Date(f.savedAt).toLocaleDateString()}
                  </div>
                </div>
                <button
                  className="shrink-0 rounded px-1 text-xs text-zinc-400 hover:text-red-600"
                  onClick={() => deleteFile(f.id)}
                  title="Delete file"
                  aria-label={`Delete ${f.name}`}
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
