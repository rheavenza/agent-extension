import { convertToModelMessages, type UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { canResume, INTERRUPTED_TOOL_ERROR, prepareResume } from '../lib/agent/resume';

const user: UIMessage = { id: 'u', role: 'user', parts: [{ type: 'text', text: 'investigate INC1' }] };

function assistant(parts: unknown[]): UIMessage {
  return { id: 'a', role: 'assistant', parts: parts as UIMessage['parts'] };
}

const done = {
  type: 'tool-snow_get_ticket',
  toolCallId: 't1',
  state: 'output-available',
  input: { number: 'INC1' },
  output: 'ticket',
};

describe('canResume', () => {
  it('is false when the error came before any reply', () => {
    expect(canResume([user])).toBe(false);
    expect(canResume([user, assistant([{ type: 'step-start' }])])).toBe(false);
  });

  it('is true once the turn has gathered something', () => {
    expect(canResume([user, assistant([{ type: 'step-start' }, done])])).toBe(true);
    expect(canResume([user, assistant([{ type: 'text', text: 'Looking', state: 'done' }])])).toBe(true);
  });
});

describe('prepareResume', () => {
  it('leaves a clean turn untouched', () => {
    const msgs = [user, assistant([{ type: 'step-start' }, done])];
    expect(prepareResume(msgs)).toBe(msgs);
  });

  it('closes out what the failed request left half done', async () => {
    const msgs = [
      user,
      assistant([
        { type: 'step-start' },
        done,
        { type: 'step-start' },
        { type: 'reasoning', text: 'next', state: 'streaming' },
        { type: 'tool-splunk_search', toolCallId: 't2', state: 'input-available', input: { spl: 'index=a' } },
        { type: 'tool-splunk_search', toolCallId: 't3', state: 'input-streaming', input: undefined },
        { type: 'step-start' },
      ]),
    ];
    const out = prepareResume(msgs);
    expect(out).not.toBe(msgs);
    expect(out[0]).toBe(user);
    const parts = out[1].parts as any[];
    expect(parts.map((p) => p.type)).toEqual([
      'step-start',
      'tool-snow_get_ticket',
      'step-start',
      'reasoning',
      'tool-splunk_search',
    ]);
    expect(parts[3].state).toBe('done');
    expect(parts[4]).toMatchObject({ toolCallId: 't2', state: 'output-error', errorText: INTERRUPTED_TOOL_ERROR });
    // Every tool call now has a result, so the history converts for the provider.
    const model = await convertToModelMessages(out);
    const results = model.filter((m) => m.role === 'tool').flatMap((m) => m.content as any[]);
    expect(results.map((r) => r.toolCallId)).toEqual(['t1', 't2']);
  });
});
