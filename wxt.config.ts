import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: {
    name: 'SNOW → Splunk Agent',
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
