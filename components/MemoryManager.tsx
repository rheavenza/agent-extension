import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { searchMemories, type Memory } from '@/lib/memory/core';
import {
  deleteMemory,
  exportMemories,
  importMemories,
  loadMemories,
  onMemoriesChanged,
  updateMemory,
} from '@/lib/memory/store';

type EditableField = 'title' | 'appliesTo' | 'fastRoute' | 'deadEnds' | 'rootCause' | 'resolution';
const FIELDS: Array<[EditableField, string, number]> = [
  ['title', 'Title', 1],
  ['appliesTo', 'Applies to', 2],
  ['fastRoute', 'Fast route', 8],
  ['deadEnds', 'Dead ends', 3],
  ['rootCause', 'Root cause', 3],
  ['resolution', 'Resolution', 3],
];

function MemoryItem({ m }: { m: Memory }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(m);
  const [kw, setKw] = useState(m.keywords.join(', '));
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!editing) {
      setDraft(m);
      setKw(m.keywords.join(', '));
    }
  }, [m, editing]);

  const save = async () => {
    try {
      await updateMemory(m.id, (x) => ({
        ...x,
        ...draft,
        keywords: kw.split(',').map((k) => k.trim()).filter(Boolean),
        updatedAt: new Date().toISOString(),
      }));
      setErr(null);
      setEditing(false);
    } catch (e) {
      // e.g. an empty title or a field over its length limit: keep the edit open so nothing is lost.
      setErr(e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (e as Error).message);
    }
  };

  return (
    <details className="rounded border border-zinc-200 dark:border-zinc-800">
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm">
        <span className="font-medium">{m.title}</span>
        <span className="text-xs text-zinc-500">
          helped {m.successes}× · used {m.uses}× · {m.updatedAt.slice(0, 10)}
        </span>
      </summary>
      <div className="space-y-2 border-t border-zinc-200 p-3 text-sm dark:border-zinc-800">
        {editing ? (
          <>
            {FIELDS.map(([f, label, rows]) => (
              <label key={f} className="block space-y-0.5">
                <span className="text-xs text-zinc-500">{label}</span>
                {rows === 1 ? (
                  <input className="field" value={draft[f]} onChange={(e) => setDraft({ ...draft, [f]: e.target.value })} />
                ) : (
                  <textarea
                    className="field font-mono text-xs"
                    rows={rows}
                    value={draft[f]}
                    onChange={(e) => setDraft({ ...draft, [f]: e.target.value })}
                  />
                )}
              </label>
            ))}
            <label className="block space-y-0.5">
              <span className="text-xs text-zinc-500">Keywords (comma-separated)</span>
              <input className="field" value={kw} onChange={(e) => setKw(e.target.value)} />
            </label>
            {err && <div className="text-xs text-red-700 dark:text-red-300">Not saved: {err}</div>}
            <div className="flex gap-2">
              <button className="btn btn-primary" onClick={save}>
                Save
              </button>
              <button
                className="btn"
                onClick={() => {
                  setErr(null);
                  setEditing(false);
                }}
              >
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            {FIELDS.slice(1).map(([f, label]) =>
              m[f] ? (
                <div key={f}>
                  <div className="text-xs text-zinc-500">{label}</div>
                  <div className="whitespace-pre-wrap break-words">{m[f]}</div>
                </div>
              ) : null,
            )}
            <div className="text-xs text-zinc-500">
              Keywords: {m.keywords.join(', ') || '—'} · Learned from: {m.sourceTickets.join(', ') || '—'} · id {m.id}
            </div>
            <div className="flex gap-2">
              <button className="btn" onClick={() => setEditing(true)}>
                Edit
              </button>
              <button
                className="btn btn-danger"
                onClick={() => {
                  if (confirm(`Delete "${m.title}"?`)) deleteMemory(m.id);
                }}
              >
                Delete
              </button>
            </div>
          </>
        )}
      </div>
    </details>
  );
}

export default function MemoryManager() {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    const refresh = () => loadMemories().then(setMemories);
    refresh();
    return onMemoriesChanged(refresh);
  }, []);

  const shown = useMemo(() => {
    if (!q.trim()) return [...memories].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return searchMemories(memories, q, 100).map((r) => r.memory);
  }, [memories, q]);

  const doExport = async () => {
    const data = await exportMemories();
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `agent-memory-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const doImport = async (file: File) => {
    try {
      const r = await importMemories(JSON.parse(await file.text()));
      setMsg(`Imported: ${r.added} added, ${r.updated} updated${r.skipped ? `, ${r.skipped} skipped because memory is full` : ''}.`);
    } catch (e) {
      setMsg(`Import failed: ${(e as Error).message}`);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-zinc-500">
        Playbook notes the agent saved after investigations, with your approval. They're loaded into every new session so
        it can take the fast route for familiar incidents. They're stored only in this browser profile.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input className="field max-w-xs" placeholder="Search notes…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn" onClick={doExport} disabled={!memories.length}>
          Export JSON
        </button>
        <label className="btn cursor-pointer">
          Import JSON
          <input
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) doImport(f);
              e.target.value = '';
            }}
          />
        </label>
        <span className="text-xs text-zinc-500">{memories.length} notes</span>
      </div>
      {msg && <div className="text-xs">{msg}</div>}
      <div className="space-y-2">
        {shown.map((m) => (
          <MemoryItem key={m.id} m={m} />
        ))}
        {!memories.length && <div className="text-sm text-zinc-500">No notes yet. They appear after investigations.</div>}
      </div>
    </div>
  );
}
