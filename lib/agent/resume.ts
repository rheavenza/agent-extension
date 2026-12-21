import { isToolUIPart, type UIMessage } from 'ai';

export const INTERRUPTED_TOOL_ERROR =
  'Interrupted: the run failed before this tool returned a result. Run it again if you still need it.';

/**
 * Whether a failed turn left work worth keeping: the last message is the assistant's and holds at
 * least one tool call, or some text or reasoning. If not, Retry simply sends the turn again.
 */
export function canResume(messages: UIMessage[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') return false;
  return last.parts.some(
    (p) =>
      (isToolUIPart(p) && p.state !== 'input-streaming') ||
      ((p.type === 'text' || p.type === 'reasoning') && p.text.trim().length > 0),
  );
}

/**
 * Tidies the assistant message a failed request left behind, so the turn can continue from it:
 * - tool calls whose input never finished streaming are dropped;
 * - tool calls that never got a result are marked as interrupted errors (providers reject a tool
 *   call without a result, and the UI would show them as running forever);
 * - text and reasoning cut off mid-stream are marked done;
 * - a trailing step-start with nothing after it is dropped, so it does not count against the budget.
 * Returns the same array when nothing needs changing.
 */
export function prepareResume(messages: UIMessage[]): UIMessage[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') return messages;
  let changed = false;
  const parts: UIMessage['parts'] = [];
  for (const p of last.parts) {
    if (isToolUIPart(p)) {
      if (p.state === 'input-streaming') {
        changed = true;
        continue;
      }
      if (p.state === 'input-available' && !p.providerExecuted) {
        changed = true;
        parts.push({ ...p, state: 'output-error', errorText: INTERRUPTED_TOOL_ERROR } as UIMessage['parts'][number]);
        continue;
      }
    } else if ((p.type === 'text' || p.type === 'reasoning') && p.state === 'streaming') {
      changed = true;
      parts.push({ ...p, state: 'done' });
      continue;
    }
    parts.push(p);
  }
  while (parts.length && parts[parts.length - 1].type === 'step-start') {
    parts.pop();
    changed = true;
  }
  if (!changed) return messages;
  return [...messages.slice(0, -1), { ...last, parts }];
}
