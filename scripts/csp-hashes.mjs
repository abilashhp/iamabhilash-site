// Astro integration: after every build, hash each inline <script> in the output
// and put the hashes into the Content-Security-Policy in dist/_headers (from
// public/_headers, which holds the placeholder below). Hand-maintained hashes go
// stale with every edit to an inline script; computing them here means the
// policy always matches what is deployed, whatever build command Pages runs.
//
// The build fails if a page uses inline event handlers (onclick="…") or
// javascript: URLs: script-src hashes don't cover those, so CSP would block them.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLACEHOLDER = "'inline-script-hashes'";
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const DATA_TYPES = /\btype\s*=\s*["']?application\/(ld\+)?json/i;

function htmlFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? htmlFiles(p) : name.endsWith('.html') ? [p] : [];
  });
}

// → { hashes: Set<"'sha256-…'">, problems: string[] } for one HTML document.
export function scanHtml(html, label = '') {
  const hashes = new Set(), problems = [];
  for (const [, attrs, body] of html.matchAll(SCRIPT_RE)) {
    if (/\bsrc\s*=/i.test(attrs) || DATA_TYPES.test(attrs) || !body.trim()) continue;
    hashes.add(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
  // Markup only (script and style bodies removed) for the attribute checks.
  const markup = html.replace(SCRIPT_RE, '').replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
  for (const m of markup.matchAll(/<[a-z][^>]*?\s(on[a-z]+)\s*=/gi)) problems.push(`${label}: inline event handler ${m[1]}= (${m[0].slice(0, 80)}…)`);
  for (const m of markup.matchAll(/\b(?:href|src|action)\s*=\s*["']?\s*javascript:/gi)) problems.push(`${label}: javascript: URL (${m[0]})`);
  return { hashes, problems };
}

export function applyHashes(headersText, hashes) {
  if (!headersText.includes(PLACEHOLDER)) throw new Error(`csp-hashes: ${PLACEHOLDER} not found in _headers`);
  return headersText.split(PLACEHOLDER).join([...hashes].sort().join(' '));
}

export default function cspHashes() {
  return {
    name: 'csp-hashes',
    hooks: {
      'astro:build:done': ({ dir, logger }) => {
        const out = fileURLToPath(dir);
        const all = new Set(), problems = [];
        for (const file of htmlFiles(out)) {
          const r = scanHtml(readFileSync(file, 'utf8'), relative(out, file));
          r.hashes.forEach((h) => all.add(h));
          problems.push(...r.problems);
        }
        if (problems.length) throw new Error(`CSP would block these:\n${problems.join('\n')}`);
        const headersPath = join(out, '_headers');
        writeFileSync(headersPath, applyHashes(readFileSync(headersPath, 'utf8'), all));
        logger.info(`${all.size} inline script hash(es) written to _headers`);
      },
    },
  };
}
