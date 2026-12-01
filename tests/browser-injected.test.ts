// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clickInPage,
  describeRefInPage,
  keyInPage,
  mediaInPage,
  selectInPage,
  snapshotInPage,
  typeInPage,
  waitInPage,
} from '../lib/injected/browser';

Element.prototype.scrollIntoView = () => {};

beforeEach(() => {
  delete (window as any).__agentRefs;
  delete (window as any).__agentIds;
  delete (window as any).__agentSeq;
  document.body.innerHTML = `
    <h1>Shop</h1>
    <a href="/next">Next video</a>
    <form id="f">
      <label for="email">Email</label><input id="email" name="email" value="a@b.c">
      <input id="pw" type="password" value="hunter2" aria-label="Password">
      <input name="cc-number" autocomplete="cc-number" aria-label="Card">
      <select id="size"><option value="s">Small</option><option value="l">Large</option></select>
      <button>Place order</button>
    </form>
    <div style="display:none"><button>Hidden</button></div>
    <video src="v.mp4"></video>`;
});

const snap = () => snapshotInPage(100);
const refFor = (name: string) => snap().elements.find((e) => e.name === name)!.ref;

describe('snapshotInPage', () => {
  it('lists visible controls with refs, without touching the DOM or leaking passwords', () => {
    const before = document.body.innerHTML;
    const s = snap();
    expect(s.elements.map((e) => e.name)).toEqual(['Next video', 'Email', 'Password', 'Card', 'size', 'Place order']);
    expect(s.elements.find((e) => e.name === 'size')!.value).toBe('Small');
    expect(s.elements.find((e) => e.name === 'Password')!.value).toBe('[hidden]');
    expect(s.elements.find((e) => e.name === 'Email')).toMatchObject({ tag: 'input', value: 'a@b.c', inForm: true });
    expect(s.media).toHaveLength(1);
    expect(document.body.innerHTML).toBe(before);
    expect(JSON.stringify(s)).not.toContain('hunter2');
  });

  it('keeps refs stable across snapshots', () => {
    expect(snap().elements.map((e) => e.ref)).toEqual(snap().elements.map((e) => e.ref));
  });

  it('caps the list', () => {
    expect(snapshotInPage(2)).toMatchObject({ truncated: true, elements: [{}, {}] });
  });
});

describe('actions by ref', () => {
  it('describes risk-relevant facts', () => {
    expect(describeRefInPage(refFor('Place order'))).toMatchObject({ isSubmit: true, inForm: true });
    expect(describeRefInPage(refFor('Password'))).toMatchObject({ fieldKind: 'password' });
    expect(describeRefInPage(refFor('Card'))).toMatchObject({ fieldKind: 'payment' });
    expect(describeRefInPage(refFor('Next video'))).toMatchObject({ isSubmit: false, href: 'http://localhost:3000/next' });
  });

  it('clicks with DOM events', () => {
    const ref = refFor('Next video');
    const a = document.querySelector('a')!;
    const seen: string[] = [];
    for (const t of ['pointerdown', 'mousedown', 'mouseup', 'click']) a.addEventListener(t, (e) => (seen.push(t), t === 'click' && e.preventDefault()));
    expect(clickInPage(ref, true)).toMatchObject({ ok: true, occluded: false });
    expect(seen).toEqual(['pointerdown', 'mousedown', 'mouseup', 'click']);
  });

  it('only measures (no click) for a trusted click', () => {
    const a = document.querySelector('a')!;
    const click = vi.fn((e: Event) => e.preventDefault());
    a.addEventListener('click', click);
    clickInPage(refFor('Next video'), false);
    expect(click).not.toHaveBeenCalled();
  });

  it('types so a framework value tracker sees the change', () => {
    const input = document.getElementById('email') as HTMLInputElement;
    // What React does: an instance-level value property that records the last value it set.
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
    let tracked = input.value;
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() {
        return proto.get!.call(this);
      },
      set(v) {
        tracked = v;
        proto.set!.call(this, v);
      },
    });
    const events: string[] = [];
    input.addEventListener('input', () => events.push('input'));
    input.addEventListener('change', () => events.push('change'));
    expect(typeInPage(refFor('Email'), 'me@x.io', true, false, false)).toMatchObject({ ok: true, value: 'me@x.io' });
    expect(tracked).toBe('a@b.c'); // the tracker still holds the old value, so the framework sees an edit
    expect(events).toContain('input');
    expect(events.at(-1)).toBe('change');
  });

  it('never echoes a password back', () => {
    expect(typeInPage(refFor('Password'), 'secret', true, false, false)).toMatchObject({ value: '[hidden]' });
  });

  it('submits the form after typing', () => {
    const submit = vi.fn((e: Event) => e.preventDefault());
    document.getElementById('f')!.addEventListener('submit', submit);
    expect(typeInPage(refFor('Email'), 'x', true, true, false)).toMatchObject({ submitted: true });
    expect(submit).toHaveBeenCalledOnce();
  });

  it('selects by visible text', () => {
    expect(selectInPage(refFor('size'), 'large')).toEqual({ ok: true, selected: 'Large' });
    expect((document.getElementById('size') as HTMLSelectElement).value).toBe('l');
    expect(selectInPage(refFor('size'), 'XXL')).toMatchObject({ error: expect.stringContaining('Small | Large') });
  });

  it('Enter in a form field submits it', () => {
    const submit = vi.fn((e: Event) => e.preventDefault());
    document.getElementById('f')!.addEventListener('submit', submit);
    (document.getElementById('email') as HTMLInputElement).focus();
    expect(keyInPage('Enter')).toMatchObject({ target: 'input', submitted: true });
    expect(submit).toHaveBeenCalledOnce();
    expect(describeRefInPage(null)).toMatchObject({ inForm: true });
  });

  it('reports stale refs', () => {
    const ref = refFor('Next video');
    document.body.innerHTML = '<p>new page</p>';
    expect(clickInPage(ref, true)).toEqual({ error: expect.stringContaining('browser_snapshot again') });
    expect(clickInPage('e999', true)).toEqual({ error: expect.stringContaining('browser_snapshot again') });
  });
});

describe('mediaInPage', () => {
  it('plays the video and reports its state', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const r = await mediaInPage(null, 'play', null);
    expect(play).toHaveBeenCalledOnce();
    expect(r).toMatchObject({ ok: true, kind: 'video', ref: expect.stringMatching(/^e\d+$/) });
    expect(r).not.toHaveProperty('needsTrusted');
    play.mockRestore();
  });

  it('flags an autoplay block for the trusted fallback', async () => {
    const err = Object.assign(new Error('no gesture'), { name: 'NotAllowedError' });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(err);
    expect(await mediaInPage(null, 'play', null)).toMatchObject({ needsTrusted: true });
    play.mockRestore();
  });

  it('mutes, seeks and errors without media', async () => {
    expect(await mediaInPage(null, 'mute', null)).toMatchObject({ muted: true });
    document.body.innerHTML = '<p>none</p>';
    expect(await mediaInPage(null, 'status', null)).toMatchObject({ error: expect.stringContaining('No video') });
  });
});

describe('waitInPage', () => {
  it('resolves when text appears and times out otherwise', async () => {
    setTimeout(() => document.body.append('Order confirmed'), 50);
    expect(await waitInPage('text', 'order confirmed', 2000)).toMatchObject({ met: true });
    expect(await waitInPage('selector', '#nope', 300)).toMatchObject({ met: false });
  });
});
