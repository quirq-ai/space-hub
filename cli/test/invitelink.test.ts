// Invite links: codes, addresses, the join page and the same-site check (npm test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import { fromHere, inviteCode, inviteUrl, JOIN, joinPage, originOf } from '../src/invitelink.ts';

const req = (headers: Record<string, string>) => ({ headers }) as unknown as http.IncomingMessage;

test('a code is 24 URL-safe characters, never the same twice, and the join route reads it back', () => {
  const codes = new Set(Array.from({ length: 50 }, inviteCode));
  assert.equal(codes.size, 50);
  for (const code of codes) assert.match(code, /^[A-Za-z0-9_-]{24}$/);
  const [code] = codes;
  const url = inviteUrl('https://hub.quirq.dev', 'acme', code);
  assert.equal(url, `https://hub.quirq.dev/-/join/acme/${code}`);
  assert.deepEqual(JOIN.exec(new URL(url).pathname)?.slice(1), ['acme', code]);
  assert.equal(JOIN.exec('/-/join/acme/short'), null);
  assert.equal(JOIN.exec('/-/join/../x/abcdefghijklmnopqrstuvwxyz'), null);
});

test('the origin comes from SPACEHUB_PUBLIC_URL, else the proxy headers', () => {
  assert.equal(originOf(req({ host: 'hub.quirq.dev', 'x-forwarded-proto': 'https' }), {}), 'https://hub.quirq.dev');
  assert.equal(originOf(req({ host: 'evil"<x>' }), {}), 'http://localhost');
  assert.equal(originOf(req({ host: 'a' }), { SPACEHUB_PUBLIC_URL: 'https://hub.example.com/' }), 'https://hub.example.com');
});

test('a join is posted from this site only', () => {
  assert.equal(fromHere(req({ host: 'hub.quirq.dev', origin: 'https://hub.quirq.dev' })), true);
  assert.equal(fromHere(req({ host: 'hub.quirq.dev', referer: 'https://hub.quirq.dev/-/join/acme/x' })), true);
  assert.equal(fromHere(req({ host: 'hub.quirq.dev', origin: 'https://evil.example' })), false);
  assert.equal(fromHere(req({ host: 'hub.quirq.dev' })), false, 'no origin, no join');
});

test('the page asks a visitor to sign in first, a builder to press Join, and shows an error plainly', () => {
  const base = { space: 'acme', action: '/-/join/acme/c', signIn: '/-/login?next=%2F-%2Fjoin%2Facme%2Fc' };
  const out = joinPage({ ...base, signedIn: false });
  assert.match(out, /Sign in with GitHub to join/);
  assert.match(out, /href="\/-\/login\?next=%2F-%2Fjoin%2Facme%2Fc"/);
  assert.doesNotMatch(out, /<form/);
  assert.match(joinPage({ ...base, signedIn: true }), /<form method="post" action="\/-\/join\/acme\/c"><button[^>]*>Join acme<\/button>/);
  assert.match(joinPage({ ...base, signedIn: true, error: 'has <expired>' }), /has &#60;expired&#62;/);
});

test('a pasted invite previews as an invite to the org, without its code', () => {
  const out = joinPage({ space: 'acme', signedIn: false, action: '/-/join/acme/secretcode', signIn: '/-/login', origin: 'https://h' });
  assert.match(out, /<meta property="og:title" content="Join acme on spacehub">/);
  assert.match(out, /<meta property="og:description" content="You're invited to join the org acme on spacehub/);
  assert.match(out, /<meta property="og:image" content="https:\/\/h\/-\/app\/og.png">/);
  assert.match(out, /<meta name="twitter:card" content="summary_large_image">/);
  assert.ok(!/<meta[^>]*secretcode/.test(out), 'the code is not in the preview');
  assert.ok(!joinPage({ space: 'acme', signedIn: false, action: '/a', signIn: '/l' }).includes('og:title'), 'only with an origin');
  assert.ok(!joinPage({ space: 'acme', signedIn: false, action: '/a', signIn: '/l', origin: 'https://h', error: 'x' }).includes('og:title'), 'not on an error');
});
