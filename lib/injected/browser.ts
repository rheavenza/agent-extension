/**
 * Functions injected into arbitrary pages for browser mode (chrome.scripting.executeScript, ISOLATED
 * world). Like lib/injected/index.ts, each one must be fully self-contained: no imports, no closures
 * over module scope, because only the function's source is serialized into the tab.
 *
 * Element refs ("e12") live in a Map on the isolated world's window. That world lasts as long as
 * the document, is invisible to the page's own scripts, and the DOM is never modified to tag
 * elements. A navigation clears it, so refs from an older snapshot fail with a clear message.
 *
 * Errors are returned as { error } rather than thrown, so the message survives executeScript.
 */

export interface SnapshotElement {
  ref: string;
  tag: string;
  role?: string;
  name: string;
  type?: string;
  value?: string;
  checked?: boolean;
  href?: string;
  inForm?: boolean;
  disabled?: boolean;
  offscreen?: boolean;
}

export interface MediaState {
  ref: string;
  kind: 'video' | 'audio';
  paused: boolean;
  ended: boolean;
  muted: boolean;
  volume: number;
  currentTime: number;
  duration: number | null;
  playbackRate: number;
  point: { x: number; y: number } | null;
}

export interface Snapshot {
  url: string;
  title: string;
  scroll: { y: number; maxY: number };
  elements: SnapshotElement[];
  media: MediaState[];
  truncated: boolean;
}

export type InPageError = { error: string };

/** The interactive elements and media on the page, each with a ref the other tools act on. */
export function snapshotInPage(maxItems: number): Snapshot {
  const w = window as any;
  const refs: Map<string, WeakRef<Element>> = (w.__agentRefs ??= new Map());
  const ids: WeakMap<Element, string> = (w.__agentIds ??= new WeakMap());
  const refOf = (el: Element) => {
    let id = ids.get(el);
    if (!id || refs.get(id)?.deref() !== el) {
      w.__agentSeq = (w.__agentSeq ?? 0) + 1;
      id = `e${w.__agentSeq}`;
      ids.set(el, id);
      refs.set(id, new WeakRef(el));
    }
    return id;
  };
  const clip = (s: string | null | undefined, n = 80) => {
    const t = (s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
  };
  const nameOf = (el: Element): string => {
    const aria = el.getAttribute('aria-label');
    if (aria) return clip(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by
        .split(/\s+/)
        .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? '')
        .join(' ');
      if (t.trim()) return clip(t);
    }
    const labels = (el as HTMLInputElement).labels;
    if (labels?.length) return clip(Array.from(labels).map((l) => l.textContent).join(' '));
    const attr = el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt');
    if (attr) return clip(attr);
    if (el instanceof HTMLInputElement && /^(submit|button|reset)$/.test(el.type)) return clip(el.value);
    // A field's text content is its value or its options, not a name.
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      return clip(el.getAttribute('name') || el.id);
    }
    const img = el.querySelector('img[alt]');
    const text = clip(el.textContent);
    return text || clip(img?.getAttribute('alt')) || clip(el.getAttribute('name'));
  };
  const INTERACTIVE_ROLES = /^(button|link|tab|menuitem|menuitemcheckbox|menuitemradio|checkbox|radio|switch|option|combobox|textbox|searchbox|slider)$/;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD']);
  const isInteractive = (el: Element) => {
    const tag = el.tagName;
    if (tag === 'A') return (el as HTMLAnchorElement).hasAttribute('href');
    if (tag === 'INPUT') return (el as HTMLInputElement).type !== 'hidden';
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
    const role = el.getAttribute('role');
    if (role && INTERACTIVE_ROLES.test(role)) return true;
    if ((el as HTMLElement).isContentEditable && !(el.parentElement as HTMLElement | null)?.isContentEditable) return true;
    return el.hasAttribute('onclick');
  };
  const hidden = (el: Element) => {
    if ((el as HTMLElement).hidden || el.getAttribute('aria-hidden') === 'true') return true;
    const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
    return !!cs && (cs.display === 'none' || cs.visibility === 'hidden');
  };
  const offscreen = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return undefined; // unknown (no layout)
    return r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth;
  };
  const point = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width || r.height ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  };

  const elements: SnapshotElement[] = [];
  const media: MediaState[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      if (SKIP.has(el.tagName.toUpperCase()) || hidden(el)) return;
      if (el instanceof HTMLMediaElement) {
        media.push({
          ref: refOf(el),
          kind: el instanceof HTMLVideoElement ? 'video' : 'audio',
          paused: el.paused,
          ended: el.ended,
          muted: el.muted,
          volume: el.volume,
          currentTime: Math.round(el.currentTime),
          duration: Number.isFinite(el.duration) ? Math.round(el.duration) : null,
          playbackRate: el.playbackRate,
          point: point(el),
        });
      } else if (isInteractive(el)) {
        const input = el as HTMLInputElement;
        const item: SnapshotElement = { ref: refOf(el), tag: el.tagName.toLowerCase(), name: nameOf(el) };
        const role = el.getAttribute('role');
        if (role) item.role = role;
        if (el instanceof HTMLInputElement) item.type = input.type;
        if (el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(input.type)) item.checked = input.checked;
        else if (el instanceof HTMLInputElement && input.type === 'password') item.value = input.value ? '[hidden]' : '';
        else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          if (input.value) item.value = clip(input.value, 120);
        } else if (el instanceof HTMLSelectElement) item.value = clip(el.selectedOptions[0]?.text ?? '');
        if (el instanceof HTMLAnchorElement) item.href = el.href;
        if ((el as HTMLInputElement).form || el.closest('form')) item.inForm = true;
        if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
        const off = offscreen(el);
        if (off) item.offscreen = true;
        elements.push(item);
        // A link or button's own text is its name; its children are rarely separate targets.
        if (el.tagName === 'A' || el.tagName === 'BUTTON' || el.tagName === 'SELECT') {
          if (el.shadowRoot) walk(el.shadowRoot);
          return;
        }
      }
      if (el instanceof HTMLIFrameElement) {
        try {
          if (el.contentDocument?.body) walk(el.contentDocument.body);
        } catch {
          /* cross-origin */
        }
        return;
      }
      if (el.shadowRoot) walk(el.shadowRoot);
    } else if (node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    for (const child of Array.from(node.childNodes)) walk(child);
  };
  walk(document.body);

  let list = elements;
  const truncated = list.length > maxItems;
  if (truncated) {
    // Keep what is on screen first; the model can scroll for the rest.
    list = [...list.filter((e) => !e.offscreen), ...list.filter((e) => e.offscreen)].slice(0, maxItems);
  }
  const se = document.scrollingElement ?? document.documentElement;
  return {
    url: location.href,
    title: document.title,
    scroll: { y: Math.round(se.scrollTop), maxY: Math.max(0, Math.round(se.scrollHeight - se.clientHeight)) },
    elements: list,
    media,
    truncated,
  };
}

/** What an element (or, with ref null, the focused element) is: used to decide whether an action needs approval. */
export function describeRefInPage(ref: string | null):
  | { tag: string; name: string; isSubmit: boolean; inForm: boolean; fieldKind: 'password' | 'payment' | 'other'; href: string | null }
  | InPageError {
  let el: Element | null;
  if (ref == null) {
    el = document.activeElement;
    while (el) {
      const inner: Element | null | undefined =
        el.shadowRoot?.activeElement ?? (el instanceof HTMLIFrameElement ? safeDoc(el)?.activeElement : null);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (!el) return { tag: 'body', name: '', isSubmit: false, inForm: false, fieldKind: 'other', href: null };
  } else {
    el = ((window as any).__agentRefs as Map<string, WeakRef<Element>> | undefined)?.get(ref)?.deref() ?? null;
    if (!el || !el.isConnected) return { error: `Element ${ref} is gone or the page changed. Call browser_snapshot again.` };
  }
  function safeDoc(f: HTMLIFrameElement) {
    try {
      return f.contentDocument;
    } catch {
      return null;
    }
  }
  const input = el as HTMLInputElement;
  const form = input.form ?? el.closest('form');
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  const isSubmit =
    (tag === 'button' && !!form && (type === '' || type === 'submit')) ||
    (tag === 'input' && (type === 'submit' || type === 'image'));
  const hint = [el.getAttribute('autocomplete'), el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')]
    .filter(Boolean)
    .join(' ');
  const fieldKind =
    tag === 'input' && type === 'password'
      ? 'password'
      : /\bcc-|card.?(num|number|no)|\bcvv|\bcvc|security.?code|\biban\b|expir/i.test(hint)
        ? 'payment'
        : 'other';
  const link = el.closest('a[href]') as HTMLAnchorElement | null;
  const name = (el.getAttribute('aria-label') || el.textContent || input.value || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return { tag, name, isSubmit, inForm: !!form, fieldKind, href: link?.href ?? null };
}

/**
 * Scrolls the element into view and returns its center in top-level viewport coordinates (for a
 * trusted click). With synthetic, also clicks it with DOM events.
 */
export function clickInPage(
  ref: string,
  synthetic: boolean,
): { ok: true; point: { x: number; y: number } | null; occluded: boolean; coveredBy?: string } | InPageError {
  const el = ((window as any).__agentRefs as Map<string, WeakRef<Element>> | undefined)?.get(ref)?.deref();
  if (!el || !el.isConnected) return { error: `Element ${ref} is gone or the page changed. Call browser_snapshot again.` };
  if ((el as HTMLButtonElement).disabled) return { error: `Element ${ref} is disabled.` };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  let x = r.left + r.width / 2;
  let y = r.top + r.height / 2;
  let occluded = false;
  let coveredBy: string | undefined;
  if (r.width || r.height) {
    const root = el.getRootNode() as Document | ShadowRoot;
    const from = typeof (root as any).elementFromPoint === 'function' ? root : el.ownerDocument;
    const top = typeof from.elementFromPoint === 'function' ? from.elementFromPoint(x, y) : null;
    if (top && top !== el && !el.contains(top) && !top.contains(el)) {
      occluded = true;
      coveredBy = `${top.tagName.toLowerCase()}${top.id ? '#' + top.id : ''} "${(top.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)}"`;
    }
  }
  // Same-origin iframes: shift into the top-level viewport.
  let win: Window | null = el.ownerDocument.defaultView;
  while (win && win !== window && win.frameElement) {
    const fr = win.frameElement.getBoundingClientRect();
    x += fr.left + (win.frameElement as HTMLElement).clientLeft;
    y += fr.top + (win.frameElement as HTMLElement).clientTop;
    win = win.parent;
  }
  if (synthetic) {
    const opts = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0 };
    const P = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    (el as HTMLElement).focus?.({ preventScroll: true });
    el.dispatchEvent(new P('pointerdown', { ...opts, pointerType: 'mouse', isPrimary: true } as PointerEventInit));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new P('pointerup', { ...opts, pointerType: 'mouse', isPrimary: true } as PointerEventInit));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    (el as HTMLElement).click();
  }
  return { ok: true, point: r.width || r.height ? { x: Math.round(x), y: Math.round(y) } : null, occluded, ...(coveredBy ? { coveredBy } : {}) };
}

/**
 * Types into an input, textarea or contenteditable so frameworks see it (native value setter plus
 * input/change events). With focusOnly, only focuses (and clears) it for trusted typing.
 */
export function typeInPage(
  ref: string,
  text: string,
  clear: boolean,
  submit: boolean,
  focusOnly: boolean,
): { ok: true; value: string; submitted: boolean } | InPageError {
  const el = ((window as any).__agentRefs as Map<string, WeakRef<Element>> | undefined)?.get(ref)?.deref() as HTMLElement | undefined;
  if (!el || !el.isConnected) return { error: `Element ${ref} is gone or the page changed. Call browser_snapshot again.` };
  const isField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
  if (!isField && !el.isContentEditable) return { error: `Element ${ref} (${el.tagName.toLowerCase()}) is not a text field.` };
  if ((el as HTMLInputElement).disabled || (el as HTMLInputElement).readOnly) return { error: `Element ${ref} is disabled or read-only.` };
  el.scrollIntoView({ block: 'center' });
  el.focus();
  const setValue = (v: string) => {
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc?.set) desc.set.call(el, v);
    else (el as HTMLInputElement).value = v;
  };
  if (isField) {
    const f = el as HTMLInputElement;
    if (clear) {
      setValue('');
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
    if (!focusOnly) {
      setValue(f.value + text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } else {
    if (clear) {
      const sel = el.ownerDocument.getSelection();
      sel?.selectAllChildren(el);
      if (!el.ownerDocument.execCommand?.('delete')) el.textContent = '';
    }
    if (!focusOnly && !el.ownerDocument.execCommand?.('insertText', false, text)) {
      el.textContent = (el.textContent ?? '') + text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    }
  }
  let submitted = false;
  if (submit && !focusOnly) {
    const form = (el as HTMLInputElement).form ?? el.closest('form');
    const key = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    const go = el.dispatchEvent(new KeyboardEvent('keydown', key));
    el.dispatchEvent(new KeyboardEvent('keypress', key));
    el.dispatchEvent(new KeyboardEvent('keyup', key));
    if (go && form && !(el instanceof HTMLTextAreaElement)) {
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
    }
    submitted = true;
  }
  const value = el instanceof HTMLInputElement && el.type === 'password' ? '[hidden]' : (isField ? (el as HTMLInputElement).value : el.textContent ?? '').slice(0, 200);
  return { ok: true, value, submitted };
}

/** Picks an option of a <select> by value or visible text (case-insensitive). */
export function selectInPage(ref: string, value: string): { ok: true; selected: string } | InPageError {
  const el = ((window as any).__agentRefs as Map<string, WeakRef<Element>> | undefined)?.get(ref)?.deref();
  if (!el || !el.isConnected) return { error: `Element ${ref} is gone or the page changed. Call browser_snapshot again.` };
  if (!(el instanceof HTMLSelectElement)) return { error: `Element ${ref} is not a <select>. Click it instead, then click the option.` };
  const want = value.trim().toLowerCase();
  const opts = Array.from(el.options);
  const opt =
    opts.find((o) => o.value === value) ??
    opts.find((o) => o.text.trim().toLowerCase() === want) ??
    opts.find((o) => o.text.trim().toLowerCase().includes(want));
  if (!opt) return { error: `No option matches "${value}". Options: ${opts.map((o) => o.text.trim()).slice(0, 30).join(' | ')}` };
  el.focus();
  el.value = opt.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, selected: opt.text.trim() };
}

/** Sends a key to the focused element (or the page). Enter in a form field submits the form. */
export function keyInPage(key: string): { ok: true; target: string; submitted: boolean } {
  let el: Element | null = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  const target = (el && el !== document.body ? el : document.body) as HTMLElement;
  const CODES: Record<string, [string, number]> = {
    Enter: ['Enter', 13],
    Escape: ['Escape', 27],
    Tab: ['Tab', 9],
    ' ': ['Space', 32],
    Backspace: ['Backspace', 8],
    ArrowLeft: ['ArrowLeft', 37],
    ArrowUp: ['ArrowUp', 38],
    ArrowRight: ['ArrowRight', 39],
    ArrowDown: ['ArrowDown', 40],
    PageUp: ['PageUp', 33],
    PageDown: ['PageDown', 34],
    Home: ['Home', 36],
    End: ['End', 35],
  };
  const [code, keyCode] = CODES[key] ?? [key.length === 1 ? `Key${key.toUpperCase()}` : key, key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0];
  const init = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true };
  const go = target.dispatchEvent(new KeyboardEvent('keydown', init));
  if (key.length === 1 || key === 'Enter') target.dispatchEvent(new KeyboardEvent('keypress', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
  let submitted = false;
  if (go && key === 'Enter' && target instanceof HTMLInputElement && target.form) {
    if (typeof target.form.requestSubmit === 'function') target.form.requestSubmit();
    else target.form.submit();
    submitted = true;
  }
  return { ok: true, target: target.tagName.toLowerCase(), submitted };
}

/** Scrolls the page (or its main scrolling container), or brings one element into view. */
export function scrollInPage(
  direction: 'up' | 'down' | 'top' | 'bottom' | null,
  ref: string | null,
  screens: number,
): { ok: true; y: number; maxY: number; atBottom: boolean } | InPageError {
  if (ref) {
    const el = ((window as any).__agentRefs as Map<string, WeakRef<Element>> | undefined)?.get(ref)?.deref();
    if (!el || !el.isConnected) return { error: `Element ${ref} is gone or the page changed. Call browser_snapshot again.` };
    el.scrollIntoView({ block: 'center' });
  }
  let box: Element = document.scrollingElement ?? document.documentElement;
  if (box.scrollHeight <= box.clientHeight + 1) {
    // Apps that scroll an inner pane (mail, chat, dashboards): use the largest scrollable element.
    let best: Element | null = null;
    let area = 0;
    for (const el of Array.from(document.querySelectorAll('*'))) {
      if (el.scrollHeight <= el.clientHeight + 1) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy !== 'auto' && oy !== 'scroll') continue;
      const a = el.clientWidth * el.clientHeight;
      if (a > area) {
        area = a;
        best = el;
      }
    }
    if (best) box = best;
  }
  if (!ref && direction) {
    const page = Math.max(100, box.clientHeight || innerHeight) * screens;
    const top =
      direction === 'top' ? 0 : direction === 'bottom' ? box.scrollHeight : box.scrollTop + (direction === 'down' ? page : -page);
    box.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
  }
  const maxY = Math.max(0, box.scrollHeight - box.clientHeight);
  return { ok: true, y: Math.round(box.scrollTop), maxY: Math.round(maxY), atBottom: box.scrollTop >= maxY - 2 };
}

/**
 * Controls a <video>/<audio>: the one given by ref, else the one playing, else the largest video.
 * play() blocked by the autoplay policy comes back as needsTrusted (a real click lifts it).
 */
export async function mediaInPage(
  ref: string | null,
  action: 'play' | 'pause' | 'seek' | 'skip' | 'mute' | 'unmute' | 'volume' | 'rate' | 'status',
  value: number | null,
): Promise<(MediaState & { ok: true; needsTrusted?: boolean; note?: string }) | InPageError> {
  const w = window as any;
  const refs: Map<string, WeakRef<Element>> = (w.__agentRefs ??= new Map());
  const ids: WeakMap<Element, string> = (w.__agentIds ??= new WeakMap());
  const all: HTMLMediaElement[] = [];
  const collect = (doc: Document) => {
    all.push(...Array.from(doc.querySelectorAll<HTMLMediaElement>('video, audio')));
    for (const f of Array.from(doc.querySelectorAll('iframe'))) {
      try {
        if (f.contentDocument) collect(f.contentDocument);
      } catch {
        /* cross-origin */
      }
    }
  };
  let el: HTMLMediaElement | undefined;
  if (ref) {
    const found = refs.get(ref)?.deref();
    if (!found || !found.isConnected) return { error: `Element ${ref} is gone or the page changed. Call browser_snapshot again.` };
    if (!(found instanceof HTMLMediaElement)) return { error: `Element ${ref} is not a video or audio element.` };
    el = found;
  } else {
    collect(document);
    const area = (m: HTMLMediaElement) => {
      const r = m.getBoundingClientRect();
      return r.width * r.height;
    };
    el = all.find((m) => !m.paused && !m.ended) ?? [...all].sort((a, b) => area(b) - area(a))[0];
    if (!el) return { error: 'No video or audio element on this page (it may be in a cross-origin frame). Use browser_snapshot to find a play button instead.' };
  }
  let id = ids.get(el);
  if (!id || refs.get(id)?.deref() !== el) {
    w.__agentSeq = (w.__agentSeq ?? 0) + 1;
    id = `e${w.__agentSeq}`;
    ids.set(el, id);
    refs.set(id, new WeakRef(el));
  }
  let needsTrusted = false;
  let note: string | undefined;
  const v = value ?? 0;
  switch (action) {
    case 'play':
      try {
        await el.play();
      } catch (e) {
        if ((e as Error)?.name === 'NotAllowedError') needsTrusted = true;
        else note = `play() failed: ${(e as Error)?.message ?? e}`;
      }
      break;
    case 'pause':
      el.pause();
      break;
    case 'seek':
      el.currentTime = Math.max(0, v);
      break;
    case 'skip':
      el.currentTime = Math.max(0, el.currentTime + v);
      break;
    case 'mute':
      el.muted = true;
      break;
    case 'unmute':
      el.muted = false;
      break;
    case 'volume':
      el.volume = Math.min(1, Math.max(0, v));
      if (v > 0) el.muted = false;
      break;
    case 'rate':
      el.playbackRate = Math.min(4, Math.max(0.25, v || 1));
      break;
  }
  const r = el.getBoundingClientRect();
  return {
    ok: true,
    ref: id,
    kind: el instanceof HTMLVideoElement ? 'video' : 'audio',
    paused: el.paused,
    ended: el.ended,
    muted: el.muted,
    volume: el.volume,
    currentTime: Math.round(el.currentTime),
    duration: Number.isFinite(el.duration) ? Math.round(el.duration) : null,
    playbackRate: el.playbackRate,
    point: r.width || r.height ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null,
    ...(needsTrusted ? { needsTrusted } : {}),
    ...(note ? { note } : {}),
  };
}

/** Waits until a condition on the page holds, or the timeout passes. */
export async function waitInPage(
  condition: 'text' | 'text-gone' | 'selector' | 'selector-gone' | 'media-ended',
  value: string,
  timeoutMs: number,
): Promise<{ met: boolean; waitedMs: number } | InPageError> {
  if (condition !== 'media-ended' && !value) return { error: `Condition ${condition} needs a value.` };
  const media = Array.from(document.querySelectorAll<HTMLMediaElement>('video, audio'));
  const watched = media.find((m) => !m.paused && !m.ended) ?? media[0];
  if (condition === 'media-ended' && !watched) return { error: 'No video or audio element on this page.' };
  const check = () => {
    const text = () => (document.body as HTMLElement).innerText ?? document.body.textContent ?? '';
    switch (condition) {
      case 'text':
        return text().toLowerCase().includes(value.toLowerCase());
      case 'text-gone':
        return !text().toLowerCase().includes(value.toLowerCase());
      case 'selector':
        return !!document.querySelector(value);
      case 'selector-gone':
        return !document.querySelector(value);
      case 'media-ended':
        // A site that swaps the element out (or moves to the next video) also counts as ended.
        return watched!.ended || !watched!.isConnected;
    }
  };
  const start = Date.now();
  try {
    while (!check()) {
      if (Date.now() - start >= timeoutMs) return { met: false, waitedMs: Date.now() - start };
      await new Promise((r) => setTimeout(r, 250));
    }
  } catch (e) {
    return { error: `Invalid condition: ${(e as Error).message}` };
  }
  return { met: true, waitedMs: Date.now() - start };
}
