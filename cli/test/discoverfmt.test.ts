// Sitemap, activity feeds and README badges (npm test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atomXml, badgeSvg, badgeValue, feedTitle, sitemapXml, xmlEscape } from '../src/discoverfmt.ts';

test('the sitemap lists the hub, each space with a project, and each project, newest push as lastmod', () => {
  const xml = sitemapXml('https://h', [
    { fullName: 'quirq/quirq', pushedAt: '2026-12-09T21:25:54.030Z' },
    { fullName: 'quirq/docs', pushedAt: '2026-10-30T04:29:25.334Z' },
    { fullName: 'acme/a&b', pushedAt: 'nonsense' },
    { fullName: 'bad name/x' },
  ]);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9">/);
  assert.match(xml, /<url><loc>https:\/\/h\/<\/loc><\/url>/);
  assert.match(xml, /<url><loc>https:\/\/h\/quirq<\/loc><lastmod>2026-12-09<\/lastmod><\/url>/);
  assert.match(xml, /<url><loc>https:\/\/h\/quirq\/docs<\/loc><lastmod>2026-10-30<\/lastmod><\/url>/);
  assert.ok(!xml.includes('a&b'), 'names that are not project names are left out');
  assert.ok(!xml.includes('bad name'));
});

test('an activity feed is valid Atom with one entry per row', () => {
  const items = [
    { id: '13047', at: '2026-12-09T21:25:54.030Z', agent: 'euler', kind: 'ref_updated', path: 'quirq/quirq', subject: 'refs/heads/main', text: 'build <the> explainer', count: 1 },
    { id: '13046', at: '2026-12-09T21:06:09.882Z', agent: 'suraj', kind: 'space_member_joined', path: 'quirq', subject: '', text: '', count: 0 },
    { id: '1', at: 'never', agent: 'x', kind: 'y', path: '', subject: '', text: '', count: 0 },
  ];
  const xml = atomXml('https://h', 'quirq/quirq', items, new Date('2026-12-10T00:00:00Z'));
  assert.match(xml, /<feed xmlns="http:\/\/www.w3.org\/2005\/Atom">/);
  assert.match(xml, /<id>https:\/\/h\/-\/feed\/quirq\/quirq.atom<\/id><title>quirq\/quirq on spacehub<\/title><updated>2026-12-09T21:25:54.030Z<\/updated>/);
  assert.equal(xml.match(/<entry>/g)?.length, 2, 'a row without a time is left out');
  assert.match(xml, /<title>euler pushed to quirq\/quirq main: build &lt;the&gt; explainer<\/title>/);
  assert.match(xml, /<id>tag:h,2026:activity\/13047<\/id>/);
  assert.match(xml, /<link href="https:\/\/h\/quirq"\/><\/entry>/);
  assert.match(atomXml('https://h', 'empty', [], new Date('2026-12-10T00:00:00Z')), /<updated>2026-12-10T00:00:00.000Z<\/updated>/);
  assert.equal(feedTitle({ id: '', at: '', agent: 'a', kind: 'ref_updated', path: 'x/y', subject: 'refs/heads/dev', text: '', count: 3 }), 'a pushed to x/y dev (3 commits)');
});

test('a badge shows goal progress, green when every outcome is done', () => {
  assert.equal(badgeValue(null), 'on spacehub');
  assert.equal(badgeValue({ outcomes: [] }), 'on spacehub');
  assert.equal(badgeValue({ outcomes: [{ done: true }, { done: false }, {}] }), '1/3 outcomes');
  const partly = badgeSvg('1/3 outcomes');
  assert.match(partly, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="\d+" height="20" role="img" aria-label="spacehub: 1\/3 outcomes">/);
  assert.match(partly, /fill="#d97757"/);
  assert.match(badgeSvg('3/3 outcomes'), /fill="#2e7d32"/);
  assert.ok(!badgeSvg('<script>').includes('<script>'));
  assert.equal(xmlEscape(`a&<>"'`), 'a&amp;&lt;&gt;&quot;&apos;');
});
