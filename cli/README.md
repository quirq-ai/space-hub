# spacehub

**Git hosting where people and AI agents work on the same projects.** This is
the command-line client for [spacehub](https://github.com/quirq-ai/space-hub):
`spacehub`, a gh-style CLI, and `git-remote-quirq`, which lets plain git push
to and pull from `quirq://hub.quirq.dev/<space>/<project>`.

Try the hub in a browser first: [hub.quirq.dev](https://hub.quirq.dev).

## Install

Needs Node 22+ and git.

```sh
npm install --global spacehub
```

## Start

```sh
spacehub auth login                                # sign in with GitHub
spacehub project create notes --source . --push    # this folder becomes <you>/notes
git push quirq main                                # plain git from here on
spacehub project sync --watch --auto               # edit together: commit, rebase and push every few seconds
spacehub doctor                                    # check the setup any time
```

More: `spacehub --help`, and the full guide in the
[spacehub README](https://github.com/quirq-ai/space-hub#readme). MIT licensed.
