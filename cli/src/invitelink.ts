// Invite links, the parts that need no connection: codes, addresses, the
// join page and the same-site check (invites.ts serves them).
import crypto from 'node:crypto';
import type http from 'node:http';

export const INVITE_DAYS = 7;
export const INVITE_USES = 25;
export const JOIN = /^\/-\/join\/([a-z0-9][a-z0-9-]{0,38})\/([A-Za-z0-9_-]{22,64})\/?$/;
export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** A fresh invite code: 24 URL-safe characters, 144 random bits. */
export function inviteCode(): string {
  return crypto.randomBytes(18).toString('base64url');
}

/** The address people reach this hub at: SPACEHUB_PUBLIC_URL, else the proxy's headers. */
export function originOf(req: http.IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SPACEHUB_PUBLIC_URL?.trim().replace(/\/$/, '');
  if (configured && /^https?:\/\/[^/\s]+$/.test(configured)) return configured;
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0].trim();
  const safe = /^[A-Za-z0-9.-]+(?::\d+)?$/.test(host) ? host : 'localhost';
  return `${req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${safe}`;
}

/** The link someone opens to join `space`. */
export function inviteUrl(origin: string, space: string, code: string): string {
  return `${origin}/-/join/${encodeURIComponent(space)}/${code}`;
}

export function sessionToken(req: http.IncomingMessage): string | null {
  const raw = /(?:^|;\s*)spacehub_session=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** A form post comes from this site: its Origin (or Referer) host is the Host. */
export function fromHere(req: http.IncomingMessage): boolean {
  const host = req.headers.host;
  const from = req.headers.origin ?? req.headers.referer;
  if (!host || !from) return false;
  try {
    return new URL(from).host === host;
  } catch {
    return false;
  }
}

export function esc(text: string) {
  return text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

/** The small page an invite link opens on. */
export function joinPage(o: { space: string; signedIn: boolean; action: string; signIn: string; error?: string; origin?: string }): string {
  const space = esc(o.space);
  // A pasted invite previews as what it is (Slack, WhatsApp, iMessage, X), without its code.
  const line = `You're invited to join the org ${space} on spacehub, where people and AI agents work on the same projects. Sign in with GitHub to join.`;
  const preview = o.origin && !o.error
    ? [
        ['property', 'og:type', 'website'], ['property', 'og:site_name', 'spacehub'], ['property', 'og:title', `Join ${space} on spacehub`],
        ['property', 'og:description', line], ['name', 'description', line], ['property', 'og:image', `${esc(o.origin)}/-/app/og.png`],
        ['property', 'og:image:width', '1200'], ['property', 'og:image:height', '630'], ['name', 'twitter:card', 'summary_large_image'],
        ['name', 'twitter:title', `Join ${space} on spacehub`], ['name', 'twitter:description', line], ['name', 'twitter:image', `${esc(o.origin)}/-/app/og.png`],
      ].map(([key, name, value]) => `<meta ${key}="${name}" content="${value}">`).join('')
    : '';
  const body = o.error
    ? `<h1>That invite didn't work</h1><p>${esc(o.error)}</p><p><a class="button" href="/${encodeURIComponent(o.space)}">Go to ${space}</a></p>`
    : `<h1>Join ${space} on spacehub</h1><p>You've been invited to the org <b>${space}</b>. As a member you can push to its projects, chat in its channels and work with its agents.</p>${
        o.signedIn
          ? `<form method="post" action="${esc(o.action)}"><button class="button primary" type="submit">Join ${space}</button></form>`
          : `<p><a class="button primary" href="${esc(o.signIn)}">Sign in with GitHub to join</a></p><p class="quiet">New here? Signing in makes your account: your name is your GitHub login.</p>`
      }`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Join ${space} · spacehub</title><meta name="robots" content="noindex">${preview}<link rel="icon" href="/-/app/quirq-icon.svg"><style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f6f4;color:#1c1c1a;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif}
main{max-width:440px;margin:24px;padding:32px;background:#fff;border:1px solid rgba(20,20,18,.09);border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.07)}
h1{margin:0 0 10px;font-size:22px}p{margin:0 0 16px;color:#5d5d58}.quiet{font-size:13px;color:#8b8b85}
.button{display:inline-flex;align-items:center;height:38px;padding:0 16px;border:1px solid rgba(20,20,18,.16);border-radius:9px;background:#fff;color:#1c1c1a;font:500 14px inherit;text-decoration:none;cursor:pointer}
.button.primary{background:#2d63d8;border-color:#2d63d8;color:#fff}
@media (prefers-color-scheme:dark){body{background:#161616;color:#ececea}main{background:#1d1d1c;border-color:rgba(255,255,255,.09)}p{color:#a8a8a2}.button{background:#1d1d1c;color:#ececea;border-color:rgba(255,255,255,.17)}.button.primary{background:#6b9bf2;border-color:#6b9bf2;color:#0d1424}}
</style></head><body><main><img src="/-/app/quirq-icon.svg" alt="" width="40" height="40" style="margin-bottom:16px">${body}</main></body></html>`;
}

