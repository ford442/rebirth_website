/**
 * Deployment target for the build — the single source of truth for the URL
 * base path, shared by `astro.config.mjs`, `pwa.config.mjs` and
 * `scripts/generate-sw.mjs`.
 *
 * The site ships to more than one host:
 *
 *   GitHub Pages (default)   https://ford442.github.io/rebirth_website/
 *   Contabo storage          https://test.1ink.us/rb338/   (via deploy.py)
 *
 * so the base cannot be hardcoded. Set it at build time:
 *
 *   BASE_PATH=/rb338/ SITE_URL=https://test.1ink.us npm run build
 *
 * `BASE_PATH` and `SITE_URL` must be the same for `astro build` and the
 * post-build service-worker step; `npm run build` runs both, so one
 * environment covers it.
 */

export const DEFAULT_BASE = '/rebirth_website';
export const DEFAULT_SITE = 'https://ford442.github.io';

/**
 * Normalise a base path to a leading slash and no trailing slash.
 * The site root (`/` or empty) normalises to `''`.
 *
 * @param {string | undefined} value
 * @returns {string}
 */
export function normalizeBasePath(value) {
  const trimmed = (value ?? '').trim().replace(/^\/+|\/+$/g, '');
  return trimmed === '' ? '' : `/${trimmed}`;
}

/** @type {string} `/rb338`, `/rebirth_website`, or `''` for a root deployment. */
export const SITE_BASE = normalizeBasePath(process.env.BASE_PATH ?? DEFAULT_BASE);

/** @type {string} Always ends in a slash (`/rb338/`, or `/` at the root). */
export const SITE_BASE_SLASH = `${SITE_BASE}/`;

/** @type {string} Origin used for canonical URLs and structured data. */
export const SITE_URL = (process.env.SITE_URL ?? DEFAULT_SITE).replace(/\/+$/, '');

/**
 * Escape a string for use inside a RegExp.
 * @param {string} value
 */
export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
