export type ProviderId = 'anthropic' | 'openai' | 'nim';
export type AgentMode = 'investigate' | 'browser';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ProviderConfig {
  apiKey: string;
  model: string;
  baseURL: string;
}

export interface Settings {
  /** investigate: ServiceNow ticket → Splunk logs. browser: act on any web page. */
  mode: AgentMode;
  provider: ProviderId;
  providers: Record<ProviderId, ProviderConfig>;
  /** Anthropic only. */
  effort: Effort;
  /** Anthropic only: server-side refusal fallback (beta). */
  anthropicFallbacks: boolean;
  /** Match patterns, e.g. https://*.service-now.com/* */
  servicenowPatterns: string[];
  splunkPatterns: string[];
  splunkDefaultApp: string;
  /** Search macros that may run without approval, e.g. "cim_Authentication_indexes" or "my_macro(2)". */
  splunkTrustedMacros: string[];
  splunkMaxResults: number;
  splunkSearchTimeoutSec: number;
  /** Show each finished job (?sid=) in a background Splunk tab the agent owns, so you can see it. */
  splunkSyncTab: boolean;
  /** Browser mode: fall back to trusted input through chrome.debugger when a page ignores synthetic events. */
  browserTrustedInput: boolean;
  /** Let the agent recall saved playbook notes and propose new ones (SNOW → Splunk mode). */
  memoryEnabled: boolean;
  /** Offer to save a note after each successful investigation (otherwise only when asked). */
  memoryAutoOffer: boolean;
  maxSteps: number;
  /** Wall-clock budget per turn; when it runs out the agent must report what it has. */
  maxMinutes: number;
  extraInstructions: string;
}

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  nim: 'NVIDIA NIM',
};

export const DEFAULT_SETTINGS: Settings = {
  mode: 'investigate',
  provider: 'anthropic',
  providers: {
    anthropic: { apiKey: '', model: 'claude-opus-5-5', baseURL: 'https://api.anthropic.com/v1' },
    openai: { apiKey: '', model: 'gpt-5', baseURL: 'https://api.openai.com/v1' },
    nim: { apiKey: '', model: 'meta/llama-3.3-70b-instruct', baseURL: 'https://integrate.api.nvidia.com/v1' },
  },
  effort: 'high',
  anthropicFallbacks: true,
  servicenowPatterns: ['https://*.service-now.com/*'],
  splunkPatterns: ['https://*.splunkcloud.com/*'],
  splunkDefaultApp: 'search',
  splunkTrustedMacros: [],
  splunkMaxResults: 50,
  splunkSearchTimeoutSec: 120,
  splunkSyncTab: true,
  browserTrustedInput: false,
  memoryEnabled: true,
  memoryAutoOffer: true,
  maxSteps: 25,
  maxMinutes: 8,
  extraInstructions: '',
};

const KEY = 'settings';

export function mergeSettings(stored: Partial<Settings> | undefined): Settings {
  const s = stored ?? {};
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    providers: {
      anthropic: { ...DEFAULT_SETTINGS.providers.anthropic, ...s.providers?.anthropic },
      openai: { ...DEFAULT_SETTINGS.providers.openai, ...s.providers?.openai },
      nim: { ...DEFAULT_SETTINGS.providers.nim, ...s.providers?.nim },
    },
  };
}

export async function loadSettings(): Promise<Settings> {
  const r = await chrome.storage.local.get(KEY);
  return mergeSettings(r[KEY] as Partial<Settings> | undefined);
}

export async function saveSettings(s: Settings): Promise<void> {
  await chrome.storage.local.set({ [KEY]: s });
}

export function onSettingsChanged(cb: (s: Settings) => void): () => void {
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === 'local' && changes[KEY]) cb(mergeSettings(changes[KEY].newValue as Partial<Settings>));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

/** Every origin pattern the extension needs host permission for under these settings. */
export function requiredOrigins(s: Settings): string[] {
  const out = new Set<string>([...s.servicenowPatterns, ...s.splunkPatterns]);
  for (const p of Object.values(s.providers)) {
    try {
      if (p.baseURL) out.add(`${new URL(p.baseURL).origin}/*`);
    } catch {
      /* ignore invalid URL */
    }
  }
  return [...out];
}
