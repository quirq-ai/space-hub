// The hub's showcase, and the old redirect to it, now opt-in (npm test).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { forgetVisitorLanding, visitorHome, visitorLanding, visitorShowcase } from '../src/visitor.ts';

// The module's API: quirq/quirq is on the hub, nothing else.
async function module() {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url!);
    const q = new URL(req.url!, 'http://x').searchParams;
    res.writeHead(q.get('space') === 'quirq' && ['', 'quirq'].includes(q.get('project') ?? '') ? 200 : 404).end('{}');
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { server, asked, deps: { internalHttp: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, db: 'spacehub' } };
}
const visitor = (cookie?: string) => ({ headers: cookie === undefined ? {} : { cookie } }) as http.IncomingMessage;

beforeEach(() => forgetVisitorLanding());

test('the front project is quirq/quirq unless SPACEHUB_VISITOR_HOME says otherwise; off turns it off', () => {
  assert.equal(visitorHome({}), 'quirq/quirq');
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: 'acme' }), 'acme');
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: 'off' }), null);
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: '//evil.example' }), null);
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: 'quirq/..' }), null, 'never back to / itself');
});

const REDIRECT = { SPACEHUB_VISITOR_REDIRECT: '1' };

test('the showcase is the place when it is on the hub; / shows the welcome page unless the redirect is turned on', async () => {
  const m = await module();
  assert.equal(await visitorShowcase(m.deps, {}), 'quirq/quirq');
  assert.equal(await visitorLanding(m.deps, visitor(), {}), null, 'no redirect by default');
  m.server.close();
});

test('with the redirect on, a visitor lands there; a signed-in builder stays home', async () => {
  const m = await module();
  assert.equal(await visitorLanding(m.deps, visitor(), REDIRECT), '/quirq/quirq');
  assert.equal(await visitorLanding(m.deps, visitor('theme=dark'), REDIRECT), '/quirq/quirq');
  assert.equal(await visitorLanding(m.deps, visitor('theme=dark; spacehub_session=tok'), REDIRECT), null);
  // A signed-out browser's emptied cookie is no session.
  assert.equal(await visitorLanding(m.deps, visitor('spacehub_session='), REDIRECT), '/quirq/quirq');
  assert.equal(m.asked.length, 1, 'asked once a minute');
  m.server.close();
});

test('a hub without the place, or one that does not answer, has no showcase', async () => {
  const m = await module();
  assert.equal(await visitorShowcase(m.deps, { SPACEHUB_VISITOR_HOME: 'acme/site' }), null);
  forgetVisitorLanding();
  assert.equal(await visitorShowcase(m.deps, { SPACEHUB_VISITOR_HOME: 'off' }), null);
  assert.equal(await visitorLanding(m.deps, visitor(), { ...REDIRECT, SPACEHUB_VISITOR_HOME: 'off' }), null);
  m.server.close();
  forgetVisitorLanding();
  assert.equal(await visitorShowcase(m.deps, {}), null);
});
