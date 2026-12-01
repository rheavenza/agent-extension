import { tool, type ToolApprovalStatus } from 'ai';
import { z } from 'zod';
import { browserApprovalReasons, joinReasons, type BrowserAction, type ElementInfo } from '../browser/approval';
import { ensureTrustedInput, hasDebuggerPermission, trustedClick, trustedKey, trustedType } from '../browser/cdp';
import { normalizeNavUrl, originOf, originPattern, restrictedReason } from '../browser/site';
import {
  clickInPage,
  describeRefInPage,
  keyInPage,
  mediaInPage,
  scrollInPage,
  selectInPage,
  snapshotInPage,
  typeInPage,
  waitInPage,
} from '../injected/browser';
import type { Settings } from '../settings';
import { runInTab, waitForTabComplete } from '../tabs';

const tabId = z.number().int().optional().describe('Tab id from browser_tabs. Omit for the tab the user is looking at.');
const ref = z.string().regex(/^e\d+$/).describe('Element ref from browser_snapshot, e.g. "e12"');
const trusted = z
  .boolean()
  .optional()
  .describe('Send real (trusted) input through the debugger. Use it only after a normal attempt had no effect.');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The given tab, or the one the user is looking at. */
export async function targetTab(id?: number): Promise<chrome.tabs.Tab> {
  if (id != null) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (!t) throw new Error(`Tab ${id} not found. Call browser_tabs.`);
    return t;
  }
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!t?.id) throw new Error('No active tab found. Call browser_tabs and pass a tabId.');
  return t;
}

/** A tab the extension may script; throws a readable reason otherwise. */
async function scriptableTab(id?: number) {
  const tab = await targetTab(id);
  const why = restrictedReason(tab.url);
  if (why) throw new Error(why);
  return tab as chrome.tabs.Tab & { id: number };
}

/** Runs an injected function and turns its { error } result into a thrown error. */
async function run<A extends unknown[], R>(tab: number, fn: (...a: A) => R, args: A): Promise<Exclude<Awaited<R>, { error: string }>> {
  const r = (await runInTab(tab, fn, args, 'ISOLATED')) as any;
  if (r && typeof r === 'object' && typeof r.error === 'string') throw new Error(r.error);
  return r;
}

/** After an action: give the page a moment, wait out a navigation it started, and report where we are. */
async function settle(tab: number, beforeUrl: string | undefined, waitMs = 350) {
  await sleep(waitMs);
  let t = await chrome.tabs.get(tab).catch(() => null);
  if (t?.status === 'loading') {
    await waitForTabComplete(tab, 15_000);
    t = await chrome.tabs.get(tab).catch(() => null);
  }
  const url = t?.url ?? beforeUrl ?? '';
  return { url, title: t?.title ?? '', navigated: url !== beforeUrl };
}

const RENAV = 'The page changed: call browser_snapshot again before using refs.';

export function buildBrowserTools(s: Settings) {
  return {
    browser_tabs: tool({
      description:
        'List the tabs in the current browser window (id, title, url, active). The active one is the page the user is looking at; browser tools act on it when tabId is omitted.',
      inputSchema: z.object({}),
      execute: async () => {
        const tabs = await chrome.tabs.query({ lastFocusedWindow: true });
        return {
          tabs: tabs
            .filter((t) => t.id != null && t.url && !t.url.startsWith('chrome-extension://'))
            .map((t) => ({ tabId: t.id!, title: t.title ?? '', url: t.url ?? '', ...(t.active ? { active: true } : {}) })),
        };
      },
    }),

    browser_snapshot: tool({
      description:
        'See the page: its URL, title, scroll position, the interactive elements (links, buttons, inputs, selects, ...) each with a ref, and any video/audio with its play state. Call it before acting, and again after a navigation or a big page change. Elements off screen are marked offscreen; scroll to them if needed. Use read_page_text for the page\'s content.',
      inputSchema: z.object({
        tabId,
        maxItems: z.number().int().min(20).max(500).optional().describe('Default 150'),
      }),
      execute: async ({ tabId, maxItems }) => {
        const tab = await scriptableTab(tabId);
        return { tabId: tab.id, ...(await run(tab.id, snapshotInPage, [maxItems ?? 150])) };
      },
    }),

    browser_click: tool({
      description:
        'Click an element by ref. Returns whether something covers it (occluded, coveredBy: e.g. a cookie banner to dismiss first) and whether the page navigated. Clicking a submit button or a link to another site needs the user\'s approval.',
      inputSchema: z.object({ ref, tabId, trusted }),
      execute: async ({ ref, tabId, trusted }) => {
        const tab = await scriptableTab(tabId);
        if (trusted) await ensureTrustedInput(s.browserTrustedInput);
        const r = await run(tab.id, clickInPage, [ref, !trusted]);
        if (trusted) {
          if (!r.point) throw new Error(`Element ${ref} has no size on screen, so it can't get a trusted click.`);
          await trustedClick(tab.id, r.point);
        }
        const after = await settle(tab.id, tab.url);
        return { ...r, via: trusted ? 'trusted' : 'dom', ...after, ...(after.navigated ? { note: RENAV } : {}) };
      },
    }),

    browser_type: tool({
      description:
        'Type text into an input, textarea or editable element by ref. clear replaces what is there. submit presses Enter / submits the form afterwards (needs approval). Typing into password or payment fields needs approval; never type credentials or card numbers yourself unless the user gave them for this purpose.',
      inputSchema: z.object({
        ref,
        text: z.string().max(10_000),
        clear: z.boolean().optional().describe('Replace the current value. Default true.'),
        submit: z.boolean().optional().describe('Submit the form afterwards. Default false.'),
        tabId,
        trusted,
      }),
      execute: async ({ ref, text, clear = true, submit = false, tabId, trusted }) => {
        const tab = await scriptableTab(tabId);
        let r;
        if (trusted) {
          await ensureTrustedInput(s.browserTrustedInput);
          await run(tab.id, typeInPage, [ref, '', clear, false, true]);
          await trustedType(tab.id, text, submit);
          r = { ok: true as const, submitted: submit };
        } else {
          r = await run(tab.id, typeInPage, [ref, text, clear, submit, false]);
        }
        const after = await settle(tab.id, tab.url, submit ? 600 : 100);
        return { ...r, via: trusted ? 'trusted' : 'dom', ...after, ...(after.navigated ? { note: RENAV } : {}) };
      },
    }),

    browser_select: tool({
      description: 'Choose an option in a <select> by ref, matching the option value or its visible text.',
      inputSchema: z.object({ ref, value: z.string().min(1), tabId }),
      execute: async ({ ref, value, tabId }) => {
        const tab = await scriptableTab(tabId);
        const r = await run(tab.id, selectInPage, [ref, value]);
        return { ...r, ...(await settle(tab.id, tab.url, 150)) };
      },
    }),

    browser_press_key: tool({
      description:
        'Press a key on the focused element or the page: Enter, Escape, Tab, Space (" "), arrows, PageUp/PageDown, Home/End, Backspace, or one character (many players use k/j/l/f/m/n/N shortcuts). Enter in a form submits it and needs approval.',
      inputSchema: z.object({
        key: z.string().min(1).max(12).describe('e.g. "Enter", "Escape", " ", "ArrowRight", "k"'),
        tabId,
        trusted,
      }),
      execute: async ({ key, tabId, trusted }) => {
        const tab = await scriptableTab(tabId);
        let r;
        if (trusted) {
          await ensureTrustedInput(s.browserTrustedInput);
          await trustedKey(tab.id, key);
          r = { ok: true as const };
        } else {
          r = await run(tab.id, keyInPage, [key]);
        }
        const after = await settle(tab.id, tab.url, key === 'Enter' ? 600 : 150);
        return { ...r, via: trusted ? 'trusted' : 'dom', ...after, ...(after.navigated ? { note: RENAV } : {}) };
      },
    }),

    browser_scroll: tool({
      description:
        'Scroll the page (or its main scrolling pane) up/down by a number of screens, to the top/bottom, or bring an element (ref) into view. Use it to reach offscreen elements or load more of an infinite list, then snapshot again.',
      inputSchema: z.object({
        direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
        ref: ref.optional(),
        screens: z.number().min(0.1).max(10).optional().describe('Default 0.8'),
        tabId,
      }),
      execute: async ({ direction, ref, screens, tabId }) => {
        if (!direction && !ref) throw new Error('Give a direction or a ref.');
        const tab = await scriptableTab(tabId);
        const r = await run(tab.id, scrollInPage, [direction ?? null, ref ?? null, screens ?? 0.8]);
        await sleep(250); // lazy-loaded content
        return r;
      },
    }),

    browser_media: tool({
      description:
        'Control a video or audio on the page: play, pause, seek (to value seconds), skip (by value seconds, negative goes back), mute, unmute, volume (0-1), rate (playback speed), status. Without ref it uses the one playing, else the largest video. To go to the next video, use the site\'s Next button or an up-next link from browser_snapshot instead.',
      inputSchema: z.object({
        action: z.enum(['play', 'pause', 'seek', 'skip', 'mute', 'unmute', 'volume', 'rate', 'status']),
        value: z.number().optional(),
        ref: ref.optional(),
        tabId,
      }),
      execute: async ({ action, value, ref, tabId }) => {
        const tab = await scriptableTab(tabId);
        const r = await run(tab.id, mediaInPage, [ref ?? null, action, value ?? null]);
        if (!r.needsTrusted) return r;
        // Autoplay policy: play() needs a user gesture. A trusted click on the video gives it one.
        if (s.browserTrustedInput && r.point && (await hasDebuggerPermission())) {
          await trustedClick(tab.id, r.point);
          await sleep(500);
          const after = await run(tab.id, mediaInPage, [r.ref, 'status', null]);
          return {
            ...after,
            via: 'trusted',
            ...(after.paused ? { note: 'Clicked the video, but it is still paused. Snapshot and click the player\'s play button.' } : {}),
          };
        }
        return {
          ...r,
          note: 'The browser blocked play() because there was no user gesture. Click the player\'s play button with browser_click (trusted: true if that has no effect), or ask the user to turn on "Trusted input fallback" in Settings.',
        };
      },
    }),

    browser_navigate: tool({
      description:
        'Open a URL in the tab (or a new tab), or go back, forward or reload. Opening a different site than the current one needs approval. Only http(s) URLs.',
      inputSchema: z.object({
        action: z.enum(['open', 'back', 'forward', 'reload']).optional().describe('Default open'),
        url: z.string().optional().describe('For open'),
        newTab: z.boolean().optional(),
        tabId,
      }),
      execute: async ({ action = 'open', url, newTab, tabId }) => {
        const tab = await targetTab(tabId);
        let id = tab.id!;
        if (action === 'open') {
          if (!url) throw new Error('open needs a url.');
          const href = normalizeNavUrl(url, tab.url);
          if (newTab) id = (await chrome.tabs.create({ url: href, active: true })).id!;
          else await chrome.tabs.update(id, { url: href });
        } else if (action === 'back') await chrome.tabs.goBack(id);
        else if (action === 'forward') await chrome.tabs.goForward(id);
        else await chrome.tabs.reload(id);
        await sleep(300);
        await waitForTabComplete(id, 20_000);
        const t = await chrome.tabs.get(id);
        return { tabId: id, url: t.url ?? '', title: t.title ?? '', loading: t.status !== 'complete', note: RENAV };
      },
    }),

    browser_wait: tool({
      description:
        'Wait (up to timeoutSec, max 120) for: text / text-gone (value = text), selector / selector-gone (value = CSS selector), media-ended (the playing video or audio finished), url-change (the tab URL changes), load (the tab finished loading). Use it instead of polling with snapshots.',
      inputSchema: z.object({
        condition: z.enum(['text', 'text-gone', 'selector', 'selector-gone', 'media-ended', 'url-change', 'load']),
        value: z.string().optional(),
        timeoutSec: z.number().min(1).max(120).optional().describe('Default 10'),
        tabId,
      }),
      execute: async ({ condition, value, timeoutSec = 10, tabId }, { abortSignal }) => {
        const tab = await targetTab(tabId);
        const id = tab.id!;
        const ms = timeoutSec * 1000;
        const start = Date.now();
        if (condition === 'url-change' || condition === 'load') {
          while (Date.now() - start < ms && !abortSignal?.aborted) {
            const t = await chrome.tabs.get(id);
            if (condition === 'url-change' ? t.url !== tab.url : t.status === 'complete') {
              return { met: true, waitedMs: Date.now() - start, url: t.url, title: t.title };
            }
            await sleep(250);
          }
          return { met: false, waitedMs: Date.now() - start };
        }
        const why = restrictedReason(tab.url);
        if (why) throw new Error(why);
        try {
          return await run(id, waitInPage, [condition, value ?? '', ms]);
        } catch (e) {
          const t = await chrome.tabs.get(id).catch(() => null);
          if (t && t.url !== tab.url) return { met: condition === 'media-ended', navigated: true, url: t.url, title: t.title, note: RENAV };
          throw e;
        }
      },
    }),
  };
}

const notApplicable = 'not-applicable' as const;

/**
 * Approval for browser tools, decided per call. The first action on a site the extension has no
 * access to asks the user to grant it (the Approve button requests the permission); risky actions
 * on any site (submit, password or payment fields, leaving the site) ask too.
 */
export function buildBrowserApproval() {
  const gate = async (
    id: number | undefined,
    risks?: (tabId: number, origin: string | null, granted: boolean) => Promise<string[]>,
    needsAccess = true,
  ): Promise<ToolApprovalStatus> => {
    let tab: chrome.tabs.Tab;
    try {
      tab = await targetTab(id);
    } catch {
      return notApplicable; // the tool reports the error
    }
    const origin = originOf(tab.url);
    let granted = true;
    if (needsAccess && origin && !restrictedReason(tab.url)) {
      granted = await chrome.permissions.contains({ origins: [originPattern(origin)] }).catch(() => false);
    }
    const list = risks ? await risks(tab.id!, origin, granted).catch(() => [] as string[]) : [];
    const reason = joinReasons(granted ? null : origin, list);
    return reason ? { type: 'user-approval', reason } : notApplicable;
  };
  // Element details can only be read once the site is granted; before that, the input alone decides.
  const describe = async (tab: number, granted: boolean, r: string | null): Promise<ElementInfo | null> => {
    if (!granted) return null;
    const info = (await runInTab(tab, describeRefInPage, [r], 'ISOLATED')) as any;
    return info && !info.error ? (info as ElementInfo) : null;
  };
  const reasons = (a: BrowserAction, origin: string | null) => browserApprovalReasons(a, origin);

  return {
    // Shared with investigate mode: on a site not yet granted, the approval asks for access.
    read_page_text: (input: { tabId: number }) => gate(input.tabId),
    browser_snapshot: (input: { tabId?: number }) => gate(input.tabId),
    browser_click: (input: { ref: string; tabId?: number }) =>
      gate(input.tabId, async (tab, origin, granted) => reasons({ tool: 'click', el: await describe(tab, granted, input.ref) }, origin)),
    browser_type: (input: { ref: string; submit?: boolean; tabId?: number }) =>
      gate(input.tabId, async (tab, origin, granted) =>
        reasons({ tool: 'type', el: await describe(tab, granted, input.ref), submit: !!input.submit }, origin),
      ),
    browser_select: (input: { tabId?: number }) => gate(input.tabId),
    browser_press_key: (input: { key: string; tabId?: number }) =>
      gate(input.tabId, async (tab, origin, granted) =>
        reasons({ tool: 'key', key: input.key, focus: await describe(tab, granted, null) }, origin),
      ),
    browser_scroll: (input: { tabId?: number }) => gate(input.tabId),
    browser_media: (input: { tabId?: number }) => gate(input.tabId),
    browser_navigate: (input: { action?: string; url?: string; tabId?: number }) =>
      input.action && input.action !== 'open'
        ? notApplicable
        : gate(
            input.tabId,
            async (tab, origin) => {
              let url: string;
              try {
                url = normalizeNavUrl(input.url ?? '', (await chrome.tabs.get(tab)).url);
              } catch {
                return []; // the tool reports the bad URL
              }
              return reasons({ tool: 'navigate', url }, origin);
            },
            false, // navigating needs no site access; the next snapshot asks for it
          ),
    browser_wait: (input: { condition: string; tabId?: number }) =>
      input.condition === 'url-change' || input.condition === 'load' ? notApplicable : gate(input.tabId),
  } as const;
}
