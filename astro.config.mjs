// @ts-check
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import cspHashes from './scripts/csp-hashes.mjs';

// https://astro.build/config
export default defineConfig({
  // The apex domain 301s here, so this is the canonical origin.
  site: 'https://www.iamabhilash.in',
  integrations: [
    // Fills the inline-script hashes into the CSP in dist/_headers (see public/_headers).
    cspHashes(),
    // The invite pages and the MF tools (/tools/mf-*) are private and carry noindex; keep them out of the sitemap too.
    sitemap({
      filter: (page) => !/\/(invite(-card(-kn)?)?|tools\/mf-[\w-]+)\/?$/.test(new URL(page).pathname),
      // Static (non-Astro) pages under public/ that the integration can't discover.
      customPages: ['https://www.iamabhilash.in/tools/edge-log-analyzer/'],
    }),
  ],
});
