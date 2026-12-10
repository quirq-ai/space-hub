// git runs on repositories from anywhere: it never sees the xo keys or the
// admin's token, except as SPACEHUB_TOKEN when it pushes into the hub
// (github.ts and refplan.ts, the web service's GitHub sync).
export function childEnv() {
  const { SPACEHUB_XO_KEY: _key, SPACEHUB_XO_EXTRA_KEYS: _extra, SPACEHUB_ADMIN_TOKEN: _admin, ...rest } = process.env;
  return rest;
}
