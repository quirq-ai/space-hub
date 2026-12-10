// Reach: page views, unfurls and referring sites per day (npm test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPreviewer, Reach, REACH_DAYS, referrerHost } from '../src/reach.ts';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const DAY = 86_400_000;
const t0 = Date.parse('2026-12-10T08:00:00Z');

test('link previewers and crawlers are told from people', () => {
  for (const ua of ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'WhatsApp/2.23.20.0', 'facebookexternalhit/1.1', 'Twitterbot/1.0', 'Mozilla/5.0 (compatible; Discordbot/2.0)', 'TelegramBot (like TwitterBot)', 'LinkedInBot/1.0', 'Mozilla/5.0 (compatible; Googlebot/2.1)']) assert.ok(isPreviewer(ua), ua);
  assert.ok(!isPreviewer(CHROME));
  assert.ok(!isPreviewer(undefined));
});

test('a referrer is another site, never this hub', () => {
  assert.equal(referrerHost('https://news.ycombinator.com/item?id=1', 'hub.quirq.dev'), 'news.ycombinator.com');
  assert.equal(referrerHost('https://www.google.com/', 'hub.quirq.dev'), 'google.com');
  assert.equal(referrerHost('https://hub.quirq.dev/quirq', 'hub.quirq.dev:443'), '');
  assert.equal(referrerHost('not a url', 'h'), '');
  assert.equal(referrerHost(undefined, 'h'), '');
});

test('views and unfurls are counted per day and place, and totals add up', () => {
  const r = new Reach();
  r.count('quirq/quirq', CHROME, 'https://x.com/someone', 'hub.quirq.dev', t0);
  r.count('quirq/quirq', CHROME, undefined, 'hub.quirq.dev', t0);
  r.count('', CHROME, 'https://news.ycombinator.com/', 'hub.quirq.dev', t0);
  r.count('quirq/quirq', 'Slackbot-LinkExpanding 1.0', undefined, 'hub.quirq.dev', t0);
  r.count('acme', CHROME, undefined, 'hub.quirq.dev', t0 + DAY);
  const report = r.report();
  assert.equal(report.days.length, 2);
  assert.deepEqual(report.days[0], { day: '2026-12-10', views: 3, previews: 1, places: { 'quirq/quirq': 2, '/': 1 }, shared: { 'quirq/quirq': 1 }, referrers: { 'x.com': 1, 'news.ycombinator.com': 1 } });
  assert.equal(report.views, 4);
  assert.equal(report.previews, 1);
  assert.deepEqual(report.topPlaces[0], { name: 'quirq/quirq', count: 2 });
  assert.equal(r.report(1).views, 1, 'only the last day');
});

test('only the last 30 days are kept, and a file keeps them across restarts', async () => {
  const r = new Reach();
  for (let i = 0; i < REACH_DAYS + 5; i++) r.count('a', CHROME, undefined, 'h', t0 + i * DAY);
  assert.equal(r.days.length, REACH_DAYS);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reach-')), 'reach.json');
  fs.writeFileSync(file, JSON.stringify({ days: r.days }));
  assert.equal(new Reach(file).days.length, REACH_DAYS);
  fs.writeFileSync(file, 'not json');
  assert.deepEqual(new Reach(file).days, [], 'a broken file starts afresh');
});
