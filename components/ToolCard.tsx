import type { ChatAddToolApproveResponseFunction } from 'ai';
import { useEffect, useState } from 'react';
import { findUpsertTarget, type Memory } from '@/lib/memory/core';
import { loadMemories } from '@/lib/memory/store';
import { grantOriginFromReason } from '@/lib/browser/approval';
import { formatSize } from '@/lib/workspace/core';
import { originPattern } from '@/lib/browser/site';

export interface ToolPartLike {
  type: string;
  toolName?: string;
  toolCallId: string;
  state:
    | 'input-streaming'
    | 'input-available'
    | 'approval-requested'
    | 'approval-responded'
    | 'output-available'
    | 'output-error'
    | 'output-denied';
  input?: unknown;
  output?: unknown;
  errorText?: string;
  approval?: { id: string; approved?: boolean; requestReason?: string; reason?: string };
}

const LABELS: Record<string, string> = {
  list_tabs: 'List tabs',
  read_page_text: 'Read page',
  read_servicenow_ticket: 'Read ServiceNow ticket',
  servicenow_query: 'Query ServiceNow',
  servicenow_add_note: 'Add ServiceNow note',
  splunk_search: 'Splunk search',
  splunk_metadata: 'Splunk metadata',
  splunk_locate: 'Find logs',
  splunk_profile: 'Profile sourcetype',
  splunk_searches_run: 'Searches run',
  splunk_get_results: 'Splunk results',
  splunk_field_summary: 'Splunk field summary',
  splunk_timeline: 'Splunk timeline',
  splunk_validate_spl: 'Check SPL',
  splunk_knowledge: 'Splunk knowledge',
  servicenow_get_ci: 'Look up CI',
  servicenow_related: 'Related changes & incidents',
  servicenow_kb_search: 'Search knowledge base',
  servicenow_attachments: 'List attachments',
  servicenow_read_attachment: 'Read attachment',
  search_memory: 'Recall playbooks',
  save_memory: 'Save playbook note',
  rate_memory: 'Rate playbook',
  browser_tabs: 'List tabs',
  browser_snapshot: 'Look at page',
  browser_click: 'Click',
  browser_type: 'Type',
  browser_select: 'Select',
  browser_press_key: 'Press key',
  browser_scroll: 'Scroll',
  browser_media: 'Media',
  browser_navigate: 'Navigate',
  browser_wait: 'Wait',
  browser_save_file: 'Save file to workspace',
  servicenow_save_attachment: 'Save attachment to workspace',
  workspace_files: 'List workspace files',
  workspace_read: 'Open file',
  workspace_search: 'Search files',
};

/**
 * What an approved save would overwrite. A save without an id still replaces a note with the same
 * title, so the card has to say so: otherwise approving looks like adding a new note.
 */
function useUpsertTarget(note: any): { existing: Memory | null; error: string | null } {
  const [state, setState] = useState<{ existing: Memory | null; error: string | null }>({ existing: null, error: null });
  useEffect(() => {
    if (!note) return;
    let live = true;
    loadMemories()
      .then((all) => {
        if (!live) return;
        try {
          const i = findUpsertTarget(all, note);
          setState({ existing: i >= 0 ? all[i] : null, error: null });
        } catch (e) {
          setState({ existing: null, error: (e as Error).message });
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [note?.id, note?.title]);
  return state;
}

function MemoryPreview({ note }: { note: any }) {
  const { existing, error } = useUpsertTarget(note);
  if (!note) return null;
  const row = (label: string, v?: string | string[]) =>
    v && (Array.isArray(v) ? v.length : v.trim()) ? (
      <div>
        <div className="text-zinc-500">{label}</div>
        <div className="whitespace-pre-wrap break-words">{Array.isArray(v) ? v.join(', ') : v}</div>
      </div>
    ) : null;
  return (
    <div className="space-y-1.5 rounded border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="font-medium">{note.title}</div>
      {existing && (
        <div className="rounded bg-amber-100 px-1.5 py-1 text-amber-900 dark:bg-amber-900/40 dark:text-amber-100" data-testid="memory-replaces">
          Replaces your saved note “{existing.title}”: its title, applies-to and fast route are overwritten
          {note.deadEnds !== undefined || note.rootCause !== undefined || note.resolution !== undefined
            ? ', and so are the other sections given here'
            : ''}
          . Keywords and source tickets are added.
          <details className="mt-1">
            <summary className="cursor-pointer">Current fast route</summary>
            <div className="whitespace-pre-wrap break-words">{existing.fastRoute}</div>
          </details>
        </div>
      )}
      {error && <div className="text-red-700 dark:text-red-300">{error}</div>}
      {row('Applies to', note.appliesTo)}
      {row('Keywords', note.keywords)}
      {row('Fast route', note.fastRoute)}
      {row('Dead ends', note.deadEnds)}
      {row('Root cause', note.rootCause)}
      {row('Resolution', note.resolution)}
      {row('Learned from', note.sourceTicket)}
    </div>
  );
}

function summary(name: string, input: any): string {
  if (!input) return '';
  if (name === 'splunk_search') return input.spl ?? '';
  if (name === 'read_servicenow_ticket') return input.number ?? 'current tab';
  if (name === 'servicenow_query') return `${input.table}: ${input.query}`;
  if (name === 'servicenow_add_note') return `${input.field ?? 'work_notes'} on ${input.table}`;
  if (name === 'splunk_metadata') return `${input.kind}${input.index ? ` (${input.index})` : ''}`;
  if (name === 'splunk_profile') return `${input.index} / ${input.sourcetype}${input.host ? ` (${input.host})` : ''}`;
  if (name === 'splunk_locate') return [...(input.hosts ?? []), ...(input.terms ?? [])].join(', ');
  if (name === 'read_page_text') return `tab ${input.tabId}`;
  if (name === 'splunk_get_results') return `${input.sid} @${input.offset ?? 0}`;
  if (name === 'splunk_field_summary') return input.sid ?? '';
  if (name === 'splunk_timeline') return `${input.spl ?? ''}${input.splitBy ? ` by ${input.splitBy}` : ''}`;
  if (name === 'splunk_validate_spl') return input.spl ?? '';
  if (name === 'splunk_knowledge') return `${input.kind}${input.filter ? `: ${input.filter}` : ''}`;
  if (name === 'servicenow_get_ci') return input.ci ?? '';
  if (name === 'servicenow_related') return input.number ?? input.ci ?? '';
  if (name === 'servicenow_kb_search') return input.text ?? '';
  if (name === 'servicenow_attachments') return `${input.table ?? ''} ${input.sys_id ?? ''}`.trim();
  if (name === 'search_memory') return input.query ?? '';
  if (name === 'save_memory') return input.title ?? '';
  if (name === 'rate_memory') return `${input.id}: ${input.helped ? 'helped' : 'did not help'}`;
  if (name === 'browser_click') return `${input.ref ?? ''}${input.trusted ? ' (trusted)' : ''}`;
  if (name === 'browser_type') {
    const t = String(input.text ?? '');
    return `${input.ref ?? ''}: ${t.length > 40 ? t.slice(0, 40) + '…' : t}${input.submit ? ' ⏎' : ''}`;
  }
  if (name === 'browser_select') return `${input.ref ?? ''}: ${input.value ?? ''}`;
  if (name === 'browser_press_key') return input.key === ' ' ? 'Space' : (input.key ?? '');
  if (name === 'browser_scroll') return input.ref ?? input.direction ?? '';
  if (name === 'browser_media') return `${input.action}${input.value != null ? ` ${input.value}` : ''}`;
  if (name === 'browser_navigate') return (input.action ?? 'open') === 'open' ? (input.url ?? '') : input.action;
  if (name === 'browser_wait') return `${input.condition}${input.value ? `: ${input.value}` : ''}`;
  if (name === 'browser_save_file') return input.url ?? '';
  if (name === 'servicenow_save_attachment') return input.sys_id ?? '';
  if (name === 'workspace_read') return `${input.id ?? ''}${input.offset ? ` @${input.offset}` : ''}`;
  if (name === 'workspace_search') return (input.terms ?? []).join(', ');
  if (name === 'browser_snapshot') return input.tabId != null ? `tab ${input.tabId}` : 'current tab';
  if (name === 'servicenow_read_attachment') return input.contains?.length ? `grep ${input.contains.join(', ')}` : (input.sys_id ?? '');
  return '';
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

export default function ToolCard({
  part,
  onApproval,
}: {
  part: ToolPartLike;
  onApproval: ChatAddToolApproveResponseFunction;
}) {
  const name = part.toolName ?? part.type.replace(/^tool-/, '');
  const input = part.input as any;
  const out = part.output as any;

  const badge = {
    'input-streaming': ['preparing', 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'],
    'input-available': ['running…', 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300'],
    'approval-requested': ['needs approval', 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300'],
    'approval-responded': [part.approval?.approved ? 'approved' : 'denied', 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'],
    'output-available': ['done', 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300'],
    'output-error': ['error', 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300'],
    'output-denied': ['denied', 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'],
  }[part.state] ?? ['', ''];

  const meta =
    name === 'splunk_search' && out
      ? `${out.returned}/${out.resultCount} rows${out.partial ? ' (partial)' : ''} · sid ${out.sid}`
      : name === 'read_servicenow_ticket' && out
        ? `${out.fields?.number ?? ''} ${out.fields?.short_description ?? ''}`
        : name === 'browser_snapshot' && out
          ? `${out.title ?? ''} · ${out.elements?.length ?? 0} elements${out.media?.length ? ` · ${out.media.length} media` : ''}`
          : name === 'browser_media' && out?.ref
            ? `${out.paused ? 'paused' : 'playing'} · ${out.currentTime ?? 0}s${out.duration ? ` / ${out.duration}s` : ''}${out.muted ? ' · muted' : ''}`
            : /^(workspace_read|browser_save_file|servicenow_save_attachment)$/.test(name) && out?.name
              ? `${out.name} · ${out.image ? 'image' : formatSize(out.chars ?? 0)}`
            : out?.navigated && out.url
              ? `now on ${out.url}`
              : '';
  const grantOrigin = part.state === 'approval-requested' ? grantOriginFromReason(part.approval?.requestReason) : null;
  const [grantError, setGrantError] = useState<string | null>(null);

  const approve = async () => {
    const id = part.approval!.id;
    if (!grantOrigin) return onApproval({ id, approved: true });
    // Runs inside the click, which Chrome requires to show the permission prompt.
    let ok = false;
    try {
      ok = await chrome.permissions.request({ origins: [originPattern(grantOrigin)] });
    } catch (e) {
      setGrantError((e as Error).message);
    }
    onApproval(ok ? { id, approved: true } : { id, approved: false, reason: `User did not grant access to ${grantOrigin}` });
  };

  return (
    <div className="rounded border border-zinc-200 text-xs dark:border-zinc-800">
      <details open={part.state === 'approval-requested'}>
        <summary className="flex cursor-pointer select-none items-center gap-2 px-2 py-1.5">
          <span className="font-medium">{LABELS[name] ?? name}</span>
          <span className={`rounded px-1.5 py-0.5 text-[10px] ${badge[1]}`}>{badge[0]}</span>
          <span className="truncate font-mono text-zinc-500">{summary(name, input)}</span>
        </summary>
        <div className="space-y-2 border-t border-zinc-200 p-2 dark:border-zinc-800">
          {meta && <div className="text-zinc-600 dark:text-zinc-400">{meta}</div>}
          {name === 'splunk_search' && out?.viewUrl && (
            <a className="text-blue-600 underline dark:text-blue-400" href={out.viewUrl} target="_blank" rel="noreferrer">
              Open job in Splunk
            </a>
          )}
          <div>
            <div className="mb-0.5 text-zinc-500">Input</div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-50 p-1.5 font-mono dark:bg-zinc-900">
              {json(input)}
            </pre>
          </div>
          {part.state === 'output-available' && (
            <div>
              <div className="mb-0.5 text-zinc-500">Output</div>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-50 p-1.5 font-mono dark:bg-zinc-900">
                {json(out)}
              </pre>
            </div>
          )}
          {part.state === 'output-error' && (
            <div className="whitespace-pre-wrap break-words text-red-700 dark:text-red-300">{part.errorText}</div>
          )}
        </div>
      </details>

      {part.state === 'approval-requested' && name === 'save_memory' && (
        <div className="border-t border-amber-300 bg-amber-50 p-2 dark:border-amber-800 dark:bg-amber-950/40">
          <MemoryPreview note={input} />
          <div className="mt-1 text-amber-900 dark:text-amber-200">
            Approve to save it. You can edit or delete notes later in Settings → Memory.
          </div>
        </div>
      )}
      {part.state === 'approval-requested' && part.approval && (
        <div className="flex items-center gap-2 border-t border-amber-300 bg-amber-50 px-2 py-1.5 dark:border-amber-800 dark:bg-amber-950/40">
          <span className="flex-1 text-amber-900 dark:text-amber-200">
            {part.approval.requestReason ?? 'This action needs your approval.'}
          </span>
          <button className="btn btn-primary" onClick={approve}>
            {grantOrigin ? 'Grant access & continue' : 'Approve'}
          </button>
          <button
            className="btn"
            onClick={() => onApproval({ id: part.approval!.id, approved: false, reason: 'User denied' })}
          >
            Deny
          </button>
        </div>
      )}
      {grantError && <div className="border-t border-red-300 px-2 py-1 text-red-700 dark:text-red-300">{grantError}</div>}
    </div>
  );
}
