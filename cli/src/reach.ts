// Reach: how many people open the hub's pages, which places, from which
// sites, and how often a link to a place is unfurled (a link previewer such
// as Slack's or WhatsApp's fetching it, which means someone just shared it).
// Counted per day for the last REACH_DAYS days; no cookies, no addresses,
// nothing about who. Hub operators read it at GET /-/api/reach. Kept in
// memory, and in SPACEHUB_REACH_FILE when set, so a restart keeps it.
import fs from 'node:fs';
import type http from 'node:http';

export const REACH_DAYS = 30;
const MAX_KEYS = 200;
const SAVE_MS = 60_000;

export interface ReachDay {
  day: string;
  views: number;
  previews: number;
  places: Record<string, number>;
  shared: Record<string, number>;
  referrers: Record<string, number>;
}

// Link previewers and crawlers: a fetch from one is a preview, not a visit.
const PREVIEWER = /slackbot|whatsapp|facebookexternalhit|twitterbot|discordbot|telegrambot|linkedinbot|skypeuripreview|iframely|embedly|redditbot|applebot|mastodon|bluesky|cardyb|google-?inspectiontool|bingbot|googlebot|duckduckbot|yandex|baiduspider|bot\b|crawler|spider|preview/i;

export function isPreviewer(userAgent: string | undefined): boolean {
  return !!userAgent && PREVIEWER.test(userAgent);
}

/** The site a visit came from: another site's host, or "" (typed, a bookmark, or this hub). */
export function referrerHost(referer: string | undefined, ownHost: string): string {
  if (!referer) return '';
  try {
    const host = new URL(referer).hostname.toLowerCase().replace(/^www\./, '');
    const own = ownHost.toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
    return host && host !== own ? host : '';
  } catch {
    return '';
  }
}

function bump(counts: Record<string, number>, key: string) {
  if (!key) return;
  if (key in counts || Object.keys(counts).length < MAX_KEYS) counts[key] = (counts[key] ?? 0) + 1;
  else counts['(other)'] = (counts['(other)'] ?? 0) + 1;
}

export class Reach {
  days: ReachDay[] = [];
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;

  private file: string;

  constructor(file = '') {
    this.file = file;
    if (!file) return;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { days?: ReachDay[] };
      if (Array.isArray(saved.days)) this.days = saved.days.filter(d => d && typeof d.day === 'string').slice(-REACH_DAYS);
    } catch {
      this.days = [];
    }
  }

  private today(now: number): ReachDay {
    const day = new Date(now).toISOString().slice(0, 10);
    let last = this.days[this.days.length - 1];
    if (last?.day !== day) {
      last = { day, views: 0, previews: 0, places: {}, shared: {}, referrers: {} };
      this.days.push(last);
      if (this.days.length > REACH_DAYS) this.days.splice(0, this.days.length - REACH_DAYS);
    }
    return last;
  }

  /** One page of the app was served for `place` ("" is the hub). */
  count(place: string, userAgent: string | undefined, referer: string | undefined, ownHost: string, now = Date.now()) {
    const day = this.today(now);
    const where = place || '/';
    if (isPreviewer(userAgent)) {
      day.previews += 1;
      bump(day.shared, where);
    } else {
      day.views += 1;
      bump(day.places, where);
      bump(day.referrers, referrerHost(referer, ownHost));
    }
    this.save();
  }

  /** The last `days` days, newest last, with totals. */
  report(days = REACH_DAYS) {
    const shown = this.days.slice(-days);
    const total = (key: 'places' | 'shared' | 'referrers') => {
      const sum: Record<string, number> = {};
      for (const d of shown) for (const [k, n] of Object.entries(d[key])) sum[k] = (sum[k] ?? 0) + n;
      return Object.entries(sum).sort((a, b) => b[1] - a[1]).slice(0, 50).map(([name, count]) => ({ name, count }));
    };
    return {
      days: shown,
      views: shown.reduce((n, d) => n + d.views, 0),
      previews: shown.reduce((n, d) => n + d.previews, 0),
      topPlaces: total('places'),
      topShared: total('shared'),
      topReferrers: total('referrers'),
    };
  }

  private save() {
    if (!this.file) return;
    this.dirty = true;
    this.timer ??= setTimeout(() => {
      this.timer = null;
      if (!this.dirty) return;
      this.dirty = false;
      try {
        fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ days: this.days }));
        fs.renameSync(`${this.file}.tmp`, this.file);
      } catch {
        // Counting goes on in memory; the next save tries again.
      }
    }, SAVE_MS);
    this.timer.unref?.();
  }
}

export const REACH = new Reach(process.env.SPACEHUB_REACH_FILE?.trim() ?? '');

/** Count a served page of the app. */
export function countPage(req: http.IncomingMessage, place: string) {
  if (req.method !== 'GET') return;
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
  REACH.count(place, req.headers['user-agent'], req.headers.referer, host);
}
