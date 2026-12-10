// Invite links to an org: an owner makes one in the app (POST /-/api/invite),
// copies the link and sends it; whoever opens it signs in with GitHub and
// joins as a member (the module's createSpaceInvite, acceptSpaceInvite and
// revokeSpaceInvites decide who may and keep the limits).
//
//   POST /-/api/invite {space}               an owner makes a link: {url, days, maxUses}
//   POST /-/api/invite {space, revoke: true}  an owner turns off every open link
//   GET  /-/join/<space>/<code>              the invite: what it is for and a Join button
//                                            (signed out: Sign in with GitHub first)
//   POST /-/join/<space>/<code>              join, from this site only; then to the org's page
import type http from 'node:http';
import type { Conn } from './conn';
import { findUser } from './conn';

import { fromHere, INVITE_DAYS, INVITE_USES, inviteCode, inviteUrl, JOIN, joinPage, originOf, PAGE_CSP, sessionToken } from './invitelink';

export { INVITE_DAYS, INVITE_USES, inviteCode, inviteUrl } from './invitelink';

export interface InviteDeps {
  withConn: <T>(token: string, fn: (conn: Conn, identity: Parameters<typeof findUser>[1]) => Promise<T>) => Promise<T>;
}

function html(res: http.ServerResponse, status: number, body: string) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': PAGE_CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' });
  res.end(body);
}

function json(res: http.ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^(Sender)?Error: /, '');

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) return null;
  }
  try {
    const value = JSON.parse(body);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Run `fn` as the signed-in builder; false when nobody is. */
async function asBuilder(deps: InviteDeps, token: string, fn: (conn: Conn) => Promise<unknown>): Promise<boolean> {
  return deps.withConn(token, async (conn, identity) => {
    if (!(await findUser(conn, identity))) return false;
    await fn(conn);
    return true;
  });
}

/** Handle the invite routes; false when the request is not one of them. */
export async function handleInvites(deps: InviteDeps, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname === '/-/api/invite') {
    if (req.method !== 'POST') return json(res, 405, { error: 'Send it with POST.' }), true;
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'Send JSON.' }), true;
    const token = sessionToken(req);
    if (!token) return json(res, 401, { error: 'Sign in to invite people.' }), true;
    const input = await readJson(req);
    const space = typeof input?.space === 'string' ? input.space.trim().toLowerCase() : '';
    if (!space) return json(res, 400, { error: 'Send a space.' }), true;
    try {
      if (input?.revoke === true) {
        const done = await asBuilder(deps, token, conn => conn.reducers.revokeSpaceInvites({ space }));
        return done ? json(res, 200, { ok: true }) : json(res, 401, { error: 'Sign in to invite people.' }), true;
      }
      const code = inviteCode();
      const done = await asBuilder(deps, token, conn => conn.reducers.createSpaceInvite({ space, code, days: INVITE_DAYS, maxUses: INVITE_USES }));
      if (!done) return json(res, 401, { error: 'Sign in to invite people.' }), true;
      return json(res, 200, { url: inviteUrl(originOf(req), space, code), days: INVITE_DAYS, maxUses: INVITE_USES }), true;
    } catch (error) {
      const message = messageOf(error);
      return json(res, /permission denied/.test(message) ? 403 : 400, { error: message }), true;
    }
  }

  const join = JOIN.exec(url.pathname);
  if (!join) return false;
  const [, space, code] = join;
  const action = `/-/join/${space}/${code}`;
  const signIn = `/-/login?next=${encodeURIComponent(action)}`;
  const token = sessionToken(req);
  if (req.method === 'GET' || req.method === 'HEAD') return html(res, 200, joinPage({ space, signedIn: !!token, action, signIn, origin: originOf(req) })), true;
  if (req.method !== 'POST') return html(res, 405, joinPage({ space, signedIn: !!token, action, signIn, error: 'Open the invite link to join.' })), true;
  if (!fromHere(req)) return html(res, 403, joinPage({ space, signedIn: !!token, action, signIn, error: 'Join from the invite page itself.' })), true;
  if (!token) {
    res.writeHead(303, { location: signIn, 'cache-control': 'no-store' });
    return res.end(), true;
  }
  try {
    const done = await asBuilder(deps, token, conn => conn.reducers.acceptSpaceInvite({ space, code }));
    if (!done) {
      res.writeHead(303, { location: signIn, 'cache-control': 'no-store' });
      return res.end(), true;
    }
  } catch (error) {
    return html(res, 400, joinPage({ space, signedIn: true, action, signIn, error: messageOf(error) })), true;
  }
  res.writeHead(303, { location: `/${space}`, 'cache-control': 'no-store' });
  res.end();
  return true;
}
