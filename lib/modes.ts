import type { AgentMode } from './settings';

export interface ModeInfo {
  label: string;
  intro: string;
  suggestions: string[];
  placeholder: string;
  /** Sent when a turn ended without any text, to get a summary instead. */
  summarizePrompt: string;
  /** Tools the model may call in this mode. Every tool stays declared so old chats still render. */
  tools: readonly string[];
}

/** The file workspace is shared: both modes can list, open and search it. */
const WORKSPACE_TOOLS = ['workspace_files', 'workspace_read', 'workspace_search'] as const;

export const INVESTIGATE_TOOLS = [
  'list_tabs',
  'read_page_text',
  'read_servicenow_ticket',
  'servicenow_query',
  'servicenow_get_ci',
  'servicenow_related',
  'servicenow_kb_search',
  'servicenow_attachments',
  'servicenow_read_attachment',
  'servicenow_save_attachment',
  'servicenow_add_note',
  'splunk_search',
  'splunk_get_results',
  'splunk_field_summary',
  'splunk_timeline',
  'splunk_validate_spl',
  'splunk_knowledge',
  'splunk_metadata',
  'splunk_locate',
  'splunk_profile',
  'splunk_searches_run',
  'search_memory',
  'save_memory',
  'rate_memory',
  ...WORKSPACE_TOOLS,
] as const;

export const MEMORY_TOOLS = ['search_memory', 'save_memory', 'rate_memory'] as const;

export const BROWSER_TOOLS = [
  'browser_tabs',
  'browser_snapshot',
  'read_page_text',
  'browser_click',
  'browser_type',
  'browser_select',
  'browser_press_key',
  'browser_scroll',
  'browser_media',
  'browser_navigate',
  'browser_wait',
  'browser_save_file',
  ...WORKSPACE_TOOLS,
] as const;

export const MODES: Record<AgentMode, ModeInfo> = {
  investigate: {
    label: 'SNOW → Splunk',
    intro: "I work in your open ServiceNow and Splunk tabs using the sessions you're already logged in with.",
    suggestions: [
      'Read the ServiceNow ticket open in my tab and find related errors in Splunk.',
      'List the active tickets I opened.',
      'Which Splunk indexes can I search?',
    ],
    placeholder: 'Ask about a ticket, e.g. “Check INC0012345 in Splunk”. Enter sends, Shift+Enter adds a new line.',
    summarizePrompt:
      "Stop investigating. Don't run any more tools. Report what you've found so far: what you checked (with SPL and sids), what you found (or that nothing relevant turned up), what is still unknown, and what to try next.",
    tools: INVESTIGATE_TOOLS,
  },
  browser: {
    label: 'Browser',
    intro:
      'I act on the page you are looking at: click, fill in and submit forms, scroll, play videos and move on to the next one. I ask before submitting, typing into password or payment fields, or leaving the site.',
    suggestions: [
      'What can I do on this page?',
      'Play this video, then go to the next one.',
      'Fill in this form with my details and show me before submitting.',
    ],
    placeholder: 'Tell me what to do on this page, e.g. “Play the next video”. Enter sends, Shift+Enter adds a new line.',
    summarizePrompt:
      "Stop. Don't run any more tools. Summarize what you did on which pages, what worked, what didn't, and what is left to do.",
    tools: BROWSER_TOOLS,
  },
};

export const MODE_IDS = Object.keys(MODES) as AgentMode[];

export const modeInfo = (mode: AgentMode | undefined): ModeInfo => MODES[mode ?? 'investigate'] ?? MODES.investigate;
