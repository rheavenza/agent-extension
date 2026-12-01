/**
 * Trusted input through the Chrome DevTools Protocol (chrome.debugger). Pages see these events as
 * real user input (isTrusted), which lifts autoplay blocks and works on sites that ignore
 * synthetic events. Chrome shows an "is debugging this browser" bar while attached, so each call
 * attaches, sends its events and detaches right away.
 */

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export async function hasDebuggerPermission(): Promise<boolean> {
  try {
    return await chrome.permissions.contains({ permissions: ['debugger'] });
  } catch {
    return false;
  }
}

/** Throws a message the model can relay when trusted input isn't available. */
export async function ensureTrustedInput(enabled: boolean): Promise<void> {
  if (!enabled) {
    throw new Error(
      'Trusted input is off. Ask the user to turn on "Trusted input fallback" in Settings → Browser agent, or to do this step themselves.',
    );
  }
  if (!chrome.debugger || !(await hasDebuggerPermission())) {
    throw new Error('Trusted input is on but the debugger API is unavailable. Ask the user to reload the extension.');
  }
}

export async function withDebugger<T>(tabId: number, fn: (send: Send) => Promise<T>): Promise<T> {
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // DevTools open on the tab (or another debugger) blocks attaching.
    if (!/already attached/i.test(msg)) throw new Error(`Could not attach for trusted input: ${msg}. Close DevTools on this tab and retry.`);
  }
  try {
    return await fn((method, params) => chrome.debugger.sendCommand(target, method, params) as Promise<unknown>);
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

export function trustedClick(tabId: number, p: { x: number; y: number }) {
  return withDebugger(tabId, async (send) => {
    const base = { x: p.x, y: p.y, button: 'left', clickCount: 1 };
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    await send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' });
    await send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' });
  });
}

const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Escape: { code: 'Escape', vk: 27 },
  Tab: { code: 'Tab', vk: 9 },
  ' ': { code: 'Space', vk: 32, text: ' ' },
  Backspace: { code: 'Backspace', vk: 8 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
};

async function sendKey(send: Send, key: string) {
  const k = KEYS[key] ?? (key.length === 1 ? { code: `Key${key.toUpperCase()}`, vk: key.toUpperCase().charCodeAt(0), text: key } : null);
  if (!k) throw new Error(`Unsupported key: ${key}`);
  const common = { key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
  await send('Input.dispatchKeyEvent', { ...common, type: k.text ? 'keyDown' : 'rawKeyDown', ...(k.text ? { text: k.text } : {}) });
  await send('Input.dispatchKeyEvent', { ...common, type: 'keyUp' });
}

export function trustedKey(tabId: number, key: string) {
  return withDebugger(tabId, (send) => sendKey(send, key));
}

/** Inserts text into the focused element, then optionally presses Enter. */
export function trustedType(tabId: number, text: string, pressEnter = false) {
  return withDebugger(tabId, async (send) => {
    if (text) await send('Input.insertText', { text });
    if (pressEnter) await sendKey(send, 'Enter');
  });
}
