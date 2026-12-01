import { describe, expect, it } from 'vitest';
import { browserApprovalReasons, grantOriginFromReason, grantReason, joinReasons, type ElementInfo } from '../lib/browser/approval';
import { normalizeNavUrl, originOf, restrictedReason } from '../lib/browser/site';

const el = (over: Partial<ElementInfo> = {}): ElementInfo => ({
  tag: 'button',
  name: 'Go',
  isSubmit: false,
  inForm: false,
  fieldKind: 'other',
  href: null,
  ...over,
});
const here = 'https://shop.example';

describe('browserApprovalReasons', () => {
  it('lets ordinary clicks, typing and keys through', () => {
    expect(browserApprovalReasons({ tool: 'click', el: el() }, here)).toEqual([]);
    expect(browserApprovalReasons({ tool: 'click', el: el({ tag: 'a', href: `${here}/next` }) }, here)).toEqual([]);
    expect(browserApprovalReasons({ tool: 'type', el: el({ tag: 'input' }), submit: false }, here)).toEqual([]);
    expect(browserApprovalReasons({ tool: 'key', key: 'Escape', focus: el({ inForm: true }) }, here)).toEqual([]);
    expect(browserApprovalReasons({ tool: 'key', key: 'Enter', focus: el() }, here)).toEqual([]);
  });

  it('flags submits, sensitive fields and leaving the site', () => {
    expect(browserApprovalReasons({ tool: 'click', el: el({ isSubmit: true, name: 'Place order' }) }, here)[0]).toBe(
      'Submits a form ("Place order")',
    );
    expect(browserApprovalReasons({ tool: 'click', el: el({ tag: 'a', href: 'https://evil.example/x' }) }, here)).toEqual([
      'Opens https://evil.example, leaving https://shop.example',
    ]);
    expect(browserApprovalReasons({ tool: 'type', el: el({ fieldKind: 'password' }), submit: false }, here)).toEqual([
      'Types into a password field',
    ]);
    expect(browserApprovalReasons({ tool: 'type', el: el({ fieldKind: 'payment' }), submit: true }, here)).toHaveLength(2);
    expect(browserApprovalReasons({ tool: 'type', el: null, submit: true }, here)).toEqual(['Submits the form after typing']);
    expect(browserApprovalReasons({ tool: 'key', key: 'Enter', focus: el({ inForm: true }) }, here)).toHaveLength(1);
    expect(browserApprovalReasons({ tool: 'navigate', url: 'https://other.example/' }, here)).toHaveLength(1);
    expect(browserApprovalReasons({ tool: 'navigate', url: `${here}/cart` }, here)).toEqual([]);
  });
});

describe('grant reasons', () => {
  it('round-trips the origin, alone or joined with risks', () => {
    expect(grantOriginFromReason(grantReason(here))).toBe(here);
    expect(grantOriginFromReason(joinReasons('http://localhost:3000', ['Submits a form']))).toBe('http://localhost:3000');
    expect(grantOriginFromReason(joinReasons('https://a.b.example', []))).toBe('https://a.b.example');
    expect(grantOriginFromReason('Submits a form')).toBeNull();
    expect(joinReasons(null, [])).toBeNull();
  });
});

describe('site helpers', () => {
  it('only treats http(s) pages as scriptable', () => {
    expect(originOf('https://x.example/a?b')).toBe('https://x.example');
    expect(originOf('chrome://settings')).toBeNull();
    expect(restrictedReason('https://x.example/')).toBeNull();
    expect(restrictedReason('chrome://extensions')).toMatch(/chrome:/);
    expect(restrictedReason('https://chromewebstore.google.com/detail/x')).toMatch(/store/);
    expect(restrictedReason('https://chrome.google.com/webstore/x')).toMatch(/store/);
    expect(restrictedReason('file:///etc/passwd')).toMatch(/file:/);
  });

  it('normalizes navigation URLs and refuses other schemes', () => {
    expect(normalizeNavUrl('example.com/a')).toBe('https://example.com/a');
    expect(() => normalizeNavUrl('javascript:alert(1)')).toThrow(/http/);
    expect(() => normalizeNavUrl('file:///etc/passwd')).toThrow(/http/);
    expect(normalizeNavUrl('/cart?x=1', 'https://shop.example/item')).toBe('https://shop.example/cart?x=1');
    expect(() => normalizeNavUrl('/cart')).toThrow(/Relative/);
    expect(normalizeNavUrl('//cdn.example/a')).toBe('https://cdn.example/a');
  });
});
