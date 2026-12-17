// Values injected at build time by wxt.config.ts (Vite `define`). In tests and other
// non-WXT contexts they are absent, so fall back to "dev" placeholders.
declare const __APP_VERSION__: string | undefined;
declare const __GIT_COMMIT__: string | undefined;
declare const __BUILD_DATE__: string | undefined;

export interface BuildInfo {
  version: string;
  commit: string;
  builtAt: string;
}

export const BUILD_INFO: BuildInfo = {
  version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0-dev',
  commit: typeof __GIT_COMMIT__ === 'string' ? __GIT_COMMIT__ : 'unknown',
  builtAt: typeof __BUILD_DATE__ === 'string' ? __BUILD_DATE__ : '',
};

/** Short label, e.g. "v0.2.0 · 1a2b3c4". */
export function formatBuildLabel(info: BuildInfo = BUILD_INFO): string {
  return `v${info.version} · ${info.commit}`;
}

/** Full label, e.g. "v0.2.0 · 1a2b3c4 · built 2026-12-17 05:40 UTC". */
export function formatBuildDetails(info: BuildInfo = BUILD_INFO): string {
  const d = info.builtAt ? new Date(info.builtAt) : null;
  const when =
    d && !Number.isNaN(d.getTime()) ? ` · built ${d.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
  return `${formatBuildLabel(info)}${when}`;
}
