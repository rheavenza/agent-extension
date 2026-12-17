import { describe, expect, it } from 'vitest';
import { buildBrowserPrompt, buildSystemPrompt } from '../lib/agent/system-prompt';

describe('buildSystemPrompt', () => {
  const p = buildSystemPrompt('', new Date('2026-11-25T12:00:00Z'));

  it('covers the investigation loop, search rules, untrusted data and the report', () => {
    for (const s of ['suggested_window', 'servicenow_related', 'servicenow_get_ci', 'splunk_timeline', 'splunk_locate', 'empty_diagnosis', 'splunk_profile', 'splunk_searches_run', 'splunk_field_summary', 'splunk_validate_spl', 'hypothesis', 'tstats', 'TERM(', 'at most 2', '<untrusted source=', 'Draft work note', 'Confidence'.toLowerCase()]) {
      expect(p.toLowerCase()).toContain(s.toLowerCase());
    }
    expect(p).toContain("Today's date: 2026-11-25");
  });

  it('appends the user instructions only when given', () => {
    expect(p).not.toContain('Additional instructions');
    expect(buildSystemPrompt('  index=app_prod  ')).toContain('# Additional instructions from the user\nindex=app_prod');
  });
});

describe('buildBrowserPrompt', () => {
  const p = buildBrowserPrompt('', new Date('2026-11-25T12:00:00Z'));

  it('covers the snapshot → act loop, media, forms, access and untrusted pages', () => {
    for (const s of ['browser_snapshot', 'navigated: true', 'trusted: true', 'browser_media', 'Next', 'approval', 'Grant access', '<untrusted source=', 'passwords']) {
      expect(p).toContain(s);
    }
    expect(p).not.toContain('Splunk');
    expect(p).toContain("Today's date: 2026-11-25");
  });

  it('appends the user instructions only when given', () => {
    expect(p).not.toContain('Additional instructions');
    expect(buildBrowserPrompt(' prefer 1080p ')).toContain('# Additional instructions from the user\nprefer 1080p');
  });
});
