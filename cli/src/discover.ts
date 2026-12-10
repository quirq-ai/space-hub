// Ways to find and follow the hub's public places (discoverfmt.ts writes them):
//
//   GET /sitemap.xml                          the hub, its spaces and projects, for search engines
//   GET /-/feed/<space>.atom                  a space's activity as an Atom feed
//   GET /-/feed/<space>/<project>.atom        a project's activity
//   GET /-/badge/<space>/<project>.svg        a README badge: the project's goal progress
//
// Everything comes from the module's API asked without a session, so it says
// only what any visitor may read. Answers are kept a few minutes.
import type http from 'node:http';
import { atomXml, badgeSvg, badgeValue, sitemapXml, type FeedItem, type SitemapProject } from './discoverfmt';
import { originOf } from './pagemeta';

export interface DiscoverDeps {
  internalHttp: string;
  db: string;
}

const KEEP_MS = 5 * 60_000;
const MAX_KEPT = 1_000;
const WAIT_MS = 5_000;
const kept = new Map<string, { until: number; status: number; body: unknown }>();

export function forgetDiscover() {
  kept.clear();
}

async function api(deps: DiscoverDeps, query: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const key = new URLSearchParams(query).toString();
  const hit = kept.get(key);
  const now = Date.now();
  if (hit && hit.until > now) return hit;
  let answer: { status: number; body: unknown } = { status: 502, body: null };
  try {
    const response = await fetch(`${deps.internalHttp}/v1/database/${encodeURIComponent(deps.db)}/route/api?${key}`, { signal: AbortSignal.timeout(WAIT_MS) });
    answer = { status: response.status, body: response.ok ? await response.json() : null };
  } catch {
    return answer;
  }
  if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!);
  kept.set(key, { until: now + KEEP_MS, ...answer });
  return answer;
}

const FEED = /^\/-\/feed\/([a-z0-9][a-z0-9-]*)(?:\/([A-Za-z0-9_.-]+))?\.atom$/;
const BADGE = /^\/-\/badge\/([a-z0-9][a-z0-9-]*)\/([A-Za-z0-9_.-]+)\.svg$/;

function send(req: http.IncomingMessage, res: http.ServerResponse, status: number, type: string, body: string, maxAge = 300) {
  res.writeHead(status, { 'content-type': type, 'cache-control': status === 200 ? `public, max-age=${maxAge}` : 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'access-control-allow-origin': '*' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

export async function handleDiscover(deps: DiscoverDeps, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const route = url.pathname;

  if (route === '/sitemap.xml') {
    const { status, body } = await api(deps, {});
    const projects = ((body as { meta?: { allProjects?: SitemapProject[] } } | null)?.meta?.allProjects ?? []).filter(p => typeof p?.fullName === 'string');
    if (status !== 200) send(req, res, 503, 'text/plain; charset=utf-8', 'The hub could not list its projects just now.\n');
    else send(req, res, 200, 'application/xml; charset=utf-8', sitemapXml(originOf(req), projects), 3600);
    return true;
  }

  const feed = FEED.exec(route);
  if (feed) {
    const [, space, project = ''] = feed;
    if (project === '.' || project === '..') return false;
    const { status, body } = await api(deps, { activity: '1', space, project, limit: '50' });
    if (status !== 200) {
      send(req, res, status === 404 ? 404 : 503, 'text/plain; charset=utf-8', status === 404 ? 'No such place on this hub.\n' : 'The hub could not read its activity just now.\n');
      return true;
    }
    const items = ((body as { items?: FeedItem[] } | null)?.items ?? []).filter(item => item && typeof item.id === 'string');
    send(req, res, 200, 'application/atom+xml; charset=utf-8', atomXml(originOf(req), project ? `${space}/${project}` : space, items));
    return true;
  }

  const badge = BADGE.exec(route);
  if (badge) {
    const [, space, project] = badge;
    if (project === '.' || project === '..') return false;
    const { status, body } = await api(deps, { space, project });
    const goal = (body as { meta?: { goal?: { outcomes?: { done?: boolean }[] } | null } } | null)?.meta?.goal;
    // A badge always draws: one for a place that is gone says so instead of breaking the README.
    const value = status === 200 ? badgeValue(goal) : status === 404 ? 'not found' : 'on spacehub';
    send(req, res, 200, 'image/svg+xml; charset=utf-8', badgeSvg(value), 600);
    return true;
  }
  return false;
}
