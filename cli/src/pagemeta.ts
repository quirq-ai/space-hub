// What a link to the hub shows when it is pasted into Slack, X, WhatsApp,
// iMessage or a search result: a title, one line about the place and a
// picture. The app's pages are an empty shell filled in by script, and link
// previewers do not run script, so the server writes these tags itself.
//
// The line comes from what any visitor may read: the module's API asked
// without a session, so a private project or space says nothing about
// itself. For a project it is its SPACE.md goal, else its description; for a
// space, its description. Answers are kept a minute, and a slow module never
// holds a page up for more than a moment.
import type http from 'node:http';

export const HUB_LINE = 'Git hosting where people and AI agents work on the same projects. Sign in with GitHub to start.';
const MAX_LINE = 200;
const KEEP_MS = 60_000;
const MAX_KEPT = 500;
const WAIT_MS = 1_500;

export interface PageMeta {
  title: string;
  description: string;
  url: string;
  image: string;
  /** "space/project" when the page is a project's (or a file in it). */
  project?: string;
}

/** The address people reach this hub at, from the proxy's headers. */
export function originOf(req: http.IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SPACEHUB_PUBLIC_URL?.trim();
  if (configured && /^https?:\/\/[^/\s]+$/.test(configured.replace(/\/$/, ''))) return configured.replace(/\/$/, '');
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0].trim();
  const safe = /^[A-Za-z0-9.-]+(?::\d+)?$/.test(host) ? host : 'localhost';
  const scheme = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return `${scheme}://${safe}`;
}

/** One line of plain text, at most MAX_LINE characters. */
export function oneLine(text: string): string {
  const flat = text.replace(/[`*_#>[\]]/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_LINE ? `${flat.slice(0, MAX_LINE - 1).trimEnd()}…` : flat;
}

/** The line a place's view gives: a project's goal, else its description. */
export function lineOf(view: unknown): string {
  const meta = (view as { meta?: Record<string, unknown> } | null)?.meta;
  if (!meta || typeof meta !== 'object') return '';
  const goal = meta.goal as { goal?: unknown } | null | undefined;
  if (goal && typeof goal.goal === 'string' && goal.goal.trim()) return oneLine(goal.goal);
  return typeof meta.description === 'string' ? oneLine(meta.description) : '';
}

const kept = new Map<string, { until: number; line: string }>();

export function forgetPageMeta() {
  kept.clear();
}

async function lineFor(deps: { internalHttp: string; db: string }, space: string, project: string, now: number): Promise<string> {
  const key = `${space}/${project}`;
  const hit = kept.get(key);
  if (hit && hit.until > now) return hit.line;
  let line = '';
  try {
    const query = new URLSearchParams({ space, project });
    const response = await fetch(`${deps.internalHttp}/v1/database/${encodeURIComponent(deps.db)}/route/api?${query}`, { signal: AbortSignal.timeout(WAIT_MS) });
    if (response.ok) line = lineOf(await response.json());
  } catch {
    line = '';
  }
  if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!);
  kept.set(key, { until: now + KEEP_MS, line });
  return line;
}

/** The preview for the hub (no space), a space, or a project. */
export async function pageMeta(deps: { internalHttp: string; db: string }, req: http.IncomingMessage, space = '', project = '', env: NodeJS.ProcessEnv = process.env, now = Date.now(), file = ''): Promise<PageMeta> {
  const origin = originOf(req, env);
  const place = space ? (project ? `${space}/${project}` : space) : '';
  const line = place && deps.internalHttp ? await lineFor(deps, space, project, now) : '';
  // A file or folder's own address: titled by its path, described by its project.
  const shown = project && file ? file.replace(/\/+$/, '') : '';
  const where = shown ? `${place}/files/${shown.split('/').map(encodeURIComponent).join('/')}` : place;
  return {
    title: shown ? `${shown} · ${place} · spacehub` : place ? `${place} · spacehub` : 'spacehub',
    description: line || (place ? `${place} on spacehub. ${HUB_LINE}` : HUB_LINE),
    url: `${origin}/${where}`,
    image: `${origin}/-/app/og.png`,
    ...(project ? { project: place } : {}),
  };
}

function esc(text: string) {
  return text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

/** The <head> tags for a preview. */
export function metaTags(meta: PageMeta): string {
  const tags: [string, string, string][] = [
    ['name', 'description', meta.description],
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', 'spacehub'],
    ['property', 'og:title', meta.title],
    ['property', 'og:description', meta.description],
    ['property', 'og:url', meta.url],
    ['property', 'og:image', meta.image],
    ['property', 'og:image:width', '1200'],
    ['property', 'og:image:height', '630'],
    ['name', 'twitter:card', 'summary_large_image'],
    ['name', 'twitter:title', meta.title],
    ['name', 'twitter:description', meta.description],
    ['name', 'twitter:image', meta.image],
  ];
  return `${tags.map(([key, name, value]) => `<meta ${key}="${name}" content="${esc(value)}">`).join('')}<link rel="canonical" href="${esc(meta.url)}">${feedLink(meta)}<script type="application/ld+json">${jsonLd(meta)}</script>`;
}

/** A project's or space's activity feed, for feed readers that look for one (discover.ts). */
function feedLink(meta: PageMeta): string {
  const origin = /^https?:\/\/[^/]+/.exec(meta.url)?.[0];
  const place = meta.project ?? /^https?:\/\/[^/]+\/([a-z0-9][a-z0-9-]*)$/.exec(meta.url)?.[1];
  return origin && place ? `<link rel="alternate" type="application/atom+xml" title="${esc(place)} activity" href="${esc(`${origin}/-/feed/${place}.atom`)}">` : '';
}

/** Structured data for search engines: a project as source code, anything else as the site. Safe inside <script>. */
export function jsonLd(meta: PageMeta): string {
  const data = meta.project
    ? { '@context': 'https://schema.org', '@type': 'SoftwareSourceCode', name: meta.project, description: meta.description, url: meta.url, codeRepository: meta.url.replace(/\/files\/.*$/, '') }
    : { '@context': 'https://schema.org', '@type': 'WebSite', name: meta.title, description: meta.description, url: meta.url };
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

/** robots.txt: pages, code views and the preview picture may be fetched (X
 * shows no card when robots.txt keeps its image out); the hub's own API and
 * sign-in routes not. */
export function robotsTxt(req?: http.IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const sitemap = req ? `Sitemap: ${originOf(req, env)}/sitemap.xml\n` : '';
  return `User-agent: *\nAllow: /\nAllow: /-/app/\nDisallow: /-/\n${sitemap}`;
}
