import { describe, expect, it } from 'vitest';
import { BUILD_INFO, formatBuildDetails, formatBuildLabel } from '../lib/build-info';

describe('build info', () => {
  it('falls back to dev placeholders when not injected', () => {
    expect(BUILD_INFO).toEqual({ version: '0.0.0-dev', commit: 'unknown', builtAt: '' });
    expect(formatBuildDetails()).toBe('v0.0.0-dev · unknown');
  });

  it('formats version, commit and build time', () => {
    const info = { version: '0.2.0', commit: '1a2b3c4', builtAt: '2026-12-17T05:40:12.345Z' };
    expect(formatBuildLabel(info)).toBe('v0.2.0 · 1a2b3c4');
    expect(formatBuildDetails(info)).toBe('v0.2.0 · 1a2b3c4 · built 2026-12-17 05:40 UTC');
  });

  it('ignores an invalid build date', () => {
    expect(formatBuildDetails({ version: '1.0.0', commit: 'abc', builtAt: 'nope' })).toBe('v1.0.0 · abc');
  });
});
