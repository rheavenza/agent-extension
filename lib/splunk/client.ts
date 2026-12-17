import { splunkFetchInPage } from '../injected';
import { runInTab } from '../tabs';
import { compactFieldSummary, compactKnowledge, KNOWLEDGE_ENDPOINTS, type KnowledgeKind } from './insights';
import {
  normalizeSpl,
  normalizeSplunkTime,
  parseSplunkUrl,
  riskySplCommands,
  shapeMessages,
  shapeResults,
} from './spl';
import {
  buildLocateSpl,
  buildProfileSpl,
  buildScopeCheckSpl,
  cleanLocateQuery,
  diagnoseEmpty,
  isKeyField,
  parseBaseScope,
  summarizeLocate,
  type EmptyDiagnosis,
  type LocateQuery,
  type ProfileQuery,
} from './navigate';

export interface SplunkTarget {
  tabId: number;
  origin: string;
  base: string; // e.g. "/en-US"
  app: string;
}

export function splunkTargetFromTab(tab: chrome.tabs.Tab, defaultApp: string): SplunkTarget {
  const p = tab.url ? parseSplunkUrl(tab.url) : null;
  if (!p || tab.id == null) throw new Error(`Can't parse the Splunk tab URL: ${tab.url}`);
  return { tabId: tab.id, origin: p.origin, base: p.base, app: p.app ?? defaultApp };
}

async function call(t: SplunkTarget, path: string, method = 'GET', form?: Record<string, string>) {
  // servicesNS/-/-/... lists objects from every app the user can see; everything else is services/.
  const url = path.startsWith('servicesNS/')
    ? `${t.base}/splunkd/__raw/${path}`
    : `${t.base}/splunkd/__raw/services/${path}`;
  const res = await runInTab(t.tabId, splunkFetchInPage, [url, method, form ?? null], 'ISOLATED');
  let json: any = null;
  try {
    json = JSON.parse(res.text);
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    const msg = json?.messages?.map((m: any) => `${m.type}: ${m.text}`).join('; ') ?? res.text.slice(0, 300);
    const hint =
      res.status === 401 || res.status === 403
        ? res.hasToken
          ? ' Your Splunk session may have expired. Reload or log in to the Splunk tab.'
          : ' No splunkweb_csrf_token cookie was found. Reload the Splunk tab.'
        : '';
    throw new Error(`Splunk ${method} ${path.split('?')[0]} → HTTP ${res.status}: ${msg}.${hint}`);
  }
  if (json == null) throw new Error(`Splunk returned non-JSON for ${path}. The session may have expired.`);
  return json;
}

const abortError = () => new DOMException('Aborted', 'AbortError');

/** Abortable sleep that cleans up its listener either way. */
export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(id);
      reject(abortError());
    };
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** cancel: stop and delete the job. finalize: stop it and keep the results found so far. */
export async function controlJob(t: SplunkTarget, sid: string, action: 'cancel' | 'finalize') {
  await call(t, `search/jobs/${encodeURIComponent(sid)}/control`, 'POST', { action, output_mode: 'json' });
}

export interface SearchOptions {
  spl: string;
  earliest?: string;
  latest?: string;
  maxResults: number;
  timeoutSec: number;
  signal?: AbortSignal;
  /** Return rows as Splunk sent them, without trimming or size budget. For tools that analyse rows in code. */
  unshaped?: boolean;
}

/** Seconds of no polling after which Splunk cancels an unfinished job (covers a closed side panel). */
export const JOB_AUTO_CANCEL_SEC = 90;

export async function runSearch(t: SplunkTarget, o: SearchOptions) {
  const search = normalizeSpl(o.spl);
  const earliest = normalizeSplunkTime(o.earliest) ?? '-24h';
  const latest = normalizeSplunkTime(o.latest) ?? 'now';
  if (o.signal?.aborted) throw abortError();
  const created = await call(t, 'search/jobs', 'POST', {
    search,
    earliest_time: earliest,
    latest_time: latest,
    output_mode: 'json',
    exec_mode: 'normal',
    namespace: t.app,
    // Running jobs count against the user's concurrent-search quota. If we stop polling
    // (side panel closed, extension reloaded), let Splunk cancel the job on its own.
    auto_cancel: String(JOB_AUTO_CANCEL_SEC),
    // Needed for the job's field summary (splunk_field_summary). Splunk Web uses the same value.
    status_buckets: '300',
  });
  const sid: string = created.sid;
  if (!sid) throw new Error('Splunk did not return a search id (sid)');

  const poll = async () => {
    const j = await call(t, `search/jobs/${encodeURIComponent(sid)}?output_mode=json`);
    return (j.entry?.[0]?.content ?? {}) as any;
  };
  const settled = (c: any) => c.isDone || c.isFailed || c.dispatchState === 'FAILED';

  let content: any = {};
  let finalized = false;
  try {
    const deadline = Date.now() + o.timeoutSec * 1000;
    let delay = 500;
    while (true) {
      content = await poll();
      if (settled(content)) break;
      if (Date.now() > deadline) {
        // Stop the job instead of leaving it running, and keep what it found so far.
        await controlJob(t, sid, 'finalize').catch(() => undefined);
        finalized = true;
        for (let i = 0; i < 10 && !settled(content); i++) {
          await sleep(500, o.signal);
          content = await poll();
        }
        break;
      }
      await sleep(delay, o.signal);
      delay = Math.min(delay * 1.5, 3000);
    }
  } catch (e) {
    // Aborted by the user, or polling failed: don't leave the job running.
    controlJob(t, sid, 'cancel').catch(() => undefined);
    throw e;
  }

  const partial = !content.isDone || finalized || !!content.isFinalized;
  const jobMessages = Object.entries(content.messages ?? {}).flatMap(([type, msgs]) =>
    (Array.isArray(msgs) ? msgs : [msgs]).map((m) => `${type}: ${m}`),
  );
  if (content.isFailed || content.dispatchState === 'FAILED') {
    throw new Error(`Splunk search failed (sid ${sid}): ${jobMessages.join('; ') || 'unknown error'}`);
  }
  if (finalized) {
    jobMessages.unshift(
      `WARN: the search hit the ${o.timeoutSec}s timeout and was finalized; results cover only the part of the time range scanned so far. Narrow the search (index, host, terms, time range) rather than retrying it as is.`,
    );
  }

  const endpoint = content.isDone ? 'results' : 'results_preview';
  const r = await call(
    t,
    `search/jobs/${encodeURIComponent(sid)}/${endpoint}?output_mode=json&count=${o.maxResults}`,
  );
  const rows: Array<Record<string, unknown>> = r.results ?? [];
  const { rows: results, droppedForSize, consumed: _consumed, ...shape } = o.unshaped
    ? { rows, droppedForSize: 0, consumed: rows.length }
    : shapeResults(rows, o.maxResults);
  const resultCount = Number(content.resultCount ?? rows.length);
  jobMessages.push(...shapeMessages({ droppedForSize, ...shape }));

  return {
    sid,
    search,
    earliest,
    latest,
    partial,
    finalized,
    dispatchState: content.dispatchState as string | undefined,
    resultCount,
    eventCount: Number(content.eventCount ?? 0),
    scanCount: Number(content.scanCount ?? 0),
    returned: results.length,
    truncated: resultCount > results.length,
    fields: fieldNames(r.fields),
    messages: [...jobMessages, ...(r.messages ?? []).map((m: any) => `${m.type}: ${m.text}`)],
    ...shape,
    results,
    viewUrl: `${t.origin}${t.base}/app/${encodeURIComponent(t.app)}/search?sid=${encodeURIComponent(sid)}`,
  };
}

function fieldNames(fields: unknown): string[] {
  return ((fields as any[]) ?? [])
    .map((f: any) => (typeof f === 'string' ? f : f.name))
    .filter((n: string) => !n.startsWith('_') || n === '_time' || n === '_raw');
}

/** Read more rows from an existing job without running the search again. */
export async function getResults(
  t: SplunkTarget,
  o: { sid: string; offset: number; count: number; fields?: string[]; group?: boolean },
) {
  const job = await call(t, `search/jobs/${encodeURIComponent(o.sid)}?output_mode=json`);
  const content = job.entry?.[0]?.content ?? {};
  const endpoint = content.isDone ? 'results' : 'results_preview';
  const fieldParams = (o.fields ?? []).map((f) => `&f=${encodeURIComponent(f)}`).join('');
  const r = await call(
    t,
    `search/jobs/${encodeURIComponent(o.sid)}/${endpoint}?output_mode=json&offset=${o.offset}&count=${o.count}${fieldParams}`,
  );
  const fetched: Array<Record<string, unknown>> = r.results ?? [];
  const { rows: results, droppedForSize, consumed, ...shape } = shapeResults(fetched, o.count, {
    keepFields: o.fields,
    group: o.group,
  });
  const resultCount = Number(content.resultCount ?? 0);
  return {
    sid: o.sid,
    offset: o.offset,
    returned: results.length,
    resultCount,
    nextOffset: o.offset + consumed < resultCount ? o.offset + consumed : null,
    droppedForSize,
    fields: fieldNames(r.fields),
    messages: [...shapeMessages({ droppedForSize, ...shape }), ...(r.messages ?? []).map((m: any) => `${m.type}: ${m.text}`)],
    ...shape,
    results,
  };
}

/** Top values per field across all events the job scanned, without pulling the events. */
export async function getFieldSummary(t: SplunkTarget, o: { sid: string; fields?: string[]; topN?: number }) {
  const topN = o.topN ?? 5;
  const f = (o.fields ?? []).map((x) => `&f=${encodeURIComponent(x)}`).join('');
  const raw = await call(
    t,
    `search/jobs/${encodeURIComponent(o.sid)}/summary?output_mode=json&top_count=${topN}&min_freq=0${f}`,
  );
  return { sid: o.sid, ...compactFieldSummary(raw, { fields: o.fields, topN }) };
}

/**
 * Parse SPL without running it. parse_only=true keeps Splunk from running subsearches while
 * parsing, so this is safe for any SPL. The parsed command list has macros expanded, so it also
 * shows what a macro really does.
 */
export async function validateSpl(t: SplunkTarget, spl: string) {
  const search = normalizeSpl(spl);
  let raw: any;
  try {
    raw = await call(t, `search/parser?output_mode=json&parse_only=true&q=${encodeURIComponent(search)}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/HTTP 400/.test(msg)) return { valid: false, error: msg.replace(/^Splunk GET search\/parser → HTTP 400: /, '') };
    throw e;
  }
  const commands: any[] = Array.isArray(raw?.commands) ? raw.commands : [];
  const expanded = commands.map((c) => `${c.command ?? ''} ${c.rawargs ?? ''}`.trim()).join(' | ');
  const names = commands.map((c) => String(c.command ?? '').toLowerCase()).filter(Boolean);
  const risky = [...new Set([...riskySplCommands(expanded), ...riskySplCommands(names.map((n) => `| ${n}`).join(' '))])];
  return {
    valid: true,
    commands: names,
    expanded: expanded.length > 4000 ? expanded.slice(0, 4000) + ' …[truncated]' : expanded,
    risky_commands_after_expansion: risky,
  };
}

/** Saved searches, macros, eventtypes or lookups the user can see, across apps. */
export async function listKnowledge(t: SplunkTarget, o: { kind: KnowledgeKind; filter?: string; count?: number }) {
  const count = o.count ?? 25;
  const filter = o.filter?.trim() ? `&search=${encodeURIComponent(o.filter.trim())}` : '';
  const raw = await call(
    t,
    `servicesNS/-/-/${KNOWLEDGE_ENDPOINTS[o.kind]}?output_mode=json&count=${count}${filter}`,
  );
  return {
    kind: o.kind,
    total: Number(raw?.paging?.total ?? raw?.entry?.length ?? 0),
    items: compactKnowledge(o.kind, raw),
  };
}

const AGENT_TAB_KEY = 'splunk:agentTabId';
let agentTabCache: number | undefined;

async function getAgentTabId(): Promise<number | undefined> {
  if (agentTabCache != null) return agentTabCache;
  try {
    const r = await chrome.storage?.session?.get(AGENT_TAB_KEY);
    agentTabCache = (r?.[AGENT_TAB_KEY] as number | undefined) ?? undefined;
  } catch {
    /* session storage unavailable */
  }
  return agentTabCache;
}

async function setAgentTabId(id: number | undefined) {
  agentTabCache = id;
  try {
    await chrome.storage?.session?.set({ [AGENT_TAB_KEY]: id ?? null });
  } catch {
    /* ignore */
  }
}

/** For tests. */
export function resetAgentTab() {
  agentTabCache = undefined;
}

/**
 * Show a finished job in a Splunk tab the agent owns, so the user can see the same results.
 * The user's own Splunk tabs are never navigated: that would throw away a search they were
 * writing. The agent tab opens once, in the background next to the user's tab, and is reused.
 */
export async function showJobInTab(t: SplunkTarget, viewUrl: string): Promise<number | undefined> {
  const existing = await getAgentTabId();
  if (existing != null) {
    const tab = await chrome.tabs.get(existing).catch(() => undefined);
    if (tab?.url && new URL(tab.url).origin === t.origin) {
      await chrome.tabs.update(existing, { url: viewUrl });
      return existing;
    }
  }
  const userTab = await chrome.tabs.get(t.tabId).catch(() => undefined);
  const created = await chrome.tabs.create({
    url: viewUrl,
    active: false,
    ...(userTab ? { windowId: userTab.windowId, index: userTab.index + 1, openerTabId: userTab.id } : {}),
  });
  await setAgentTabId(created.id);
  return created.id;
}

/** Which index, sourcetype and host hold events for some hosts and terms, across every index. */
export async function locateData(
  t: SplunkTarget,
  o: LocateQuery & { earliest?: string; latest?: string; timeoutSec: number; signal?: AbortSignal },
) {
  const clean = cleanLocateQuery(o);
  const run = (q: typeof clean) =>
    runSearch(t, {
      spl: buildLocateSpl(q),
      earliest: o.earliest,
      latest: o.latest,
      maxResults: 50,
      timeoutSec: o.timeoutSec,
      signal: o.signal,
    });
  let res = await run(clean);
  let matchedBy: 'host_field' | 'raw_text' | 'terms' = clean.hosts.length && !clean.hostsAsTerms ? 'host_field' : clean.hosts.length ? 'raw_text' : 'terms';
  const messages = [...res.messages];
  // The host field often holds a relay or load balancer, not the CI: look for the name in the text too.
  if (!res.results.length && clean.hosts.length && !clean.hostsAsTerms) {
    messages.push('INFO: no events had these values in the host field, so the hosts were searched as text tokens.');
    res = await run({ ...clean, hostsAsTerms: true });
    matchedBy = 'raw_text';
    messages.push(...res.messages);
  }
  return {
    sid: res.sid,
    search: res.search,
    earliest: res.earliest,
    latest: res.latest,
    partial: res.partial,
    viewUrl: res.viewUrl,
    searched: { hosts: clean.hosts, terms: clean.terms, indexes: clean.indexes.length ? clean.indexes : 'all you can read' },
    matchedBy,
    ...summarizeLocate(res.results as Array<Record<string, unknown>>),
    messages,
  };
}

/**
 * After a search came back empty: check which part of its scope (index, sourcetype, host) has
 * data in the same window. Best effort: returns null when the search has no index= to check or
 * the check itself fails.
 */
export async function diagnoseEmptySearch(
  t: SplunkTarget,
  o: { spl: string; earliest?: string; latest?: string; timeoutSec: number; signal?: AbortSignal },
): Promise<EmptyDiagnosis | null> {
  const scope = parseBaseScope(o.spl);
  if (!scope) return null;
  try {
    const limit = 1000;
    const res = await runSearch(t, {
      spl: buildScopeCheckSpl(scope, limit),
      earliest: o.earliest,
      latest: o.latest,
      maxResults: limit,
      timeoutSec: o.timeoutSec,
      signal: o.signal,
      unshaped: true,
    });
    return diagnoseEmpty(scope, res.results as Array<Record<string, unknown>>, res.resultCount >= limit || res.partial);
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    return null;
  }
}

/**
 * What a sourcetype's events look like: its real field names with coverage and top values, the
 * fields that usually matter (level, status, error, IDs), and a couple of sample events. Samples
 * the newest events in the window, so it is quick even on busy sourcetypes.
 */
export async function profileSourcetype(
  t: SplunkTarget,
  o: ProfileQuery & { earliest?: string; latest?: string; samples?: number; timeoutSec: number; signal?: AbortSignal },
) {
  const spl = buildProfileSpl(o);
  const samples = o.samples ?? 2;
  const res = await runSearch(t, {
    spl,
    earliest: o.earliest,
    latest: o.latest,
    maxResults: Math.max(1, samples),
    timeoutSec: o.timeoutSec,
    signal: o.signal,
    unshaped: true,
  });
  const base = { sid: res.sid, search: res.search, earliest: res.earliest, latest: res.latest, viewUrl: res.viewUrl };
  if (!res.resultCount) {
    return {
      ...base,
      events_sampled: 0,
      messages: [
        ...res.messages,
        'INFO: no events for this index and sourcetype in the window. Check the names with splunk_locate or splunk_metadata, or widen the time range.',
      ],
    };
  }
  const summary = await getFieldSummary(t, { sid: res.sid, topN: 5 });
  const { event_count: _ec, fields, ...rest } = summary as any;
  const names = Object.keys(fields ?? {});
  const sampleRows = shapeResults(res.results as Array<Record<string, unknown>>, samples, { group: false }).rows.map((r: any) => ({
    _time: r._time,
    host: r.host,
    source: r.source,
    _raw: typeof r._raw === 'string' && r._raw.length > 800 ? r._raw.slice(0, 800) + ' …[truncated]' : r._raw,
  }));
  return {
    ...base,
    events_sampled: res.resultCount,
    key_fields: names.filter(isKeyField),
    fields,
    samples: sampleRows.slice(0, samples),
    messages: res.messages,
    ...(rest.messages ? { summary_messages: rest.messages } : {}),
  };
}
