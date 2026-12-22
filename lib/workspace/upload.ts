import type { AgentMode } from '../settings';
import { cleanName, decodeText, MAX_FILE_CHARS, tooLargeMessage, type WorkspaceFile } from './core';
import { saveFile } from './store';

/** Saves files the user picked. One bad file doesn't stop the others. */
export async function saveUploads(files: File[], mode: AgentMode): Promise<{ saved: WorkspaceFile[]; errors: string[] }> {
  const saved: WorkspaceFile[] = [];
  const errors: string[] = [];
  for (const f of files) {
    const name = cleanName(f.name);
    try {
      if (f.size > MAX_FILE_CHARS) throw new Error(tooLargeMessage(name));
      const text = decodeText(new Uint8Array(await f.arrayBuffer()), name, f.type);
      saved.push((await saveFile({ name, contentType: f.type, source: 'upload', mode }, text)).file);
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
  return `${t || 'Look at the attached file.'}\n\nAttached: ${list}`;
}
