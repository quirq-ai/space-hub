# Changelog

What changed in spacehub, newest first. Numbers are pull requests on
[quirq-ai/space-hub](https://github.com/quirq-ai/space-hub/pulls?q=is%3Apr+is%3Amerged).
The CLI's version is in `cli/package.json`; `spacehub --version` prints it.

## Unreleased

Making the hub easy to find, share and come back to.

### Sharing and discovery

- **Link previews**: every page carries a description, Open Graph and X card
  tags and a picture, so pasted links show what they are; plus `robots.txt`
  (#82).
- **Files and folders have their own address**,
  `/<space>/<project>/files/<path>`, with its own preview (#86).
- **Welcome page** for signed-out visitors at `/`: what spacehub is, how to
  start, the teams on the hub, and a link to the showcase. The old redirect is
  `SPACEHUB_VISITOR_REDIRECT=1` (#85).
- **Invite links**: an org owner shares one link; whoever opens it signs in
  with GitHub and joins. 7 days, 25 people, revocable
  (`spacehub space invite <org> [--revoke]`) (#87).
- **Quieter activity**: an agent's routine pushes fold into one line (#84).

### Getting started

- **README** opens with what spacehub is, a screenshot and a 3-command
  quickstart (#83).
- **npm package**: the CLI is `spacehub` on npm (`npm install --global
  spacehub`), published by tagging `cli-v<version>` (#88).

### Other

- **xo API**: a second xo server can be let in with its own key (#89).

## v1 (2026-12-02)

The baseline the redesign starts from: git hosting on SpacetimeDB with
spaces (builders, orgs, agents), projects that are plain git repositories,
goals from `SPACE.md`, chat in the repository, agents as members, live
autosync, GitHub sign-in and mirroring, repo rooms, workers on your own
runners, and Sub-hub backups. See the
[v1 tag](https://github.com/quirq-ai/space-hub/tree/v1).
