// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mode = vi.hoisted(() => ({ value: 'text' as 'text' | 'nokey' | 'tool' | 'failreport', calls: 0, prompts: [] as any[] }));

vi.mock('../lib/llm/providers', () => ({
  providerOptions: () => undefined,
  createModel: () => {
    if (mode.value === 'nokey') throw new Error('No API key set for anthropic. Open Settings to add one.');
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    let call = 0;
    return new MockLanguageModelV4({
      doStream: async (opts: any) => {
        call++;
        mode.calls++;
        mode.prompts.push(opts.prompt);
        // failreport: a tool step, then the report step fails once, then works.
        if (mode.value === 'failreport' && mode.calls === 2) throw new Error('Provider overloaded');
        const chunks: any[] = [{ type: 'stream-start', warnings: [] }];
        if ((mode.value === 'tool' && call === 1) || (mode.value === 'failreport' && mode.calls === 1)) {
          chunks.push(
            { type: 'reasoning-start', id: 'r' },
            { type: 'reasoning-delta', id: 'r', delta: 'thinking' },
            { type: 'reasoning-end', id: 'r' },
            { type: 'tool-call', toolCallId: 't1', toolName: 'list_tabs', input: '{}' },
            { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage },
          );
        } else {
          chunks.push(
            { type: 'text-start', id: 'a' },
            { type: 'text-delta', id: 'a', delta: 'Hello **there**' },
            { type: 'text-end', id: 'a' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage },
          );
        }
        return { stream: simulateReadableStream({ chunks }) } as any;
      },
    });
  },
}));

import { StrictMode } from 'react';
import Chat from '../components/Chat';
import { DEFAULT_SETTINGS } from '../lib/settings';

beforeEach(() => {
  cleanup();
  const store: Record<string, unknown> = {};
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: store[k] }),
        set: async (o: Record<string, unknown>) => Object.assign(store, o),
        remove: async (k: string | string[]) => {
          for (const x of Array.isArray(k) ? k : [k]) delete store[x];
        },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
    runtime: { openOptionsPage() {} },
    tabs: { query: async () => [{ id: 1, url: 'https://x.service-now.com/', title: 'SN', active: true }] },
  };
  // Current Chrome returns a Promise from scrollIntoView(); mimic it to catch effect-cleanup bugs.
  (Element.prototype as any).scrollIntoView = () => Promise.resolve();
});

async function send(text: string) {
  const s = { ...DEFAULT_SETTINGS, providers: { ...DEFAULT_SETTINGS.providers, anthropic: { ...DEFAULT_SETTINGS.providers.anthropic, apiKey: 'k' } } };
  render(<StrictMode><Chat chat={{ id: 'c', messages: [] }} settings={s} onNewChat={() => {}} /></StrictMode>);
  const box = screen.getByRole('textbox');
  fireEvent.change(box, { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(box, { key: 'Enter' });
  });
}

describe('Chat UI', () => {
  it('always shows the build version, even with messages', () => {
    const chat = { id: 'c', messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'earlier' }] }] } as any;
    render(<StrictMode><Chat chat={chat} settings={DEFAULT_SETTINGS} onNewChat={() => {}} /></StrictMode>);
    expect(screen.getByText('earlier')).toBeTruthy();
    expect(screen.getByTestId('build-version').textContent).toBe('v0.0.0-dev · unknown');
  });

  it.each(['text', 'nokey', 'tool'] as const)('renders without crashing (%s)', async (m) => {
    mode.value = m;
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a) => { errors.push(a); orig(...a); };
    await send('hi');
    await waitFor(() => expect(screen.queryByText(/Thinking/)).toBeNull(), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 300));
    console.error = orig;
    const effectWarnings = errors.filter((a) => String((a as unknown[])[0]).includes('must not return anything besides a function'));
    expect(effectWarnings).toEqual([]);
    expect(screen.getByText('hi')).toBeTruthy();
    if (m === 'nokey') expect(screen.getByText(/No API key set/)).toBeTruthy();
    else expect(screen.getByText(/there/)).toBeTruthy();
  });
});

describe('Retry after an error', () => {
  async function failThenRetry(button: 'Retry' | 'Start over') {
    mode.value = 'failreport';
    mode.calls = 0;
    mode.prompts = [];
    const orig = console.error;
    console.error = () => {};
    await send('investigate INC1');
    await waitFor(() => expect(screen.getByText(/Provider overloaded/)).toBeTruthy(), { timeout: 3000 });
    expect(mode.calls).toBe(2);
    expect(screen.getByText('Start over')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText(button));
    });
    await waitFor(() => expect(screen.getByText(/there/)).toBeTruthy(), { timeout: 3000 });
    console.error = orig;
  }

  it('Retry continues the turn and keeps the tool results gathered so far', async () => {
    await failThenRetry('Retry');
    // The resumed request starts with the earlier tool call and its result; nothing is redone.
    expect(mode.calls).toBe(3);
    const prompt = mode.prompts[2];
    expect(prompt.filter((m: any) => m.role === 'user')).toHaveLength(1);
    const tool = prompt.find((m: any) => m.role === 'tool');
    expect(tool?.content[0]).toMatchObject({ toolCallId: 't1', toolName: 'list_tabs' });
    expect(screen.queryByText(/Provider overloaded/)).toBeNull();
  });

  it('Start over runs the turn again from scratch', async () => {
    await failThenRetry('Start over');
    // The first step is redone: the request after the error has no tool history.
    const prompt = mode.prompts[2];
    expect(prompt.some((m: any) => m.role === 'tool')).toBe(false);
  });
});

describe('History', () => {
  it('finds an earlier chat after New and reopens it', async () => {
    mode.value = 'text';
    const { default: App } = await import('../entrypoints/sidepanel/App');
    const s = { ...DEFAULT_SETTINGS, providers: { ...DEFAULT_SETTINGS.providers, anthropic: { ...DEFAULT_SETTINGS.providers.anthropic, apiKey: 'k' } } };
    await chrome.storage.local.set({ settings: s });
    render(<StrictMode><App /></StrictMode>);
    const box = await screen.findByRole('textbox');
    fireEvent.change(box, { target: { value: 'look at INC0042' } });
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' });
    });
    await screen.findByText(/there/);
    await waitFor(() => expect((screen.getByText('New') as HTMLButtonElement).disabled).toBe(false));
    await new Promise((r) => setTimeout(r, 50));

    await act(async () => fireEvent.click(screen.getByText('New')));
    await waitFor(() => expect(screen.queryByText('look at INC0042')).toBeNull());

    await act(async () => fireEvent.click(screen.getByText('History')));
    const item = await screen.findByText('look at INC0042');
    await act(async () => fireEvent.click(item));
    await screen.findByText(/there/);
    expect(screen.getByText('look at INC0042')).toBeTruthy();
  });
});

describe('ErrorBoundary', () => {
  it('shows the error instead of a blank panel', async () => {
    const { default: ErrorBoundary } = await import('../components/ErrorBoundary');
    const Boom = () => {
      throw new Error('kaboom');
    };
    const orig = console.error;
    console.error = () => {};
    render(<ErrorBoundary><Boom /></ErrorBoundary>);
    console.error = orig;
    expect(screen.getByText('The agent panel crashed')).toBeTruthy();
    expect(screen.getAllByText(/kaboom/).length).toBeGreaterThan(0);
  });

  it('attaches a file, sends its id to the model and clears it', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_n: string, fn: () => unknown) => fn() } });
    mode.value = 'text';
    mode.prompts = [];
    const s = { ...DEFAULT_SETTINGS, providers: { ...DEFAULT_SETTINGS.providers, anthropic: { ...DEFAULT_SETTINGS.providers.anthropic, apiKey: 'k' } } };
    render(<StrictMode><Chat chat={{ id: 'c', messages: [] }} settings={s} onNewChat={() => {}} /></StrictMode>);
    const file = new File(['ERROR 1'], 'app.log');
    // jsdom's File has no arrayBuffer()
    file.arrayBuffer ??= async () => new TextEncoder().encode('ERROR 1').buffer as ArrayBuffer;
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } });
    await screen.findByText('app.log');
    await act(async () => {
      fireEvent.click(screen.getByText('Send'));
    });
    await waitFor(() => expect(JSON.stringify(mode.prompts)).toMatch(/Attached: app\.log \(f_[0-9a-f]{8}\)/));
    expect(screen.queryByLabelText('Attached files')).toBeNull();
    await screen.findByText('there'); // let the reply finish before the page is torn down
  });
});
