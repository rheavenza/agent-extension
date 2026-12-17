// @vitest-environment jsdom
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const model = vi.hoisted(() => ({ toolNames: [] as string[][] }));

vi.mock('../lib/llm/providers', () => ({
  providerOptions: () => undefined,
  createModel: () =>
    new MockLanguageModelV4({
      doGenerate: async (opts: any) => {
        model.toolNames.push((opts.tools ?? []).map((t: any) => t.name));
        return {
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: 'end_turn' },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          warnings: [],
        } as never;
      },
    }),
}));

import { buildAgent } from '../lib/agent/agent';
import { BROWSER_TOOLS, INVESTIGATE_TOOLS } from '../lib/modes';
import { DEFAULT_SETTINGS, type Settings } from '../lib/settings';
import { buildToolApproval, buildTools } from '../lib/tools';

Element.prototype.scrollIntoView = () => {};

interface Fake {
  granted: boolean;
  url: string;
  cdp: Array<[string, unknown?]>;
}

/** A browser with one tab whose page is the jsdom document; executeScript runs the function here. */
function fakeBrowser(over: Partial<Fake> = {}): Fake {
  const f: Fake = { granted: true, url: 'https://shop.example/item', cdp: [], ...over };
  const tab = () => ({ id: 7, url: f.url, title: 'Shop', status: 'complete', active: true });
  (globalThis as any).chrome = {
    tabs: {
      query: async () => [tab()],
      get: async () => tab(),
      update: async (_id: number, { url }: { url: string }) => ((f.url = url), tab()),
      create: async ({ url }: { url: string }) => ((f.url = url), { ...tab(), id: 8 }),
    },
    permissions: { contains: async (q: any) => (q.permissions ? true : f.granted) },
    scripting: {
      executeScript: async ({ func, args }: any) => {
        if (!f.granted) throw new Error('Cannot access contents of the page. Extension manifest must request permission');
        return [{ result: await func(...args) }];
      },
    },
    debugger: {
      attach: async () => f.cdp.push(['attach']),
      sendCommand: async (_t: unknown, method: string, params: unknown) => f.cdp.push([method, params]),
      detach: async () => f.cdp.push(['detach']),
    },
  };
  return f;
}

const exec = (tools: any, name: string, input: unknown) =>
  tools[name].execute(input, { toolCallId: 'c', messages: [], abortSignal: new AbortController().signal });

const approval = buildToolApproval(DEFAULT_SETTINGS) as any;

beforeEach(() => {
  delete (window as any).__agentRefs;
  document.body.innerHTML = `
    <a href="https://shop.example/cart">Cart</a>
    <a href="https://evil.example/">Elsewhere</a>
    <form><input id="q" aria-label="Search"><input type="password" aria-label="Password"><button>Buy now</button></form>
    <video src="v.mp4"></video>`;
});
afterEach(() => {
  delete (globalThis as any).chrome;
  vi.restoreAllMocks();
});

async function refs(s: Settings = DEFAULT_SETTINGS) {
  const tools = buildTools(s);
  const snap = await exec(tools, 'browser_snapshot', {});
  const by = (name: string) => snap.elements.find((e: any) => e.name === name).ref as string;
  return { tools, snap, by };
}

describe('browser approvals', () => {
  it('asks for site access first, with the origin the grant button needs', async () => {
    fakeBrowser({ granted: false });
    expect(await approval.browser_snapshot({})).toEqual({ type: 'user-approval', reason: 'Needs access to https://shop.example' });
    expect(await approval.read_page_text({ tabId: 7 })).toMatchObject({ type: 'user-approval' });
  });

  it('lets reading, scrolling and ordinary clicks run once access is granted', async () => {
    fakeBrowser();
    const { by } = await refs();
    expect(await approval.browser_snapshot({})).toBe('not-applicable');
    expect(await approval.browser_scroll({ direction: 'down' })).toBe('not-applicable');
    expect(await approval.browser_media({ action: 'play' })).toBe('not-applicable');
    expect(await approval.browser_click({ ref: by('Cart') })).toBe('not-applicable');
    expect(await approval.browser_type({ ref: by('Search') })).toBe('not-applicable');
  });

  it('asks before submitting, typing a password or leaving the site', async () => {
    fakeBrowser();
    const { by } = await refs();
    expect((await approval.browser_click({ ref: by('Buy now') })).reason).toMatch(/Submits a form/);
    expect((await approval.browser_click({ ref: by('Elsewhere') })).reason).toMatch(/Opens https:\/\/evil\.example/);
    expect((await approval.browser_type({ ref: by('Password') })).reason).toMatch(/password/);
    expect((await approval.browser_type({ ref: by('Search'), submit: true })).reason).toMatch(/Submits/);
    expect((await approval.browser_navigate({ url: 'https://other.example' })).reason).toMatch(/leaving https:\/\/shop\.example/);
    expect(await approval.browser_navigate({ url: '/cart' })).toBe('not-applicable'); // resolves on the current site
    expect(await approval.browser_navigate({ url: 'javascript:alert(1)' })).toBe('not-applicable'); // the tool refuses it
    expect(await approval.browser_navigate({ url: 'https://shop.example/cart' })).toBe('not-applicable');
    expect(await approval.browser_navigate({ action: 'back' })).toBe('not-applicable');
  });
});

describe('browser tools', () => {
  it('clicks through the DOM and reports navigation', async () => {
    const f = fakeBrowser();
    const { tools, by } = await refs();
    document.querySelector('a')!.addEventListener('click', (e) => {
      e.preventDefault();
      f.url = 'https://shop.example/cart';
    });
    const r = await exec(tools, 'browser_click', { ref: by('Cart') });
    expect(r).toMatchObject({ ok: true, via: 'dom', navigated: true, url: 'https://shop.example/cart' });
    expect(r.note).toMatch(/snapshot again/);
    expect(f.cdp).toEqual([]);
  });

  it('refuses trusted input while the setting is off', async () => {
    fakeBrowser();
    const { tools, by } = await refs();
    await expect(exec(tools, 'browser_click', { ref: by('Cart'), trusted: true })).rejects.toThrow(/Trusted input is off/);
  });

  it('sends a trusted click through the debugger and always detaches', async () => {
    const f = fakeBrowser();
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 10, top: 20, width: 100, height: 40, right: 110, bottom: 60, x: 10, y: 20 } as DOMRect);
    const { tools, by } = await refs({ ...DEFAULT_SETTINGS, browserTrustedInput: true });
    const r = await exec(tools, 'browser_click', { ref: by('Cart'), trusted: true });
    expect(r).toMatchObject({ ok: true, via: 'trusted', point: { x: 60, y: 40 } });
    expect(f.cdp.map(([m]) => m)).toEqual([
      'attach',
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'detach',
    ]);
    expect(f.cdp[2][1]).toMatchObject({ type: 'mousePressed', x: 60, y: 40 });
  });

  it('falls back to a trusted click when autoplay blocks play()', async () => {
    const f = fakeBrowser();
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 640, height: 360, right: 640, bottom: 360, x: 0, y: 0 } as DOMRect);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    const tools = buildTools({ ...DEFAULT_SETTINGS, browserTrustedInput: true });
    const r = await exec(tools, 'browser_media', { action: 'play' });
    expect(r.via).toBe('trusted');
    expect(f.cdp.find(([, p]: any) => p?.type === 'mousePressed')![1]).toMatchObject({ x: 320, y: 180 });
  });

  it('tells the model how to proceed when autoplay is blocked and trusted input is off', async () => {
    fakeBrowser();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    const r = await exec(buildTools(DEFAULT_SETTINGS), 'browser_media', { action: 'play' });
    expect(r).toMatchObject({ needsTrusted: true, note: expect.stringContaining('play button') });
  });

  it('navigates only to http(s) URLs', async () => {
    const f = fakeBrowser();
    const tools = buildTools(DEFAULT_SETTINGS);
    expect(await exec(tools, 'browser_navigate', { url: 'example.org/x' })).toMatchObject({ url: 'https://example.org/x' });
    expect(f.url).toBe('https://example.org/x');
    await expect(exec(tools, 'browser_navigate', { url: 'javascript:alert(1)' })).rejects.toThrow(/http/);
  });

  it('refuses chrome:// pages with a clear reason', async () => {
    fakeBrowser({ url: 'chrome://settings' });
    await expect(exec(buildTools(DEFAULT_SETTINGS), 'browser_snapshot', {})).rejects.toThrow(/chrome:/);
  });
});

describe('modes', () => {
  it('declares every tool in exactly the lists the modes name', () => {
    const all = Object.keys(buildTools(DEFAULT_SETTINGS)).sort();
    expect([...new Set([...INVESTIGATE_TOOLS, ...BROWSER_TOOLS])].sort()).toEqual(all);
  });

  it('offers the model only the tools of the current mode', async () => {
    model.toolNames = [];
    await buildAgent({ ...DEFAULT_SETTINGS, mode: 'browser' }).generate({ prompt: 'x' });
    await buildAgent(DEFAULT_SETTINGS).generate({ prompt: 'x' });
    expect(model.toolNames[0].sort()).toEqual([...BROWSER_TOOLS].sort());
    expect(model.toolNames[1].sort()).toEqual([...INVESTIGATE_TOOLS].sort());
  });

  it('hides the memory tools when memory is off', async () => {
    model.toolNames = [];
    await buildAgent({ ...DEFAULT_SETTINGS, memoryEnabled: false }).generate({ prompt: 'x' });
    expect(model.toolNames[0]).not.toContain('save_memory');
    expect(model.toolNames[0]).toContain('splunk_search');
  });
});
