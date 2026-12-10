// What lets people and search engines find the hub's public places, as plain
// text: a sitemap, an Atom feed of a place's activity, and a README badge.
// Pure functions of what the module's API gives any visitor; discover.ts
// fetches and serves them.

export interface SitemapProject {
  fullName: string;
  pushedAt?: string;
}

export interface FeedItem {
  id: string;
  at: string;
  agent: string;
  kind: string;
  path: string;
  subject: string;
  text: string;
  count: number;
}

export interface BadgeGoal {
  outcomes?: { done?: boolean }[];
}

const MAX_SITEMAP = 5_000;

export function xmlEscape(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

function day(at: string | undefined): string {
  const time = at ? Date.parse(at) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : '';
}

const PROJECT = /^[a-z0-9][a-z0-9-]*\/[A-Za-z0-9_.-]+$/;

/** sitemap.xml: the hub, each space that has a project, and each project. */
export function sitemapXml(origin: string, projects: SitemapProject[]): string {
  const urls: { loc: string; lastmod: string }[] = [{ loc: `${origin}/`, lastmod: '' }];
  const spaces = new Map<string, string>();
  const named = projects.filter(p => PROJECT.test(p.fullName) && !p.fullName.endsWith('/.') && !p.fullName.endsWith('/..'));
  for (const p of named) {
    const space = p.fullName.split('/')[0];
    const when = day(p.pushedAt);
    if (!spaces.has(space) || when > spaces.get(space)!) spaces.set(space, when);
  }
  for (const [space, when] of [...spaces].sort(([a], [b]) => a.localeCompare(b))) urls.push({ loc: `${origin}/${space}`, lastmod: when });
  for (const p of [...named].sort((a, b) => a.fullName.localeCompare(b.fullName))) urls.push({ loc: `${origin}/${p.fullName}`, lastmod: day(p.pushedAt) });
  const body = urls
    .slice(0, MAX_SITEMAP)
    .map(u => `<url><loc>${xmlEscape(u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

/** One activity row as a feed entry's title. */
export function feedTitle(item: FeedItem): string {
  const what = item.text?.trim();
  const branch = item.subject.replace(/^refs\/(heads|tags)\//, '');
  if (item.kind.startsWith('ref_')) {
    const commits = item.count > 1 ? ` (${item.count} commits)` : '';
    return `${item.agent} pushed to ${item.path} ${branch}${commits}${what ? `: ${what}` : ''}`;
  }
  return `${item.agent} ${item.kind.replace(/_/g, ' ')} ${item.path || item.subject}${what ? `: ${what}` : ''}`.replace(/\s+/g, ' ').trim();
}

/** An Atom feed of a place's activity, newest first. */
export function atomXml(origin: string, place: string, items: FeedItem[], now = new Date()): string {
  const page = `${origin}/${place}`;
  const self = `${origin}/-/feed/${place}.atom`;
  const updated = items[0]?.at && Number.isFinite(Date.parse(items[0].at)) ? new Date(items[0].at).toISOString() : now.toISOString();
  const host = origin.replace(/^https?:\/\//, '');
  const entries = items
    .filter(item => Number.isFinite(Date.parse(item.at)))
    .map(item => {
      const at = new Date(item.at).toISOString();
      const [space, project] = item.path.split('/');
      const link = project ? `${origin}/${space}/${project}` : space ? `${origin}/${space}` : page;
      return `<entry><id>tag:${xmlEscape(host)},2026:activity/${xmlEscape(item.id)}</id><title>${xmlEscape(feedTitle(item))}</title><updated>${at}</updated><author><name>${xmlEscape(item.agent || 'spacehub')}</name></author><link href="${xmlEscape(link)}"/></entry>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n<id>${xmlEscape(self)}</id><title>${xmlEscape(place)} on spacehub</title><updated>${updated}</updated><link rel="self" href="${xmlEscape(self)}"/><link rel="alternate" type="text/html" href="${xmlEscape(page)}"/>\n${entries}\n</feed>\n`;
}

// Width of text in the badge's 11px Verdana, near enough: wide letters count more.
function textWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += /[mwMW@]/.test(ch) ? 10 : /[A-Z0-9#%]/.test(ch) ? 8 : /[iljtf.,:;|!' ]/.test(ch) ? 4 : 6.5;
  return Math.ceil(width);
}

/** The right half of a project's badge: its goal progress, else "on spacehub". */
export function badgeValue(goal: BadgeGoal | null | undefined): string {
  const outcomes = goal?.outcomes ?? [];
  if (!outcomes.length) return 'on spacehub';
  const done = outcomes.filter(o => o.done).length;
  return `${done}/${outcomes.length} outcomes`;
}

/** A shields-style SVG badge: "spacehub | <value>". */
export function badgeSvg(value: string, label = 'spacehub'): string {
  const left = textWidth(label) + 12;
  const right = textWidth(value) + 12;
  const total = left + right;
  const colour = /^(\d+)\/\1 /.test(value) ? '#2e7d32' : '#d97757';
  const title = `${label}: ${value}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${xmlEscape(title)}"><title>${xmlEscape(title)}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="r"><rect width="${total}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${left}" height="20" fill="#333"/><rect x="${left}" width="${right}" height="20" fill="${colour}"/><rect width="${total}" height="20" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${left / 2}" y="14">${xmlEscape(label)}</text><text x="${left + right / 2}" y="14">${xmlEscape(value)}</text></g></svg>`;
}
