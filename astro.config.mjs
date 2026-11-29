import { defineConfig } from 'astro/config';
import { VitePWA } from 'vite-plugin-pwa';
import { createPwaOptions } from './pwa.config.mjs';
import { SITE_BASE, SITE_BASE_SLASH, SITE_URL } from './site.config.mjs';

// https://astro.build/config
export default defineConfig({
  site: SITE_URL,
  // Set BASE_PATH / SITE_URL at build time for non-GitHub-Pages hosts (see site.config.mjs).
  base: SITE_BASE || '/',
  compressHTML: true,
  build: {
    assets: '_assets',
  },
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  vite: {
    plugins: [
      VitePWA({
        ...createPwaOptions(),
        base: SITE_BASE_SLASH,
      }),
    ],
  },
});
