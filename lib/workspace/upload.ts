import type { AgentMode } from '../settings';
import { cleanName, formatSize, MAX_RAW_BYTES, type WorkspaceFile } from './core';
import { ingest } from './ingest';

/** Saves files the user picked. One bad file doesn't stop the others. */
export async function saveUploads(files: File[], mode: AgentMode): Promise<{ saved: WorkspaceFile[]; errors: string[] }> {
  const saved: WorkspaceFile[] = [];
  const errors: string[] = [];
  for (const f of files) {
    const name = cleanName(f.name);
    try {
      // Checked before reading it into memory.
      if (f.size > MAX_RAW_BYTES) throw new Error(`${name} is larger than ${formatSize(MAX_RAW_BYTES)}, the most one file can be.`);
      const r = await ingest(new Uint8Array(await f.arrayBuffer()), { name, contentType: f.type, source: 'upload', mode });
      saved.push(...r.files);
      if (r.skipped.length) errors.push(`Not added from ${name}:\n${r.skipped.join('\n')}`);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return { saved, errors };
}

/** The message to send: the user's text, then the attached files with the ids the tools need. */
export function attachedText(text: string, files: WorkspaceFile[]): string {
  const t = text.trim();
  if (!files.length) return t;
  const list = files.map((f) => `${f.name} (${f.id})`).join(', ');
  return `${t || `Look at the attached file${files.length > 1 ? 's' : ''}.`}\n\nAttached: ${list}`;
}
