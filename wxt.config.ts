import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

// Short commit hash of the build, with "-dirty" when there are uncommitted changes,
// so the side panel can tell exactly which code is installed.
function gitCommit(): string {
  try {
    const hash = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const dirty = execSync('git status --porcelain', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return dirty ? `${hash}-dirty` : hash;
  } catch {
    return 'unknown';
  }
}

const commit = gitCommit();
const buildDate = new Date().toISOString();

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: () => ({
    plugins: [tailwindcss()],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __GIT_COMMIT__: JSON.stringify(commit),
      __BUILD_DATE__: JSON.stringify(buildDate),
    },
  }),
  manifest: {
    name: 'SNOW → Splunk Agent',
    // Shown on chrome://extensions and edge://extensions next to the version number.
    version_name: `${pkg.version} (${commit})`,
    description:
      'Chat agent that investigates ServiceNow tickets in Splunk, or acts on any web page for you, using your existing sessions.',
    // debugger: trusted-input fallback for browser mode. Chrome doesn't allow it as an optional
    // permission; it is only used when "Trusted input fallback" is on in Settings, and only on
    // sites the user granted.
    permissions: ['sidePanel', 'tabs', 'scripting', 'storage', 'unlimitedStorage', 'debugger'],
    // Granted at runtime from the Settings page, only for the origins you configure.
    // Browser mode asks for each site from the side panel the first time it is needed.
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    action: { default_title: 'Open Agent' },
  },
});
