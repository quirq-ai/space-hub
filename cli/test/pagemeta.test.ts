// Link previews: the tags a pasted link to the hub shows (npm test).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { forgetPageMeta, HUB_LINE, jsonLd, lineOf, metaTags, oneLine, originOf, pageMeta, robotsTxt } from '../src/pagemeta.ts';

// The module's API, asked without a session: quirq/quirq has a goal, acme a
// description, secret/plan is private (404).
async function module() {
  const asked: { url: string; cookie?: string }[] = [];
  const server = http.createServer((req, res) => {
    asked.push({ url: req.url!, cookie: req.headers.cookie });
    const q = new URL(req.url!, 'http://x').searchParams;
    const place = `${q.get('space')}/${q.get('project')}`;
    const views: Record<string, unknown> = {
      'quirq/quirq': { meta: { description: 'old words', goal: { title: 'quirq', goal: 'Run the **team** in the open.' } } },
      'acme/': { meta: { description: 'Our team <3' } },
    };
    if (!(place in views)) return res.writeHead(404).end('{}');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(views[place]));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { server, asked, deps: { internalHttp: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, db: 'spacehub' } };
}
const request = (headers: Record<string, string> = {}) => ({ headers }) as unknown as http.IncomingMessage;
const behindProxy = request({ host: 'hub.quirq.dev', 'x-forwarded-proto': 'https', cookie: 'spacehub_session=secret' });

beforeEach(() => forgetPageMeta());

test('the origin comes from SPACEHUB_PUBLIC_URL, else the proxy headers, and a bad host is never echoed', () => {
  assert.equal(originOf(behindProxy, {}), 'https://hub.quirq.dev');
  assert.equal(originOf(request({ host: 'localhost:8080' }), {}), 'http://localhost:8080');
  assert.equal(originOf(request({ host: 'a"><script>' }), {}), 'http://localhost');
  assert.equal(originOf(behindProxy, { SPACEHUB_PUBLIC_URL: 'https://hub.example.com/' }), 'https://hub.example.com');
});

test('a line is plain, single and short', () => {
  assert.equal(oneLine('Run the **team**\n\nin `the` open.'), 'Run the team in the open.');
  assert.equal(oneLine('x'.repeat(500)).length, 200);
  assert.equal(lineOf({ meta: { description: 'd', goal: { goal: 'g' } } }), 'g');
  assert.equal(lineOf({ meta: { description: 'd', goal: null } }), 'd');
  assert.equal(lineOf(null), '');
});

test("a project shows its goal, a space its description, a private place only its name; asked without the visitor's session and kept a minute", async () => {
  const m = await module();
  try {
    const project = await pageMeta(m.deps, behindProxy, 'quirq', 'quirq', {}, 1000);
    assert.deepEqual(project, { title: 'quirq/quirq · spacehub', description: 'Run the team in the open.', url: 'https://hub.quirq.dev/quirq/quirq', image: 'https://hub.quirq.dev/-/app/og.png', project: 'quirq/quirq' });
    assert.equal((await pageMeta(m.deps, behindProxy, 'acme', '', {}, 1000)).description, 'Our team <3');
    assert.equal((await pageMeta(m.deps, behindProxy, 'secret', 'plan', {}, 1000)).description, `secret/plan on spacehub. ${HUB_LINE}`);
    assert.equal((await pageMeta(m.deps, behindProxy, '', '', {}, 1000)).description, HUB_LINE);
    assert.ok(m.asked.every(a => a.cookie === undefined), 'never with the session');
    await pageMeta(m.deps, behindProxy, 'quirq', 'quirq', {}, 30_000);
    assert.equal(m.asked.length, 3, 'kept for a minute; the hub itself asks nothing');
    await pageMeta(m.deps, behindProxy, 'quirq', 'quirq', {}, 70_000);
    assert.equal(m.asked.length, 4);
  } finally {
    m.server.close();
  }
});

test("a file's own address is titled by its path and described by its project", async () => {
  const m = await module();
  try {
    const meta = await pageMeta(m.deps, behindProxy, 'quirq', 'quirq', {}, 1000, 'Chat/tanker sim/README.md');
    assert.equal(meta.title, 'Chat/tanker sim/README.md · quirq/quirq · spacehub');
    assert.equal(meta.description, 'Run the team in the open.');
    assert.equal(meta.url, 'https://hub.quirq.dev/quirq/quirq/files/Chat/tanker%20sim/README.md');
    assert.equal((await pageMeta(m.deps, behindProxy, 'acme', '', {}, 1000, 'x')).title, 'acme · spacehub', 'only inside a project');
  } finally {
    m.server.close();
  }
});

test('a module that does not answer still gives a preview', async () => {
  const meta = await pageMeta({ internalHttp: 'http://127.0.0.1:1', db: 'spacehub' }, behindProxy, 'quirq', 'quirq', {});
  assert.equal(meta.description, `quirq/quirq on spacehub. ${HUB_LINE}`);
});

test('the tags are escaped and complete', () => {
  const tags = metaTags({ title: 'a"b', description: '<x>', url: 'https://h/a', image: 'https://h/-/app/og.png' });
  assert.ok(!tags.includes('<x>') && !tags.includes('a"b'));
  for (const name of ['og:title', 'og:description', 'og:image', 'og:url', 'twitter:card', 'name="description"', 'rel="canonical"']) assert.ok(tags.includes(name), name);
});

test('robots.txt lets crawlers fetch pages and the preview picture, not the hub\'s own routes', () => {
  assert.match(robotsTxt(), /Allow: \/-\/app\/\nDisallow: \/-\//);
});

test('pages carry structured data and their activity feed, and robots.txt names the sitemap', () => {
  const project = metaTags({ title: 'quirq/quirq · spacehub', description: 'Run </script> it', url: 'https://h/quirq/quirq/files/README.md', image: 'https://h/-/app/og.png', project: 'quirq/quirq' });
  assert.match(project, /<link rel="alternate" type="application\/atom\+xml" title="quirq\/quirq activity" href="https:\/\/h\/-\/feed\/quirq\/quirq.atom">/);
  assert.ok(!project.includes('</script> it'), 'text cannot end the script');
  const data = JSON.parse(jsonLd({ title: 't', description: 'Run </script> it', url: 'https://h/quirq/quirq/files/README.md', image: '', project: 'quirq/quirq' }));
  assert.equal(data['@type'], 'SoftwareSourceCode');
  assert.equal(data.codeRepository, 'https://h/quirq/quirq');
  assert.equal(data.description, 'Run </script> it');
  assert.match(metaTags({ title: 'acme · spacehub', description: 'd', url: 'https://h/acme', image: '' }), /href="https:\/\/h\/-\/feed\/acme.atom"/);
  const hub = metaTags({ title: 'spacehub', description: 'd', url: 'https://h/', image: '' });
  assert.ok(!hub.includes('atom'), 'the hub itself has no feed link');
  assert.equal(JSON.parse(jsonLd({ title: 'spacehub', description: 'd', url: 'https://h/', image: '' }))['@type'], 'WebSite');
  assert.match(robotsTxt(behindProxy, {}), /\nSitemap: https:\/\/hub.quirq.dev\/sitemap.xml\n$/);
});
