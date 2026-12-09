// spacehub: GitHub-shaped git hosting where the database is the server.
//
// The hub has GitHub's two levels. Every top-level name is a space (like a
// GitHub user or organization), and spaces hold projects (repositories),
// addressed as "space/project":
//
//   user            a builder: a person's login, one identity per name
//   space           the top-level names: a builder's personal space, an org,
//                   or an agent
//   space_role      owners and members of a space
//   project         a repository; `owner` is its space
//   git_ref         branch and tag pointers of a project (refs/heads/main -> oid)
//   git_object      content-addressed git objects of a project
//   object_chunk    bodies of objects larger than one chunk, split in order
//   project_member  collaborators on one project
//   presence        which connected clients follow which project right now
//   project_size    how many bytes of git objects each project stores
//   agent           an agent: a space of its own, with its own identity
//   agent_secret    (private) an agent's token, for its owners to launch it with
//   space_link      the GitHub user or organization a space mirrors
//   ref_sync        where GitHub had each mirrored ref at the last sync
//   question        a question asked in a repo room, and the agent that claimed it (explain.ts)
//   project_visibility  which projects are private (no row: public)
//   project_access  who may read which project (store.ts canRead, as rows)
//
// A database from before these names (when `space` held repositories) cannot
// take this schema, since SpacetimeDB renames neither tables nor columns. The
// server moves such a database aside and starts a new one (see
// docker/server-entrypoint.sh).
//
// Every table is private: clients read through per-caller views
// (visible_<table>, below the schema), which hide everything from
// non-members on a members-only hub.
//
// Reducers are the only write path, so every push is checked here: the
// caller must own or belong to the project's space (or collaborate on the
// project), every object must hash to its id, and a ref only moves if the
// caller saw its current value (compare-and-swap) and, unless forced, the
// move is a fast-forward.
import { schema, table, t, Router, SenderError, SyncResponse, type InferSchema, type ReducerCtx, type ViewCtx } from 'spacetimedb/server';
import { Identity, Timestamp } from 'spacetimedb';
import { Sha1, objectHeader } from './sha1';
import {
  CHUNK_SIZE, PRESENCE_STALE_SECONDS, canRead, checkAccessTable, commitParents, defaultVisibility, ensureHubRow, inSpace, isAdminIdentity, isMember as isHubMember, mayReadHub, memberKey, objectKey, ownsSpace,
  projectFor, publicReaderFor, readObject, refKey, refreshAccess, refreshAllAccess, refreshIdentityAccess, refreshSpaceAccess, roleKey, spaceFor, type Db, type Visibility,
} from './store';
import { renderUi } from './ui';
import { ApiError, parseQuery, renderApi, templateFiles } from './workspace';
import { SECRET_HEADER, VIEWER_HEADER, WEB_SECRET, WEB_SECRET_KEY, webViewer } from './reader';
import { addFiles, appendTurns, type NewObject } from './chat';
import { commitFiles, instantiate } from './space';
import { BUILTIN_TEMPLATE } from './spacetemplate';
import { CLAIM_SECONDS, DAY_SECONDS, DEFAULT_EXPLAIN_SPACE, EXPLAIN_PROMPT, ROOM_CHAT, capProblem, roomName } from './explain';
import { roomFiles } from './roomfiles';
import { OLDEST_PROTOCOL, PROTOCOL } from './protocol';

const MAX_OBJECT_SIZE = 100 * 1024 * 1024;
// Fetch windows are cut on `pos`, a running total of row weights per project.
const ROW_OVERHEAD = 64;

const user = table(
  { name: 'user' },
  {
    identity: t.identity().primaryKey(),
    username: t.string().unique(),
    createdAt: t.timestamp(),
  }
);

const project = table(
  { name: 'project' },
  {
    id: t.u64().primaryKey().autoInc(),
    fullName: t.string().unique(),
    owner: t.string().index('btree'),
    ownerIdentity: t.identity(),
    name: t.string(),
    description: t.string(),
    defaultBranch: t.string(),
    objectCount: t.u64(),
    objectPos: t.u64(),
    createdAt: t.timestamp(),
    pushedAt: t.timestamp(),
  }
);

const gitRef = table(
  { name: 'git_ref' },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(),
    projectId: t.u64().index('btree'),
    name: t.string(),
    oid: t.string(),
    updatedAt: t.timestamp(),
    updatedBy: t.identity(),
  }
);

const gitObject = table(
  {
    name: 'git_object',
    indexes: [{ accessor: 'byProjectPos', algorithm: 'btree', columns: ['projectId', 'pos'] }],
  },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(),
    projectId: t.u64().index('btree'), // single-column, for the views' semijoin from project_access
    pos: t.u64(),
    oid: t.string(),
    kind: t.string(),
    size: t.u64(),
    chunks: t.u32(),
    data: t.byteArray(),
  }
);

const objectChunk = table(
  {
    name: 'object_chunk',
    indexes: [{ accessor: 'byProjectOid', algorithm: 'btree', columns: ['projectId', 'oid'] }],
  },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(),
    projectId: t.u64().index('btree'), // single-column, for the views' semijoin from project_access
    oid: t.string(),
    idx: t.u32(),
    data: t.byteArray(),
  }
);

// Where a project was imported from (GitHub) and how the last import went.
// Written by the web service on behalf of the project's space owner.
const projectImport = table(
  { name: 'project_import' },
  {
    projectId: t.u64().primaryKey(),
    source: t.string(),
    status: t.string(), // running | done | failed
    message: t.string(),
    startedAt: t.timestamp(),
    updatedAt: t.timestamp(),
  }
);

// The GitHub account that built a project's code (its builder). Set on
// GitHub imports, or by hand. Projects without a row are credited to their
// import source's GitHub owner, else to the builder who made them here.
const projectBuilder = table(
  { name: 'project_builder' },
  {
    projectId: t.u64().primaryKey(),
    handle: t.string().index('btree'), // GitHub login, lowercase
    name: t.string(), // display name ("Anthropic" for anthropics)
    url: t.string(), // https://github.com/<login>
  }
);

// The hub's activity feed: every change, oldest first. Pages sort by `at`.
// Append-only: no reducer deletes a row (a rename only rewrites names in
// them), and the web service journals every row to disk (activityjournal.ts).
const activity = table(
  { name: 'activity' },
  {
    id: t.u64().primaryKey().autoInc(),
    at: t.timestamp().index('btree'),
    projectId: t.u64().index('btree'), // the project; 0 for events about a space (an org, a builder joining)
    path: t.string(), // space/project at the time, or the space's name; kept after a delete
    agent: t.string(), // who did it: a builder (or an agent)
    kind: t.string(), // agent_registered (a builder joined), project_created, org_created, ref_updated, ...
    subject: t.string(), // ref name, GitHub source or builder login
    oid: t.string(), // commit or tag the event points at
    count: t.u32(), // new commits in a push, or refs in an import
    text: t.string(), // commit subject, import message, builder name, what changed
  }
);

// Collaborators on one project, besides its space's owners and members
// (GitHub's repository collaborators). Its space's owners add and remove
// them; a collaborator can also leave.
const projectMember = table(
  { name: 'project_member' },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(), // "<projectId>:<builder>"
    projectId: t.u64().index('btree'), // the project
    agent: t.string().index('btree'), // the collaborator
    addedBy: t.string(),
    addedAt: t.timestamp(),
  }
);

// The hub's top-level names, like GitHub's users and organizations: every
// /<name> is a space. A builder has a personal space of the same name, an
// org collects projects for several builders, and an agent is a space too.
// Agents, builders and orgs share these names.
const space = table(
  { name: 'space' },
  {
    name: t.string().primaryKey(), // lowercase, a valid GitHub login
    kind: t.string().index('btree'), // personal | org | agent
    displayName: t.string(), // as written, e.g. a GitHub organization's case
    description: t.string(),
    parent: t.string(), // the space that owns an agent; "" otherwise
    createdBy: t.string(),
    createdAt: t.timestamp(),
  }
);

// Who belongs to a space. Owners manage it (members, links, deletes); members
// push to every project in it and create projects. A personal space's owner
// is its builder, and an agent's owners are its parent space's owners, with
// no row for either.
const spaceRole = table(
  { name: 'space_role' },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(), // "<space>:<member>"
    space: t.string().index('btree'),
    member: t.string().index('btree'), // a builder or an agent
    role: t.string(), // owner | member
    addedBy: t.string(),
    addedAt: t.timestamp(),
  }
);

// One row per client connection that said which project (watchProject) or
// whole space (watchSpace) it follows: `project watch`, `project sync --watch`,
// autosync, `space sync` and running agents. The row goes with the connection
// (clientDisconnected). Clients repeat the call as a heartbeat; a row whose
// heartbeat stopped belongs to a connection the server never saw close, and
// is swept when the next client connects.
const presence = table(
  { name: 'presence' },
  {
    connectionId: t.connectionId().primaryKey(),
    projectId: t.u64().index('btree'), // the project; 0 when following a whole space
    agent: t.string(),
    mode: t.string(), // watch | sync | autosync | agent
    branch: t.string(), // what sync and autosync keep current ("" for watch)
    since: t.timestamp(),
    seenAt: t.timestamp(),
    space: t.string(), // the project's space, or the space followed whole
    host: t.string(), // where a running agent runs, as it says
  }
);

// How much a project stores: the bytes of its git objects as git counts them
// (uncompressed), kept as objects arrive. Every project has a row from the
// start.
const projectSize = table(
  { name: 'project_size' },
  {
    projectId: t.u64().primaryKey(),
    bytes: t.u64(),
  }
);

// An agent is a space (space kind "agent") with an identity of its own:
// it pushes as itself to its own projects and to the spaces it is connected
// to (as a member there). Its owners are its parent space's owners. XO Swarm
// launches it with `spacehub agent run`, which needs its token.
const agent = table(
  { name: 'agent' },
  {
    name: t.string().primaryKey(),
    identity: t.identity().unique(),
    createdBy: t.string(),
    createdAt: t.timestamp(),
  }
);

// Private: only the module reads it, for the agent's owners (agentToken).
const agentSecret = table({ name: 'agent_secret' }, { name: t.string().primaryKey(), token: t.string() });

// The GitHub account (user or organization) a space mirrors: its public
// repositories become projects with the same names, kept in step by the
// web service, which syncs as the hub admin. GitHub to hub only.
const spaceLink = table(
  { name: 'space_link' },
  {
    space: t.string().primaryKey(),
    source: t.string(), // https://github.com/<login>
    status: t.string(), // requested | running | done | failed
    message: t.string(),
    requestedAt: t.timestamp(),
    updatedAt: t.timestamp(),
    syncedAt: t.timestamp(), // the last sync that finished (the epoch before one has)
    projects: t.u32(), // repositories mirrored at the last sync
  }
);

// The GitHub organization whose picture an org shows, chosen by its owners.
// Only the picture and a link to it: nothing is mirrored, unlike space_link.
const spaceGithub = table(
  { name: 'space_github' },
  {
    space: t.string().primaryKey(),
    login: t.string(), // as written
    setBy: t.string(),
    setAt: t.timestamp(),
  }
);

// Where GitHub had each ref of a mirrored project at the last sync. A ref
// that still holds that value has no work done here, so it follows GitHub,
// force pushes included; a ref that moved here only moves forward, and is
// left alone and marked diverged when GitHub went another way.
const refSync = table(
  { name: 'ref_sync' },
  {
    key: t.string().primaryKey(), // "<projectId>:<ref>"
    projectId: t.u64().index('btree'),
    ref: t.string(),
    githubOid: t.string(),
    status: t.string(), // synced | diverged
    at: t.timestamp(),
  }
);

// The hub's settings: who its admin is ("admin") and where accounts come from
// ("accounts": "github" for sign-up with GitHub, "xo" once xo makes them;
// no row is open sign-up), its owner ("owner", "owner_login") and who may join
// ("join": "anyone", "allowlist" or "invite"; no row is anyone).
const hubState = table({ name: 'hub_state' }, { key: t.string().primaryKey(), value: t.string() });

// What xo.quirq.dev keeps for each xo user (Clerk only says who they are):
// their projects, spaces and invites, as one JSON document per Clerk user id.
// Private: only the admin (the server's own web service, for xo.quirq.dev)
// reads or writes it. `version` moves by one on every write, and a write must
// name the version it read (compare-and-swap).
const xoRecord = table(
  { name: 'xo_record' },
  {
    subject: t.string().primaryKey(),
    doc: t.string(),
    version: t.u64(),
    updatedAt: t.timestamp(),
  }
);

// The hub agent that xo made for a Clerk user: its name is the user's xo
// username, and its token is handed back to that user's xo on every machine.
// Private, like xo_record.
const xoAgent = table(
  { name: 'xo_agent' },
  {
    subject: t.string().primaryKey(),
    username: t.string().unique(),
    identity: t.identity().unique(),
    token: t.string(),
    createdAt: t.timestamp(),
  }
);

// Builders who signed up with GitHub: the GitHub account (by its id, which
// stays when the login is renamed), and the hub token the web service hands
// back whenever that account signs in again, on any machine. Private: only
// the admin (the server's own web service) reads or writes it.
const githubAccount = table(
  { name: 'github_account' },
  {
    githubId: t.u64().primaryKey(),
    login: t.string(), // the GitHub login at sign-up
    username: t.string().unique(),
    identity: t.identity().unique(),
    token: t.string(),
    createdAt: t.timestamp(),
  }
);

// Builders the hub's owner (or the admin) has suspended: by identity (as hex,
// like hub_state's admin), which stays when the builder is renamed. A
// suspended builder's writes are refused and the web service treats its
// sessions as signed out; its spaces and projects stay. A new table rather
// than a column on `user`, so no client has to change. Private: the web
// service reads it as the admin.
const builderSuspension = table(
  { name: 'builder_suspension' },
  {
    identity: t.string().primaryKey(),
    username: t.string().unique(), // kept current when the builder is renamed
    suspendedBy: t.string(),
    suspendedAt: t.timestamp(),
  }
);

// Who may join a hub whose join policy (hub_state "join") is "allowlist" or
// "invite": GitHub logins the owner let in, lowercased. Organizations are left
// for later (reading private org membership needs a GitHub scope the sign-in
// does not ask for). Private: the web service reads it as the admin.
const joinRule = table(
  { name: 'join_rule' },
  {
    login: t.string().primaryKey(),
    addedBy: t.string(),
    addedAt: t.timestamp(),
  }
);

// One-time invite codes the owner made: anyone holding one joins once, before
// it runs out. Only the code's SHA-1 is kept (the owner is shown the code
// once), so the table, its backups included, gives no one a way in.
// `usedBy` is "" until someone joins with it. Private, like join_rule.
const joinInvite = table(
  { name: 'join_invite' },
  {
    id: t.u64().primaryKey().autoInc(),
    codeHash: t.string().unique(),
    createdBy: t.string(),
    createdAt: t.timestamp(),
    expiresAt: t.timestamp(),
    usedBy: t.string(),
    usedAt: t.timestamp(), // createdAt until used
  }
);

// A second name of a builder's personal space: the xo username of a builder
// whose GitHub login is another name, or the name a builder had before xo
// moved it to its GitHub account. /<name>/... shows the same pages as the
// space's own name, every reducer takes either, and nobody else can take it.
const spaceAlias = table(
  { name: 'space_alias' },
  {
    name: t.string().primaryKey(),
    space: t.string().index('btree'),
    createdAt: t.timestamp(),
  }
);

// The GitHub account an xo user (a Clerk user id) connected to XO, and its
// builder: signing in with xo is signing in as that GitHub account's builder.
// `xoName` is their xo username at the last sign-in, the builder's display
// name. Private, like xo_agent.
const xoLink = table(
  { name: 'xo_link' },
  {
    subject: t.string().primaryKey(),
    githubId: t.u64().unique(),
    username: t.string().index('btree'),
    xoName: t.string(),
    linkedAt: t.timestamp(),
    updatedAt: t.timestamp(),
  }
);

// A runner a person connected: a service that runs workers and speaks the Worker Protocol
// (docs/specs/2026-11-03-workers-on-your-own-runners-design.md). Its token is sealed by the web service
// (AES-256-GCM with SPACEHUB_SECRET_KEY, kept out of /data). Private: only the admin (the web service) reads or
// writes it.
const runner = table(
  { name: 'runner' },
  {
    id: t.string().primaryKey(),
    owner: t.string().index('btree'),
    name: t.string(),
    kind: t.string(), // what the runner says it is, a label only
    url: t.string(),
    sealedToken: t.string(),
    capabilities: t.string(), // JSON from GET /api/worker
    isDefault: t.bool(),
    connectedAt: t.timestamp(),
    checkedAt: t.timestamp(),
  }
);

// A worker launched from a chat: which runner (and its address, to link it back after a reconnect), who
// launched it where, and a copy of its last result. Private, like runner.
const worker = table(
  { name: 'worker' },
  {
    taskId: t.string().primaryKey(),
    runnerId: t.string().index('btree'),
    runnerUrl: t.string(),
    launcher: t.string().index('btree'),
    space: t.string(),
    project: t.string(),
    conversation: t.string(),
    title: t.string(),
    status: t.string(),
    result: t.string(), // JSON {summary, links, error}, copied when a turn ends
    createdAt: t.timestamp(),
    updatedAt: t.timestamp(),
  }
);

// A question asked in a repo room (explain.ts): who asked, which agent
// claimed it, and where it stands ("open", "claimed", "answered"). The turns
// themselves are in the room's chat log. Connected agents follow new
// questions live (visible_question).
const question = table(
  { name: 'question' },
  {
    key: t.string().primaryKey(), // "<project id>:<id>"
    id: t.string(),
    projectId: t.u64().index('btree'),
    project: t.string(),
    space: t.string().index('btree'),
    conversation: t.string(),
    kind: t.string(), // "question", or "explain" (the room's first ask, outside the caps)
    asker: t.string().index('btree'),
    content: t.string(),
    status: t.string(),
    agent: t.string(),
    askedAt: t.timestamp(),
    claimedAt: t.timestamp(),
    answeredAt: t.timestamp(),
  }
);

// Which projects are private: "private", or "public" (no row is public, as
// every project was before this table). A new table rather than a project
// column, so no client has to change. Owners of the project's space set it
// (setProjectVisibility).
const projectVisibility = table(
  { name: 'project_visibility' },
  {
    projectId: t.u64().primaryKey(),
    visibility: t.string(), // private | public
    setBy: t.string(),
    setAt: t.timestamp(),
  }
);

// Who may read which project, as rows: store.ts canRead, materialised so the
// views can filter it by the caller and semijoin it to the content tables
// (a semijoin compares single indexed columns only). One row for PUBLIC_READER
// per public project, one per reader of a private one; store.ts explains the
// choice. Derived data only: the reducers that change who may read keep it
// current (refreshAccess), and rebuildAccess / checkAccess rebuild or check it
// from scratch.
const projectAccess = table(
  { name: 'project_access' },
  {
    id: t.u64().primaryKey().autoInc(),
    identity: t.identity().index('btree'),
    projectId: t.u64().index('btree'),
  }
);

const spacetimedb = schema({
  user,
  project,
  gitRef,
  gitObject,
  objectChunk,
  projectImport,
  projectBuilder,
  activity,
  projectMember,
  presence,
  space,
  spaceRole,
  spaceLink,
  spaceGithub,
  refSync,
  projectSize,
  agent,
  agentSecret,
  hubState,
  xoRecord,
  xoAgent,
  githubAccount,
  builderSuspension,
  joinRule,
  joinInvite,
  spaceAlias,
  xoLink,
  runner,
  worker,
  question,
  projectVisibility,
  projectAccess,
});
export default spacetimedb;

type Ctx = ReducerCtx<InferSchema<typeof spacetimedb>>;

// ---------------------------------------------------------------- what clients read
//
// Every table above is private: clients (the CLI, agents, the web service)
// read them through these views, one per table, named visible_<table>. Each
// is computed for the caller:
//   - on a members-only hub (setMembersOnly) whoever is not a member (store.ts
//     isMember) nor the admin gets an empty query, even with a raw SpacetimeDB
//     client (no "membersOnly" in hub_state, the default: everyone passes);
//   - the directory (builders, spaces, roles, agents, ...) is then whole:
//     space names are not secret;
//   - everything that belongs to a project (the project row, its refs,
//     objects, members, activity, presence, questions, ...) holds only the
//     projects the caller may read (store.ts canRead), as project_access rows:
//     the caller's own rows and PUBLIC_READER's, semijoined to the table on
//     its project id. The admin (the web service) gets every row and filters
//     per person itself. Rows about no project (projectId 0) pass through
//     the hub row (store.ts HUB_ROW). Activity of a deleted project has no
//     access rows left, so only the admin reads it.
// The views keep their names and rows, so clients did not change for this.

const viewDb = (ctx: { db: unknown }) => ctx.db as Db;
const NOTHING = () => false;
type ViewContext = ViewCtx<InferSchema<typeof spacetimedb>>;

// Who passes at all, and who reads every project.
function viewer(ctx: ViewContext): 'nobody' | 'admin' | 'reader' {
  const db = viewDb(ctx);
  if (!mayReadHub(db, ctx.sender)) return 'nobody';
  return isAdminIdentity(db, ctx.sender) ? 'admin' : 'reader';
}

// The caller's project_access rows: its own, and PUBLIC_READER's (public
// projects and the hub row). publicReaderFor, not PUBLIC_READER: see store.ts.
const myAccess = (ctx: ViewContext) =>
  ctx.from.projectAccess.where(r => r.identity.eq(ctx.sender).or(r.identity.eq(publicReaderFor(ctx.sender))));

// A directory table: whole for whoever may read the hub.
const directory = <Q>(ctx: ViewContext, whole: Q, none: Q): Q => (viewer(ctx) === 'nobody' ? none : whole);

export const visibleUser = spacetimedb.view({ name: 'visible_user', public: true }, t.array(user.rowType), ctx =>
  directory(ctx, ctx.from.user, ctx.from.user.where(NOTHING))
);
export const visibleSpace = spacetimedb.view({ name: 'visible_space', public: true }, t.array(space.rowType), ctx =>
  directory(ctx, ctx.from.space, ctx.from.space.where(NOTHING))
);
export const visibleSpaceRole = spacetimedb.view({ name: 'visible_space_role', public: true }, t.array(spaceRole.rowType), ctx =>
  directory(ctx, ctx.from.spaceRole, ctx.from.spaceRole.where(NOTHING))
);
export const visibleSpaceLink = spacetimedb.view({ name: 'visible_space_link', public: true }, t.array(spaceLink.rowType), ctx =>
  directory(ctx, ctx.from.spaceLink, ctx.from.spaceLink.where(NOTHING))
);
export const visibleSpaceGithub = spacetimedb.view({ name: 'visible_space_github', public: true }, t.array(spaceGithub.rowType), ctx =>
  directory(ctx, ctx.from.spaceGithub, ctx.from.spaceGithub.where(NOTHING))
);
export const visibleAgent = spacetimedb.view({ name: 'visible_agent', public: true }, t.array(agent.rowType), ctx =>
  directory(ctx, ctx.from.agent, ctx.from.agent.where(NOTHING))
);
export const visibleSpaceAlias = spacetimedb.view({ name: 'visible_space_alias', public: true }, t.array(spaceAlias.rowType), ctx =>
  directory(ctx, ctx.from.spaceAlias, ctx.from.spaceAlias.where(NOTHING))
);

// Project-scoped tables. Each spells out its three cases (the query builder's
// types don't let one helper take every table).
export const visibleProject = spacetimedb.view({ name: 'visible_project', public: true }, t.array(project.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.project.where(NOTHING);
  if (who === 'admin') return ctx.from.project;
  return myAccess(ctx).rightSemijoin(ctx.from.project, (a, p) => a.projectId.eq(p.id));
});
export const visibleGitRef = spacetimedb.view({ name: 'visible_git_ref', public: true }, t.array(gitRef.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.gitRef.where(NOTHING);
  if (who === 'admin') return ctx.from.gitRef;
  return myAccess(ctx).rightSemijoin(ctx.from.gitRef, (a, r) => a.projectId.eq(r.projectId));
});
export const visibleGitObject = spacetimedb.view({ name: 'visible_git_object', public: true }, t.array(gitObject.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.gitObject.where(NOTHING);
  if (who === 'admin') return ctx.from.gitObject;
  return myAccess(ctx).rightSemijoin(ctx.from.gitObject, (a, o) => a.projectId.eq(o.projectId));
});
export const visibleObjectChunk = spacetimedb.view({ name: 'visible_object_chunk', public: true }, t.array(objectChunk.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.objectChunk.where(NOTHING);
  if (who === 'admin') return ctx.from.objectChunk;
  return myAccess(ctx).rightSemijoin(ctx.from.objectChunk, (a, c) => a.projectId.eq(c.projectId));
});
export const visibleProjectImport = spacetimedb.view({ name: 'visible_project_import', public: true }, t.array(projectImport.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.projectImport.where(NOTHING);
  if (who === 'admin') return ctx.from.projectImport;
  return myAccess(ctx).rightSemijoin(ctx.from.projectImport, (a, i) => a.projectId.eq(i.projectId));
});
export const visibleProjectBuilder = spacetimedb.view({ name: 'visible_project_builder', public: true }, t.array(projectBuilder.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.projectBuilder.where(NOTHING);
  if (who === 'admin') return ctx.from.projectBuilder;
  return myAccess(ctx).rightSemijoin(ctx.from.projectBuilder, (a, b) => a.projectId.eq(b.projectId));
});
export const visibleActivity = spacetimedb.view({ name: 'visible_activity', public: true }, t.array(activity.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.activity.where(NOTHING);
  if (who === 'admin') return ctx.from.activity;
  return myAccess(ctx).rightSemijoin(ctx.from.activity, (a, e) => a.projectId.eq(e.projectId));
});
export const visibleProjectMember = spacetimedb.view({ name: 'visible_project_member', public: true }, t.array(projectMember.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.projectMember.where(NOTHING);
  if (who === 'admin') return ctx.from.projectMember;
  return myAccess(ctx).rightSemijoin(ctx.from.projectMember, (a, m) => a.projectId.eq(m.projectId));
});
export const visiblePresence = spacetimedb.view({ name: 'visible_presence', public: true }, t.array(presence.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.presence.where(NOTHING);
  if (who === 'admin') return ctx.from.presence;
  return myAccess(ctx).rightSemijoin(ctx.from.presence, (a, p) => a.projectId.eq(p.projectId));
});
export const visibleRefSync = spacetimedb.view({ name: 'visible_ref_sync', public: true }, t.array(refSync.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.refSync.where(NOTHING);
  if (who === 'admin') return ctx.from.refSync;
  return myAccess(ctx).rightSemijoin(ctx.from.refSync, (a, s) => a.projectId.eq(s.projectId));
});
export const visibleProjectSize = spacetimedb.view({ name: 'visible_project_size', public: true }, t.array(projectSize.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.projectSize.where(NOTHING);
  if (who === 'admin') return ctx.from.projectSize;
  return myAccess(ctx).rightSemijoin(ctx.from.projectSize, (a, s) => a.projectId.eq(s.projectId));
});
export const visibleQuestion = spacetimedb.view({ name: 'visible_question', public: true }, t.array(question.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.question.where(NOTHING);
  if (who === 'admin') return ctx.from.question;
  return myAccess(ctx).rightSemijoin(ctx.from.question, (a, q) => a.projectId.eq(q.projectId));
});
// Which of the projects the caller reads are private, for the CLI's project
// list and view. A new view, so older clients see no change.
export const visibleProjectVisibility = spacetimedb.view({ name: 'visible_project_visibility', public: true }, t.array(projectVisibility.rowType), ctx => {
  const who = viewer(ctx);
  if (who === 'nobody') return ctx.from.projectVisibility.where(NOTHING);
  if (who === 'admin') return ctx.from.projectVisibility;
  return myAccess(ctx).rightSemijoin(ctx.from.projectVisibility, (a, v) => a.projectId.eq(v.projectId));
});

const ObjectIn = t.object('ObjectIn', {
  oid: t.string(),
  kind: t.string(),
  data: t.byteArray(),
});

// Space names (builders, orgs, agents) are GitHub logins, lowercased,
// so any GitHub user or organization has the same name here.
const USERNAME = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
// First path segments the server's proxy and the app need for themselves
// (/subhub/<name> is a connected sub-hub's page, /gh/<owner>/<repo> a repo room).
const RESERVED_USERNAMES = new Set(['v1', 'healthz', 'subhub', 'gh']);
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
// Project names are GitHub repository names.
const PROJECT_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const OID = /^[0-9a-f]{40}$/;
const KINDS = new Set(['commit', 'tree', 'blob', 'tag']);
const ZERO_OID = '';

// The hub admin acting for a space that mirrors GitHub (the web service's
// sync). Shown in the activity feed as "GitHub sync".
const SYNCER = '-github';

function isAdmin(ctx: Ctx) {
  return ctx.db.hubState.key.find('admin')?.value === ctx.sender.toHexString();
}

function isSyncer(ctx: Ctx, space: string) {
  return isAdmin(ctx) && !!ctx.db.spaceLink.space.find(space);
}

function isSuspended(ctx: Ctx, identity: Identity) {
  return !!ctx.db.builderSuspension.identity.find(identity.toHexString());
}

function suspendedError(name: string) {
  return new SenderError(`the builder "${name}" is suspended on this hub; ask the hub's owner`);
}

function requireUser(ctx: Ctx) {
  const me = ctx.db.user.identity.find(ctx.sender);
  if (!me) throw new SenderError('no builder name yet: run spacehub auth login --builder <name>');
  if (isSuspended(ctx, ctx.sender)) throw suspendedError(me.username);
  return me;
}

// Who is calling: a builder's name, an agent's name, or null. A suspended
// builder is nobody, so every permission check refuses it.
function actorName(ctx: Ctx): string | null {
  const me = ctx.db.user.identity.find(ctx.sender);
  if (me) return isSuspended(ctx, ctx.sender) ? null : me.username;
  return actingAgent(ctx);
}

// The calling agent's name, or null: also null for an agent none of whose
// owners is a member any more (its builder was suspended), so it is refused
// wherever its builder would be.
function actingAgent(ctx: Ctx): string | null {
  const agent = ctx.db.agent.identity.find(ctx.sender);
  return agent && isHubMember(ctx.db, ctx.sender) ? agent.name : null;
}

function requireActor(ctx: Ctx): string {
  const user = ctx.db.user.identity.find(ctx.sender);
  if (user && isSuspended(ctx, ctx.sender)) throw suspendedError(user.username);
  const agent = user ? null : ctx.db.agent.identity.find(ctx.sender);
  if (agent && !actingAgent(ctx)) throw new SenderError(`the agent "${agent.name}" has no owner left on this hub (its builder is suspended); ask the hub's owner`);
  const me = actorName(ctx);
  if (!me) throw new SenderError('no builder or agent name for this identity: run spacehub auth login --builder <name>');
  return me;
}

function requireSpace(ctx: Ctx, name: string) {
  const row = ctx.db.space.name.find(name);
  if (!row) throw new SenderError(`no space named "${name}"`);
  return row;
}

const isOwner = (ctx: Ctx, space: string, actor: string | null) => ownsSpace(ctx.db, space, actor);
const isMember = (ctx: Ctx, space: string, actor: string | null) => inSpace(ctx.db, space, actor);

function requireSpaceOwner(ctx: Ctx, space: string) {
  const row = requireSpace(ctx, space);
  if (!isOwner(ctx, space, actorName(ctx))) throw new SenderError(`permission denied: only owners of "${space}" can do this`);
  return row;
}

// A project the caller may read (store.ts canRead). Every reducer that names
// a project finds it here, so the read rule holds for clients that call
// reducers directly, not only behind the web service. A project the caller
// may not read answers exactly as a missing one: the error never tells a
// stranger that a private name exists.
function requireProject(ctx: Ctx, fullName: string) {
  const row = ctx.db.project.fullName.find(fullName);
  if (!row || !canRead(ctx.db, ctx.sender, row.id)) throw new SenderError(`project "${fullName}" not found`);
  return row;
}

// Owner-only actions on a project: edits, imports, builder credits,
// collaborators, delete. The owners of its space.
function requireProjectAdmin(ctx: Ctx, fullName: string) {
  const row = requireProject(ctx, fullName);
  if (!isOwner(ctx, row.owner, actorName(ctx)) && !isSyncer(ctx, row.owner)) {
    throw new SenderError(`permission denied: only owners of "${row.owner}" can change "${fullName}"`);
  }
  return row;
}

// Pushes: the space's owners and members, and the project's collaborators.
function requireWritable(ctx: Ctx, fullName: string) {
  const row = requireProject(ctx, fullName);
  const me = actorName(ctx);
  if (isMember(ctx, row.owner, me) || isSyncer(ctx, row.owner)) return row;
  if (me && ctx.db.projectMember.key.find(memberKey(row.id, me))) return row;
  throw new SenderError(`permission denied: you are not an owner or member of "${row.owner}", nor a collaborator on "${fullName}"`);
}

function validRefName(name: string) {
  if (!name.startsWith('refs/') || name.length > 255) return false;
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return !name.split('/').some(part => part === '' || part.startsWith('.'));
}

const textDecoder = new TextDecoder('utf-8');
const IMPORT_STALE_MICROS = 3_600_000_000n;

interface ActivityIn {
  kind: string;
  at?: Timestamp;
  projectId?: bigint;
  path?: string;
  agent?: string;
  subject?: string;
  oid?: string;
  count?: number;
  text?: string;
}

function logActivity(ctx: Ctx, e: ActivityIn) {
  ctx.db.activity.insert({
    id: 0n,
    at: e.at ?? ctx.timestamp,
    projectId: e.projectId ?? 0n,
    path: e.path ?? '',
    agent: e.agent ?? actorName(ctx) ?? (isAdmin(ctx) ? SYNCER : ''),
    kind: e.kind,
    subject: e.subject ?? '',
    oid: e.oid ?? '',
    count: e.count ?? 0,
    text: (e.text ?? '').slice(0, 300),
  });
}

// While a GitHub import runs its many ref updates are not logged one by
// one; the import's own events summarize them.
function importing(ctx: Ctx, projectId: bigint) {
  const row = ctx.db.projectImport.projectId.find(projectId);
  return !!row && row.status === 'running' && ctx.timestamp.microsSinceUnixEpoch - row.updatedAt.microsSinceUnixEpoch < IMPORT_STALE_MICROS;
}

// First line of a commit's (or annotated tag's) message.
function subjectOf(ctx: Ctx, projectId: bigint, oid: string) {
  const obj = readObject(ctx.db, projectId, oid);
  if (!obj) return '';
  const text = textDecoder.decode(obj.data.subarray(0, 64 * 1024));
  const split = text.indexOf('\n\n');
  return split >= 0 ? text.slice(split + 2).split('\n')[0].slice(0, 200) : '';
}

// Commits from `from` back to `to` along first parents (0 when unknown).
function firstParentDistance(ctx: Ctx, projectId: bigint, from: string, to: string, cap = 1000) {
  let oid = from;
  for (let n = 0; n < cap; n++) {
    if (oid === to) return n;
    const obj = readObject(ctx.db, projectId, oid);
    if (!obj || obj.kind !== 'commit') return 0;
    const parent = commitParents(obj.data)[0];
    if (!parent) return 0;
    oid = parent;
  }
  return 0;
}

function isAncestor(ctx: Ctx, projectId: bigint, ancestor: string, tip: string): boolean {
  const seen = new Set<string>([tip]);
  const queue = [tip];
  while (queue.length > 0) {
    const oid = queue.shift()!;
    if (oid === ancestor) return true;
    const obj = readObject(ctx.db, projectId, oid);
    if (!obj || obj.kind !== 'commit') continue;
    for (const parent of commitParents(obj.data)) {
      if (!seen.has(parent)) {
        seen.add(parent);
        queue.push(parent);
      }
    }
  }
  return false;
}

// Count `bytes` more for a project that is already counted.
function grow(ctx: Ctx, projectId: bigint, bytes: bigint) {
  const row = ctx.db.projectSize.projectId.find(projectId);
  if (row && bytes > 0n) ctx.db.projectSize.projectId.update({ ...row, bytes: row.bytes + bytes });
}

function insertObject(ctx: Ctx, sp: { id: bigint; objectCount: bigint; objectPos: bigint }, oid: string, kind: string, size: number, chunks: number, data: Uint8Array) {
  sp.objectCount += 1n;
  sp.objectPos += BigInt(data.length + ROW_OVERHEAD);
  ctx.db.gitObject.insert({
    id: 0n,
    key: objectKey(sp.id, oid),
    projectId: sp.id,
    pos: sp.objectPos,
    oid,
    kind,
    size: BigInt(size),
    chunks,
    data,
  });
}

// A new top-level name: free across builders, orgs and agents.
function checkSpaceName(ctx: Ctx, name: string) {
  if (!USERNAME.test(name)) {
    throw new SenderError('a name is 1-39 lowercase letters, digits or inner hyphens');
  }
  if (RESERVED_USERNAMES.has(name)) throw new SenderError(`the name "${name}" is reserved`);
  if (ctx.db.user.username.find(name) || ctx.db.space.name.find(name) || ctx.db.spaceAlias.name.find(name)) {
    throw new SenderError(`the name "${name}" is taken`);
  }
}

// A builder's login and its personal space. Every way a new builder is made
// ends here, so this is the one place the hub's join policy is checked
// (mayJoin): `join` is what the caller knows of the person, a GitHub login the
// web service checked with GitHub and/or an invite code they brought.
function addBuilder(ctx: Ctx, identity: Identity, username: string, join: JoinCredentials) {
  checkSpaceName(ctx, username);
  mayJoin(ctx, username, join);
  ctx.db.user.insert({ identity, username, createdAt: ctx.timestamp });
  ctx.db.space.insert({ name: username, kind: 'personal', displayName: username, description: '', parent: '', createdBy: username, createdAt: ctx.timestamp });
  logActivity(ctx, { kind: 'agent_registered', agent: username });
  // A new builder reads no private project yet, unless rows already name it.
  refreshIdentityAccess(ctx.db, identity);
}

// Where builders come from: "open" (anyone registers a name), "github" (sign
// up with a GitHub account, through the web service) or "xo".
function accounts(ctx: Ctx) {
  return ctx.db.hubState.key.find('accounts')?.value ?? 'open';
}

// A name registered on an open hub is no GitHub login anyone checked, so on a
// hub whose join policy is not "anyone" it joins only with an invite code.
function registerBuilder(ctx: Ctx, username: string, invite: string) {
  const source = accounts(ctx);
  if (source === 'xo') throw new SenderError('builders on this hub are made by xo: run xo login');
  if (source === 'github') {
    throw new SenderError('builders on this hub sign up with GitHub: log in with gh auth login, then run spacehub auth login');
  }
  const existing = ctx.db.user.identity.find(ctx.sender);
  if (existing) throw new SenderError(`this identity is already the builder "${existing.username}"`);
  const agent = ctx.db.agent.identity.find(ctx.sender);
  if (agent) throw new SenderError(`this identity is the agent "${agent.name}"`);
  addBuilder(ctx, ctx.sender, username, { invite });
}

export const registerUser = spacetimedb.reducer({ username: t.string() }, (ctx, { username }) => registerBuilder(ctx, username, ''));

// The same with an invite code (spacehub auth login --builder <name> --invite <code>).
export const registerWithInvite = spacetimedb.reducer({ username: t.string(), invite: t.string() }, (ctx, { username, invite }) =>
  registerBuilder(ctx, username, invite)
);

// A builder leaves the hub: its login, its personal space, its places in
// other spaces (its activity stays, recorded as builder_deleted). Its projects
// and agents go first (spacehub auth delete deletes them), and it cannot be
// the last owner of an org. Its name is free again afterwards.
export const deleteBuilder = spacetimedb.reducer(ctx => {
  const name = requireUser(ctx).username;
  const projects = [...ctx.db.project.owner.filter(name)].length;
  if (projects) throw new SenderError(`${name} still has ${projects} projects; delete them first`);
  const agents = [...ctx.db.space.kind.filter('agent')].filter(a => a.parent === name).map(a => a.name);
  if (agents.length) throw new SenderError(`${name} still owns the agents ${agents.join(', ')}; delete them first`);
  const roles = [...ctx.db.spaceRole.member.filter(name)];
  for (const r of roles) {
    if (r.role === 'owner' && [...ctx.db.spaceRole.space.filter(r.space)].filter(o => o.role === 'owner').length === 1) {
      throw new SenderError(`${name} is the last owner of "${r.space}"; add another owner first`);
    }
  }
  for (const r of roles) ctx.db.spaceRole.id.delete(r.id);
  // Its personal space goes as an org does (deleteOrg): the members it
  // added, its GitHub link and whoever follows it, so a builder who takes the
  // name later starts with none of them.
  for (const r of [...ctx.db.spaceRole.space.filter(name)]) ctx.db.spaceRole.id.delete(r.id);
  ctx.db.spaceLink.space.delete(name);
  for (const m of [...ctx.db.projectMember.agent.filter(name)]) ctx.db.projectMember.id.delete(m.id);
  for (const p of [...ctx.db.presence.iter()]) {
    if (p.agent === name || p.space === name || p.space.startsWith(`${name}/`)) ctx.db.presence.connectionId.delete(p.connectionId);
  }
  // Its activity stays: the feed is the hub's history and nothing in it is
  // ever deleted (the web service also journals every row to disk).
  logActivity(ctx, { kind: 'builder_deleted', path: name, agent: name, subject: name });
  const xo = [...ctx.db.xoAgent.iter()].find(a => a.username === name);
  if (xo) ctx.db.xoAgent.subject.delete(xo.subject);
  for (const link of [...ctx.db.xoLink.username.filter(name)]) ctx.db.xoLink.subject.delete(link.subject);
  for (const alias of [...ctx.db.spaceAlias.space.filter(name)]) ctx.db.spaceAlias.name.delete(alias.name);
  ctx.db.githubAccount.username.delete(name);
  // Their runners go (the tokens are theirs); their workers stay, so the chats still show what was done.
  for (const r of [...ctx.db.runner.owner.filter(name)]) ctx.db.runner.id.delete(r.id);
  ctx.db.space.name.delete(name);
  ctx.db.user.identity.delete(ctx.sender);
  // Its rows go, and an org it owned has one owner fewer for its agents.
  refreshAllAccess(ctx.db);
});

// ---------------------------------------------------------------- admin and xo

// The first identity to call this becomes the hub's admin, for good. The
// server's entrypoint calls it right after publishing, as the identity that
// owns the database, and refuses to start if someone else holds it.
export const claimAdmin = spacetimedb.reducer(ctx => {
  const admin = ctx.db.hubState.key.find('admin');
  if (admin) {
    if (admin.value !== ctx.sender.toHexString()) throw new SenderError('the hub admin is already another identity');
    return;
  }
  ctx.db.hubState.insert({ key: 'admin', value: ctx.sender.toHexString() });
});

function requireAdmin(ctx: Ctx) {
  if (ctx.db.hubState.key.find('admin')?.value !== ctx.sender.toHexString()) {
    throw new SenderError('permission denied: only the hub admin can do this');
  }
}

// The secret the web service sends with every page it asks for on a viewer's
// behalf (reader.ts). The web service makes a new one each time the container
// starts and sets it here as the admin; it never leaves the container, and
// hub_state is private. The same secret again changes nothing.
export const setWebSecret = spacetimedb.reducer({ secret: t.string() }, (ctx, { secret }) => {
  requireAdmin(ctx);
  if (!WEB_SECRET.test(secret)) throw new SenderError('the web secret is 32 to 256 letters, digits, "-" or "_"');
  setHubState(ctx, WEB_SECRET_KEY, secret);
});

// "open": anyone can register a name; "github": builders sign up with a
// GitHub account and get its login as their name; "xo": only xo makes them.
export const setAccounts = spacetimedb.reducer({ source: t.string() }, (ctx, { source }) => {
  requireAdmin(ctx);
  if (source !== 'xo' && source !== 'open' && source !== 'github') throw new SenderError('accounts are "open", "github" or come from "xo"');
  const row = ctx.db.hubState.key.find('accounts');
  if (row) ctx.db.hubState.key.update({ ...row, value: source });
  else ctx.db.hubState.insert({ key: 'accounts', value: source });
});

// ---------------------------------------------------------------- hub owner

// The hub's owner is a GitHub account, by its id, never a builder name: a
// name can be registered on an open hub, or taken by a rename, before the real
// owner arrives. The entrypoint names the owner's GitHub login on every start
// (hub_state "owner_login", setOwnerLogin); the first sign-in through GitHub
// whose checked login matches records that account's id (hub_state "owner").
// From then on the owner is whichever builder holds that GitHub account. With
// no owner_login, nothing here applies and the hub works as before.

function setHubState(ctx: Ctx, key: string, value: string | null) {
  const row = ctx.db.hubState.key.find(key);
  if (value === null) {
    if (row) ctx.db.hubState.key.delete(key);
  } else if (!row) ctx.db.hubState.insert({ key, value });
  else if (row.value !== value) ctx.db.hubState.key.update({ ...row, value });
}

// The builder that holds the owner's GitHub account, or null.
function hubOwner(ctx: { db: Db }) {
  const id = ctx.db.hubState.key.find('owner')?.value;
  if (!id || !/^[1-9][0-9]*$/.test(id)) return null;
  const account = ctx.db.githubAccount.githubId.find(BigInt(id));
  return account ? ctx.db.user.username.find(account.username) ?? null : null;
}

function isHubOwner(ctx: Ctx) {
  return hubOwner(ctx)?.identity.isEqual(ctx.sender) ?? false;
}

// A GitHub account the web service has just checked with GitHub signs in:
// it becomes the owner when none is recorded yet and its login is the one
// the hub was started with.
function noteOwner(ctx: Ctx, githubId: bigint, login: string) {
  const wanted = ctx.db.hubState.key.find('owner_login')?.value;
  if (!wanted || ctx.db.hubState.key.find('owner')) return;
  if (login.toLowerCase() === wanted.toLowerCase()) ctx.db.hubState.insert({ key: 'owner', value: githubId.toString() });
}

// The entrypoint, on every start: the owner's GitHub login (SPACEHUB_OWNER),
// or "" for none. The same login again changes nothing; a different one
// forgets the recorded owner, so that account's next sign-in claims the hub
// (how an operator recovers ownership). "" removes both: today's behaviour.
export const setOwnerLogin = spacetimedb.reducer({ login: t.string() }, (ctx, { login }) => {
  requireAdmin(ctx);
  const next = login.trim();
  if (next && !GITHUB_LOGIN.test(next)) throw new SenderError(`invalid GitHub login "${next}"`);
  const current = ctx.db.hubState.key.find('owner_login')?.value ?? '';
  if (current.toLowerCase() === next.toLowerCase()) return;
  setHubState(ctx, 'owner_login', next || null);
  setHubState(ctx, 'owner', null);
});

// A returning sign-in with GitHub (the web service checked the account): it
// may be the owner's first since the owner was named.
export const githubSignedIn = spacetimedb.reducer({ githubId: t.u64(), login: t.string() }, (ctx, { githubId, login }) => {
  requireAdmin(ctx);
  if (!ctx.db.githubAccount.githubId.find(githubId)) throw new SenderError('no builder for that GitHub account');
  if (!GITHUB_LOGIN.test(login)) throw new SenderError(`invalid GitHub login "${login}"`);
  noteOwner(ctx, githubId, login);
});

// Owner actions: the hub's owner, or the admin (by CLI) on a hub with none.
function requireHubOwner(ctx: Ctx): string {
  if (isAdmin(ctx)) return '-admin';
  const owner = hubOwner(ctx);
  if (!owner || !owner.identity.isEqual(ctx.sender)) throw new SenderError("permission denied: only the hub's owner can do this");
  if (isSuspended(ctx, ctx.sender)) throw suspendedError(owner.username);
  return owner.username;
}

// The owner suspends a builder: its writes are refused and the web service
// signs it out; nothing it made is removed. Suspending again changes nothing.
export const suspendBuilder = spacetimedb.reducer({ username: t.string() }, (ctx, { username }) => {
  const by = requireHubOwner(ctx);
  const builder = ctx.db.user.username.find(username);
  if (!builder) throw new SenderError(`no builder named "${username}"`);
  if (hubOwner(ctx)?.identity.isEqual(builder.identity)) throw new SenderError("the hub's owner cannot be suspended");
  const key = builder.identity.toHexString();
  if (ctx.db.builderSuspension.identity.find(key)) return;
  ctx.db.builderSuspension.insert({ identity: key, username, suspendedBy: by, suspendedAt: ctx.timestamp });
  // It and the agents it alone owns read no private project any more.
  refreshAllAccess(ctx.db);
});

// The owner lets a suspended builder back in. Restoring one who is not
// suspended changes nothing.
export const restoreBuilder = spacetimedb.reducer({ username: t.string() }, (ctx, { username }) => {
  requireHubOwner(ctx);
  const builder = ctx.db.user.username.find(username);
  if (!builder) throw new SenderError(`no builder named "${username}"`);
  if (ctx.db.builderSuspension.identity.delete(builder.identity.toHexString())) refreshAllAccess(ctx.db);
});

// ---------------------------------------------------------------- join gate

// Who may become a builder here (hub_state "join"):
//   "anyone"     anyone the sign-up path itself allows (no row: today's behaviour)
//   "allowlist"  GitHub logins in join_rule, the owner's login, or an invite code
//   "invite"     the same; the difference is how the hub presents itself
// Every new builder passes mayJoin (addBuilder); builders that already exist
// are never checked again, so changing the policy locks no one out.
const JOIN_POLICIES = ['anyone', 'allowlist', 'invite'] as const;
const INVITE_CODE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_INVITE_HOURS = 30 * 24;
const HOUR_MICROS = 3_600_000_000n;

interface JoinCredentials {
  login?: string; // a GitHub login the web service checked with GitHub
  invite?: string; // an invite code the person brought
}

function joinPolicy(ctx: Ctx): (typeof JOIN_POLICIES)[number] {
  const value = ctx.db.hubState.key.find('join')?.value;
  return value === 'allowlist' || value === 'invite' ? value : 'anyone';
}

function inviteHash(code: string) {
  return new Sha1().update(new TextEncoder().encode(code)).hex();
}

const refuseJoin = (why: string) => new SenderError(`not allowed to join this hub: ${why}`);

function mayJoin(ctx: Ctx, username: string, { login = '', invite = '' }: JoinCredentials) {
  const policy = joinPolicy(ctx);
  if (policy === 'anyone') return;
  const wanted = login.toLowerCase();
  if (wanted) {
    if (ctx.db.hubState.key.find('owner_login')?.value.toLowerCase() === wanted) return;
    if (ctx.db.joinRule.login.find(wanted)) return;
  }
  const code = invite.trim();
  if (code) {
    const row = code.length <= 128 ? ctx.db.joinInvite.codeHash.find(inviteHash(code)) : null;
    if (!row) throw refuseJoin('that invite code is not valid here; ask the hub\'s owner for a new one');
    if (row.usedBy) throw refuseJoin('that invite code was already used; ask the hub\'s owner for a new one');
    if (row.expiresAt.microsSinceUnixEpoch <= ctx.timestamp.microsSinceUnixEpoch) {
      throw refuseJoin('that invite code has expired; ask the hub\'s owner for a new one');
    }
    ctx.db.joinInvite.id.update({ ...row, usedBy: username, usedAt: ctx.timestamp });
    return;
  }
  if (policy === 'allowlist' && wanted) {
    throw refuseJoin(`the GitHub account ${login} is not on its allowlist; ask the hub's owner to add it, or for an invite code`);
  }
  throw refuseJoin(
    policy === 'allowlist'
      ? "it lets in only GitHub accounts on its allowlist, or someone with an invite code (spacehub auth login --invite <code>)"
      : "it is invite-only; ask the hub's owner for an invite code (spacehub auth login --invite <code>)"
  );
}

// The owner sets the join policy. Builders already here stay.
export const setJoinPolicy = spacetimedb.reducer({ policy: t.string() }, (ctx, { policy }) => {
  requireHubOwner(ctx);
  if (!(JOIN_POLICIES as readonly string[]).includes(policy)) throw new SenderError('the join policy is "anyone", "allowlist" or "invite"');
  // "anyone" is kept as a row too, so a later "set if unset" (the template's first start) leaves the owner's choice.
  setHubState(ctx, 'join', policy);
});

// The owner lets a GitHub login join (allowlist and invite hubs alike).
// Adding one that is there changes nothing.
export const allowJoin = spacetimedb.reducer({ login: t.string() }, (ctx, { login }) => {
  const by = requireHubOwner(ctx);
  const name = login.trim().replace(/^@/, '');
  if (!GITHUB_LOGIN.test(name)) throw new SenderError(`invalid GitHub login "${name}"`);
  const key = name.toLowerCase();
  if (!ctx.db.joinRule.login.find(key)) ctx.db.joinRule.insert({ login: key, addedBy: by, addedAt: ctx.timestamp });
});

// The owner takes a login off the list. A builder who joined with it stays
// (suspendBuilder removes one); removing one that is not there changes nothing.
export const disallowJoin = spacetimedb.reducer({ login: t.string() }, (ctx, { login }) => {
  requireHubOwner(ctx);
  ctx.db.joinRule.login.delete(login.trim().replace(/^@/, '').toLowerCase());
});

// The owner makes a one-time invite code, good for `hours`. The web service
// makes the code (a module has no secret randomness) and shows it once; only
// its hash is kept.
export const createInvite = spacetimedb.reducer({ code: t.string(), hours: t.u32() }, (ctx, { code, hours }) => {
  const by = requireHubOwner(ctx);
  if (!INVITE_CODE.test(code)) throw new SenderError('an invite code is 16 to 128 letters, digits, "-" or "_"');
  if (hours < 1 || hours > MAX_INVITE_HOURS) throw new SenderError(`an invite lasts 1 to ${MAX_INVITE_HOURS} hours`);
  const codeHash = inviteHash(code);
  if (ctx.db.joinInvite.codeHash.find(codeHash)) throw new SenderError('that invite code exists already');
  const expiresAt = new Timestamp(ctx.timestamp.microsSinceUnixEpoch + BigInt(hours) * HOUR_MICROS);
  ctx.db.joinInvite.insert({ id: 0n, codeHash, createdBy: by, createdAt: ctx.timestamp, expiresAt, usedBy: '', usedAt: ctx.timestamp });
});

// The owner revokes an invite nobody used yet (expired ones too). A used one
// stays as the record of who joined with it; one that is gone changes nothing.
export const revokeInvite = spacetimedb.reducer({ id: t.u64() }, (ctx, { id }) => {
  requireHubOwner(ctx);
  const row = ctx.db.joinInvite.id.find(id);
  if (!row) return;
  if (row.usedBy) throw new SenderError(`that invite was already used by ${row.usedBy}`);
  ctx.db.joinInvite.id.delete(id);
});

// The owner makes the hub members-only (on) or readable by anyone again
// (off). Off removes the setting, so the hub is exactly as one that never had
// it. Asking for what is already set changes nothing.
export const setMembersOnly = spacetimedb.reducer({ on: t.bool() }, (ctx, { on }) => {
  requireHubOwner(ctx);
  setHubState(ctx, 'membersOnly', on ? 'true' : null);
});

// The owner chooses whether new projects start public or private when whoever
// creates them does not choose. Public removes the setting, so the hub is
// exactly as one that never had it. Projects already made keep theirs. Asking
// for what is already set changes nothing.
export const setDefaultVisibility = spacetimedb.reducer({ visibility: t.string() }, (ctx, { visibility }) => {
  requireHubOwner(ctx);
  if (visibility !== 'public' && visibility !== 'private') throw new SenderError('visibility is "public" or "private"');
  setHubState(ctx, 'defaultVisibility', visibility === 'private' ? 'private' : null);
});

// Clerk user ids, as Clerk writes them (user_2abc...).
const XO_SUBJECT = /^[A-Za-z0-9_]{1,64}$/;
const MAX_XO_DOC = 256 * 1024;

function checkSubject(subject: string) {
  if (!XO_SUBJECT.test(subject)) throw new SenderError(`invalid xo user id "${subject}"`);
}

export const xoPutRecord = spacetimedb.reducer(
  { subject: t.string(), version: t.u64(), doc: t.string() },
  (ctx, { subject, version, doc }) => {
    requireAdmin(ctx);
    checkSubject(subject);
    if (doc.length > MAX_XO_DOC) throw new SenderError(`record is larger than ${MAX_XO_DOC} bytes`);
    try {
      const parsed: unknown = JSON.parse(doc);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    } catch {
      throw new SenderError('record must be a JSON object');
    }
    const current = ctx.db.xoRecord.subject.find(subject);
    const at = current?.version ?? 0n;
    if (at !== version) throw new SenderError(`stale: the record of ${subject} is at version ${at}`);
    const row = { subject, doc, version: at + 1n, updatedAt: ctx.timestamp };
    if (current) ctx.db.xoRecord.subject.update(row);
    else ctx.db.xoRecord.insert(row);
  }
);

// Make `identity` (a new identity whose token the admin holds) the agent
// `username` for the xo user `subject`.
export const xoLinkAgent = spacetimedb.reducer(
  { subject: t.string(), username: t.string(), identity: t.string(), token: t.string() },
  (ctx, { subject, username, identity: hex, token }) => {
    requireAdmin(ctx);
    checkSubject(subject);
    if (ctx.db.xoAgent.subject.find(subject)) throw new SenderError(`xo user ${subject} already has an agent`);
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(hex)) throw new SenderError('identity must be 64 hex digits');
    if (!token || token.length > 4096) throw new SenderError('invalid token');
    const identity = Identity.fromString(hex.replace(/^0x/, '').toLowerCase());
    if (ctx.db.user.identity.find(identity)) throw new SenderError('that identity is already a builder');
    // No GitHub login here: on a hub whose join policy is not "anyone", xo makes no such builder.
    addBuilder(ctx, identity, username, {});
    ctx.db.xoAgent.insert({ subject, username, identity, token, createdAt: ctx.timestamp });
  }
);

// Make `identity` (a new identity whose token the admin holds) the builder for
// the GitHub account `githubId`, named after its login. The web service calls
// this once it has checked the account with GitHub; on a hub whose builders
// come only from xo (accounts "xo"), GitHub sign-up is off.
function linkGithubBuilder(ctx: Ctx, githubId: bigint, login: string, hex: string, token: string, invite: string) {
  requireAdmin(ctx);
  if (accounts(ctx) === 'xo') throw new SenderError('builders on this hub are made by xo: run xo login');
  if (githubId === 0n) throw new SenderError('invalid GitHub account id');
  if (!GITHUB_LOGIN.test(login)) throw new SenderError(`invalid GitHub login "${login}"`);
  const known = ctx.db.githubAccount.githubId.find(githubId);
  if (known) throw new SenderError(`that GitHub account is already the builder "${known.username}"`);
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(hex)) throw new SenderError('identity must be 64 hex digits');
  if (!token || token.length > 4096) throw new SenderError('invalid token');
  const identity = Identity.fromString(hex.replace(/^0x/, '').toLowerCase());
  if (ctx.db.user.identity.find(identity) || ctx.db.agent.identity.find(identity)) throw new SenderError('that identity is already a builder or an agent');
  const username = login.toLowerCase();
  addBuilder(ctx, identity, username, { login, invite });
  ctx.db.githubAccount.insert({ githubId, login, username, identity, token, createdAt: ctx.timestamp });
  noteOwner(ctx, githubId, login);
}

export const githubLinkBuilder = spacetimedb.reducer(
  { githubId: t.u64(), login: t.string(), identity: t.string(), token: t.string() },
  (ctx, { githubId, login, identity, token }) => linkGithubBuilder(ctx, githubId, login, identity, token, '')
);

// The same for someone who brought an invite code (the sign-up page, or
// spacehub auth login --invite <code>), on a hub whose join policy needs one.
export const githubLinkBuilderWithInvite = spacetimedb.reducer(
  { githubId: t.u64(), login: t.string(), identity: t.string(), token: t.string(), invite: t.string() },
  (ctx, { githubId, login, identity, token, invite }) => linkGithubBuilder(ctx, githubId, login, identity, token, invite)
);

// An xo user signs in as the builder of the GitHub account they connected to
// XO (the web service checks both with the xo server). The builder is the
// GitHub account's own, made here on the first sign-in with `identity` (a new
// identity whose token the admin holds; "" when there is one already). A
// builder xo made before GitHub was needed (xo_agent) becomes that builder:
// renamed to the GitHub login when it has no builder yet, else merged into
// it, and its old name stays as a second name. The xo username is the
// display name and, when the web service offers it as `alias` (free, and no
// one else's GitHub login), a second name too.
export const xoLinkGithub = spacetimedb.reducer(
  { subject: t.string(), githubId: t.u64(), login: t.string(), xoName: t.string(), alias: t.string(), identity: t.string(), token: t.string() },
  (ctx, { subject, githubId, login, xoName, alias, identity: hex, token }) => {
    requireAdmin(ctx);
    checkSubject(subject);
    if (githubId === 0n) throw new SenderError('invalid GitHub account id');
    if (!GITHUB_LOGIN.test(login)) throw new SenderError(`invalid GitHub login "${login}"`);
    const known = ctx.db.githubAccount.githubId.find(githubId);
    const legacy = ctx.db.xoAgent.subject.find(subject);
    let builder: string;
    if (known) {
      builder = known.username;
      if (legacy) {
        ctx.db.xoAgent.subject.delete(subject);
        if (legacy.username !== builder) mergeBuilder(ctx, legacy.username, builder);
      }
    } else if (legacy) {
      builder = login.toLowerCase();
      ctx.db.xoAgent.subject.delete(subject);
      if (legacy.username !== builder) renameBuilder(ctx, legacy.username, builder);
      ctx.db.githubAccount.insert({ githubId, login, username: builder, identity: legacy.identity, token: legacy.token, createdAt: ctx.timestamp });
    } else {
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(hex)) throw new SenderError('a new builder needs an identity of 64 hex digits');
      if (!token || token.length > 4096) throw new SenderError('invalid token');
      const id = Identity.fromString(hex.replace(/^0x/, '').toLowerCase());
      if (ctx.db.user.identity.find(id) || ctx.db.agent.identity.find(id)) throw new SenderError('that identity is already a builder or an agent');
      builder = login.toLowerCase();
      addBuilder(ctx, id, builder, { login });
      ctx.db.githubAccount.insert({ githubId, login, username: builder, identity: id, token, createdAt: ctx.timestamp });
    }
    // One xo user per GitHub account: whoever connected it last.
    const other = ctx.db.xoLink.githubId.find(githubId);
    if (other && other.subject !== subject) ctx.db.xoLink.subject.delete(other.subject);
    const shown = xoName.trim().slice(0, 64);
    const link = ctx.db.xoLink.subject.find(subject);
    const row = { subject, githubId, username: builder, xoName: shown, linkedAt: link?.linkedAt ?? ctx.timestamp, updatedAt: ctx.timestamp };
    if (link) ctx.db.xoLink.subject.update(row);
    else ctx.db.xoLink.insert(row);
    const space = ctx.db.space.name.find(builder);
    if (space && shown && space.displayName !== shown) ctx.db.space.name.update({ ...space, displayName: shown });
    const second = alias.trim().toLowerCase();
    if (second && second !== builder && USERNAME.test(second) && !RESERVED_USERNAMES.has(second)) {
      const taken = ctx.db.user.username.find(second) || ctx.db.space.name.find(second) || ctx.db.spaceAlias.name.find(second);
      if (!taken) ctx.db.spaceAlias.insert({ name: second, space: builder, createdAt: ctx.timestamp });
    }
  }
);

// A builder's name changes to `to` (free): its login and personal space, and
// every row that names it. The old name becomes a second name.
function renameBuilder(ctx: Ctx, from: string, to: string) {
  checkSpaceName(ctx, to);
  const me = ctx.db.user.username.find(from);
  const space = ctx.db.space.name.find(from);
  if (!me || !space) throw new SenderError(`no builder named "${from}"`);
  ctx.db.user.identity.update({ ...me, username: to });
  const suspension = ctx.db.builderSuspension.identity.find(me.identity.toHexString());
  if (suspension) ctx.db.builderSuspension.identity.update({ ...suspension, username: to });
  ctx.db.space.insert({ ...space, name: to, displayName: space.displayName === from ? to : space.displayName, createdBy: to });
  moveBuilder(ctx, from, to);
  ctx.db.space.name.delete(from);
  refreshAllAccess(ctx.db);
}

// Builder `from` joins builder `into`: its projects, places in spaces and
// agents become `into`'s, its login goes (its token signs in no more), and
// its name becomes a second name of `into`.
function mergeBuilder(ctx: Ctx, from: string, into: string) {
  const me = ctx.db.user.username.find(from);
  if (!me || !ctx.db.user.username.find(into)) throw new SenderError(`cannot merge "${from}" into "${into}": both must be builders`);
  if (ctx.db.githubAccount.username.find(from)) throw new SenderError(`"${from}" is a GitHub account's builder; it is not merged`);
  moveBuilder(ctx, from, into);
  ctx.db.space.name.delete(from);
  ctx.db.builderSuspension.identity.delete(me.identity.toHexString());
  ctx.db.user.identity.delete(me.identity);
  refreshAllAccess(ctx.db);
}

const ROLE_RANK: Record<string, number> = { member: 1, owner: 2 };

// Every row that names builder `from` names `to` instead, and `from` is a
// second name of `to`. A project whose name `to` already uses gets the old
// space's name after it ("notes-suraj").
function moveBuilder(ctx: Ctx, from: string, to: string) {
  const moved = new Map<bigint, string>();
  for (const p of [...ctx.db.project.owner.filter(from)]) {
    let name = p.name;
    for (let n = 1; ctx.db.project.fullName.find(`${to}/${name}`); n++) name = n === 1 ? `${p.name}-${from}` : `${p.name}-${from}-${n}`;
    const fullName = `${to}/${name}`;
    ctx.db.project.id.update({ ...p, owner: to, name, fullName });
    moved.set(p.id, fullName);
  }
  // Places in spaces: the stronger role stays when `to` already has one.
  const keep = (r: Parameters<typeof ctx.db.spaceRole.insert>[0], space: string, member: string) => {
    ctx.db.spaceRole.id.delete(r.id);
    if (member === space) return;
    const there = ctx.db.spaceRole.key.find(roleKey(space, member));
    if (!there) ctx.db.spaceRole.insert({ ...r, id: 0n, key: roleKey(space, member), space, member });
    else if ((ROLE_RANK[r.role] ?? 0) > (ROLE_RANK[there.role] ?? 0)) ctx.db.spaceRole.id.update({ ...there, role: r.role });
  };
  for (const r of [...ctx.db.spaceRole.member.filter(from)]) keep(r, r.space, to);
  for (const r of [...ctx.db.spaceRole.space.filter(from)]) keep(r, to, r.member);
  for (const m of [...ctx.db.projectMember.agent.filter(from)]) {
    ctx.db.projectMember.id.delete(m.id);
    const owner = ctx.db.project.id.find(m.projectId)?.owner;
    if (owner !== to && !ctx.db.projectMember.key.find(memberKey(m.projectId, to))) {
      ctx.db.projectMember.insert({ ...m, id: 0n, key: memberKey(m.projectId, to), agent: to });
    }
  }
  for (const s of [...ctx.db.space.iter()]) {
    if (s.name !== from && (s.parent === from || s.createdBy === from)) {
      ctx.db.space.name.update({ ...s, parent: s.parent === from ? to : s.parent, createdBy: s.createdBy === from ? to : s.createdBy });
    }
  }
  for (const a of [...ctx.db.agent.iter()]) if (a.createdBy === from) ctx.db.agent.name.update({ ...a, createdBy: to });
  const link = ctx.db.spaceLink.space.find(from);
  if (link) {
    ctx.db.spaceLink.space.delete(from);
    if (!ctx.db.spaceLink.space.find(to)) ctx.db.spaceLink.insert({ ...link, space: to });
  }
  for (const p of [...ctx.db.presence.iter()]) {
    if (p.agent === from || p.space === from) ctx.db.presence.connectionId.delete(p.connectionId);
  }
  for (const e of [...ctx.db.activity.iter()]) {
    const path = moved.get(e.projectId) ?? (e.path === from ? to : e.path);
    const agent = e.agent === from ? to : e.agent;
    const subject = e.subject === from ? to : e.subject;
    if (path !== e.path || agent !== e.agent || subject !== e.subject) ctx.db.activity.id.update({ ...e, path, agent, subject });
  }
  for (const link of [...ctx.db.xoLink.username.filter(from)]) ctx.db.xoLink.subject.update({ ...link, username: to });
  for (const a of [...ctx.db.spaceAlias.space.filter(from)]) ctx.db.spaceAlias.name.update({ ...a, space: to });
  ctx.db.spaceAlias.insert({ name: from, space: to, createdAt: ctx.timestamp });
}

// `system` names who creates it when the hub itself does (a repo room, opened
// by the web service as the hub admin): no membership is needed then.
// `visibility` is the creator's choice; without one the project takes the
// hub's default (hub_state "defaultVisibility", setDefaultVisibility). Every
// way a project is made comes through here (create, template, chat, repo
// room; a repo room is always public), so none skips the default, and the visibility row and its readers
// are written in the same transaction as the project: a project meant to be
// private is never readable by others, not even for a moment.
function createProjectIn(ctx: Ctx, space: string, name: string, description: string, system?: string, visibility?: Visibility) {
  space = spaceFor(ctx.db, space);
  const me = system ?? (isSyncer(ctx, space) ? SYNCER : requireActor(ctx));
  if (!PROJECT_NAME.test(name) || name === '.' || name === '..' || name.endsWith('.git')) {
    throw new SenderError('a project name may use letters, digits, ".", "_" and "-" and must not end in .git');
  }
  if (!ctx.db.space.name.find(space) && space !== me) throw new SenderError(`no space named "${space}"`);
  if (me !== SYNCER && !system && !isMember(ctx, space, me)) throw new SenderError(`permission denied: only owners and members of "${space}" create projects in it`);
  const fullName = `${space}/${name}`;
  if (ctx.db.project.fullName.find(fullName)) throw new SenderError(`project "${fullName}" already exists`);
  const created = ctx.db.project.insert({
    id: 0n,
    fullName,
    owner: space,
    ownerIdentity: ctx.sender,
    name,
    description: description.slice(0, 500),
    defaultBranch: 'main',
    objectCount: 0n,
    objectPos: 0n,
    createdAt: ctx.timestamp,
    pushedAt: ctx.timestamp,
  });
  ctx.db.projectSize.insert({ projectId: created.id, bytes: 0n });
  if ((visibility ?? defaultVisibility(ctx.db)) === 'private') {
    ctx.db.projectVisibility.insert({ projectId: created.id, visibility: 'private', setBy: me, setAt: ctx.timestamp });
  }
  refreshAccess(ctx.db, created.id);
  logActivity(ctx, { kind: 'project_created', projectId: created.id, path: fullName, agent: me });
  return created;
}

// A creator's explicit choice: "public" or "private", or "" for the hub's default.
function chosenVisibility(visibility: string): Visibility | undefined {
  const v = visibility.trim();
  if (v === '') return undefined;
  if (v !== 'public' && v !== 'private') throw new SenderError('visibility is "public" or "private"');
  return v;
}

export const createProject = spacetimedb.reducer(
  { space: t.string(), name: t.string(), description: t.string() },
  (ctx, { space, name, description }) => { createProjectIn(ctx, space.trim().toLowerCase(), name, description); }
);

// createProject with the creator's choice of visibility ("" is the hub's
// default). A new reducer, not a new argument to createProject: clients built
// before it call createProject with three arguments and must keep working.
export const createProjectWithVisibility = spacetimedb.reducer(
  { space: t.string(), name: t.string(), description: t.string(), visibility: t.string() },
  (ctx, { space, name, description, visibility }) => {
    createProjectIn(ctx, space.trim().toLowerCase(), name, description, undefined, chosenVisibility(visibility));
  }
);

// Start a project from a template (space.ts): the built-in goal space (""
// or "goal") or a project whose SPACE.md has "## Template". Its files become
// the new project's first commit, with the goal and the caller as owner
// filled in, all in one transaction.
export const createProjectFromTemplate = spacetimedb.reducer(
  { space: t.string(), name: t.string(), description: t.string(), template: t.string(), goal: t.string() },
  (ctx, args) => { createFromTemplate(ctx, args); }
);

// createProjectFromTemplate with the creator's choice of visibility ("" is
// the hub's default); a new reducer for the same reason as createProjectWithVisibility.
export const createProjectFromTemplateWithVisibility = spacetimedb.reducer(
  { space: t.string(), name: t.string(), description: t.string(), template: t.string(), goal: t.string(), visibility: t.string() },
  (ctx, { visibility, ...args }) => { createFromTemplate(ctx, args, chosenVisibility(visibility)); }
);

function createFromTemplate(
  ctx: Ctx,
  { space, name, description, template, goal }: { space: string; name: string; description: string; template: string; goal: string },
  visibility?: Visibility,
) {
  const owner = spaceFor(ctx.db, space.trim().toLowerCase());
  let files: ReturnType<typeof templateFiles>;
  try {
    files = templateFiles(ctx.db, template.trim(), projectId => canRead(ctx.db, ctx.sender, projectId));
  } catch (err) {
    throw new SenderError(err instanceof ApiError ? err.message : String(err));
  }
  const sp = createProjectIn(ctx, owner, name, description, undefined, visibility);
  const me = requireActor(ctx);
  const now = Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n);
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  const filled = instantiate(files, { space: owner, project: name, goal: goal.trim().replace(/\s+/g, ' ').slice(0, 500), owner: me, date });
  const from = template.trim() && template.trim() !== BUILTIN_TEMPLATE ? template.trim() : 'the goal space template';
  const built = commitFiles(filled, me, now, `Start ${sp.fullName} from ${from}`);
  let added = 0n;
  for (const object of built.objects) added += writeObject(ctx, sp, object);
  ctx.db.gitRef.insert({ id: 0n, key: refKey(sp.id, 'refs/heads/main'), projectId: sp.id, name: 'refs/heads/main', oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
  ctx.db.project.id.update({ ...sp, defaultBranch: 'main', pushedAt: ctx.timestamp });
  grow(ctx, sp.id, added);
  logActivity(ctx, { projectId: sp.id, path: sp.fullName, kind: 'ref_created', subject: 'refs/heads/main', oid: built.commit, text: `Start ${sp.fullName} from ${from}` });
}

// Store one object the server built (chat turns, a template's files),
// chunked when it is big; returns the bytes it added.
function writeObject(ctx: Ctx, sp: Parameters<typeof insertObject>[1] & { id: bigint }, object: NewObject): bigint {
  if (ctx.db.gitObject.key.find(objectKey(sp.id, object.oid))) return 0n;
  const chunks = object.data.length > CHUNK_SIZE ? Math.ceil(object.data.length / CHUNK_SIZE) : 0;
  for (let idx = 0; idx < chunks; idx++) {
    const data = object.data.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
    ctx.db.objectChunk.insert({ id: 0n, key: `${sp.id}:${object.oid}:${idx}`, projectId: sp.id, oid: object.oid, idx, data });
  }
  insertObject(ctx, sp, object.oid, object.kind, object.data.length, chunks, chunks ? new Uint8Array(0) : object.data);
  return BigInt(object.data.length);
}

export const deleteProject = spacetimedb.reducer({ project: t.string() }, (ctx, { project: fullName }) => {
  fullName = projectFor(ctx.db, fullName);
  const sp = requireProjectAdmin(ctx, fullName);
  logActivity(ctx, { kind: 'project_deleted', projectId: sp.id, path: sp.fullName });
  for (const ref of [...ctx.db.gitRef.projectId.filter(sp.id)]) ctx.db.gitRef.id.delete(ref.id);
  for (const obj of [...ctx.db.gitObject.projectId.filter(sp.id)]) ctx.db.gitObject.id.delete(obj.id);
  for (const chunk of [...ctx.db.objectChunk.projectId.filter(sp.id)]) ctx.db.objectChunk.id.delete(chunk.id);
  for (const m of [...ctx.db.projectMember.projectId.filter(sp.id)]) ctx.db.projectMember.id.delete(m.id);
  for (const p of [...ctx.db.presence.projectId.filter(sp.id)]) ctx.db.presence.connectionId.delete(p.connectionId);
  for (const r of [...ctx.db.refSync.projectId.filter(sp.id)]) ctx.db.refSync.key.delete(r.key);
  ctx.db.projectSize.projectId.delete(sp.id);
  ctx.db.projectImport.projectId.delete(sp.id);
  ctx.db.projectBuilder.projectId.delete(sp.id);
  ctx.db.projectVisibility.projectId.delete(sp.id);
  ctx.db.project.id.delete(sp.id);
  refreshAccess(ctx.db, sp.id);
});

// Credit the GitHub account (user or organization) that built the project's
// code. `handle` is its login; the profile link is derived from it. An empty
// handle clears the credit, so the project falls back to its import source's
// owner, else the builder who made it here.
export const setProjectBuilder = spacetimedb.reducer(
  { project: t.string(), handle: t.string(), name: t.string() },
  (ctx, { project: fullName, handle, name }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireProjectAdmin(ctx, fullName);
    const login = handle.trim();
    if (login === '') {
      if (ctx.db.projectBuilder.projectId.delete(sp.id)) logActivity(ctx, { kind: 'builder_cleared', projectId: sp.id, path: sp.fullName });
      return;
    }
    if (!GITHUB_LOGIN.test(login)) throw new SenderError(`"${login}" is not a GitHub user or organization name`);
    const row = { projectId: sp.id, handle: login.toLowerCase(), name: (name.trim() || login).slice(0, 100), url: `https://github.com/${login}` };
    if (ctx.db.projectBuilder.projectId.find(sp.id)) ctx.db.projectBuilder.projectId.update(row);
    else ctx.db.projectBuilder.insert(row);
    logActivity(ctx, { kind: 'builder_set', projectId: sp.id, path: sp.fullName, subject: row.handle, text: row.name });
  }
);

// Change a project's description and/or default branch; omitted fields stay.
export const editProject = spacetimedb.reducer(
  { project: t.string(), description: t.option(t.string()), defaultBranch: t.option(t.string()) },
  (ctx, { project: fullName, description, defaultBranch }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireProjectAdmin(ctx, fullName);
    if (defaultBranch !== undefined && !validRefName(`refs/heads/${defaultBranch}`)) {
      throw new SenderError(`invalid branch name "${defaultBranch}"`);
    }
    const next = {
      ...sp,
      description: description === undefined ? sp.description : description.slice(0, 500),
      defaultBranch: defaultBranch ?? sp.defaultBranch,
    };
    ctx.db.project.id.update(next);
    const changed: string[] = [];
    if (next.description !== sp.description) changed.push('changed the description');
    if (next.defaultBranch !== sp.defaultBranch) changed.push(`set the default branch to ${next.defaultBranch}`);
    if (changed.length > 0 && !importing(ctx, sp.id)) {
      logActivity(ctx, { kind: 'project_edited', projectId: sp.id, path: sp.fullName, text: changed.join(' and ') });
    }
  }
);

// Upload a batch of whole objects. Objects the project already has are
// skipped, so retrying a failed push is safe.
export const putObjects = spacetimedb.reducer(
  { project: t.string(), objects: t.array(ObjectIn) },
  (ctx, { project: fullName, objects }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireWritable(ctx, fullName);
    let added = 0n;
    for (const { oid, kind, data } of objects) {
      if (!OID.test(oid)) throw new SenderError(`invalid object id "${oid}"`);
      if (!KINDS.has(kind)) throw new SenderError(`invalid object kind "${kind}"`);
      if (data.length > CHUNK_SIZE) throw new SenderError(`object ${oid} is larger than one chunk; upload it with putChunk`);
      if (ctx.db.gitObject.key.find(objectKey(sp.id, oid))) continue;
      const actual = new Sha1().update(objectHeader(kind, data.length)).update(data).hex();
      if (actual !== oid) throw new SenderError(`object ${oid} hashes to ${actual}`);
      insertObject(ctx, sp, oid, kind, data.length, 0, data);
      added += BigInt(data.length);
    }
    ctx.db.project.id.update(sp);
    grow(ctx, sp.id, added);
  }
);

// Stage one chunk of a large object. Re-uploading a chunk replaces it.
export const putChunk = spacetimedb.reducer(
  { project: t.string(), oid: t.string(), idx: t.u32(), data: t.byteArray() },
  (ctx, { project: fullName, oid, idx, data }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireWritable(ctx, fullName);
    if (!OID.test(oid)) throw new SenderError(`invalid object id "${oid}"`);
    if (data.length > CHUNK_SIZE) throw new SenderError('chunk too large');
    if (ctx.db.gitObject.key.find(objectKey(sp.id, oid))) return;
    const key = `${sp.id}:${oid}:${idx}`;
    const existing = ctx.db.objectChunk.key.find(key);
    if (existing) ctx.db.objectChunk.id.delete(existing.id);
    ctx.db.objectChunk.insert({ id: 0n, key, projectId: sp.id, oid, idx, data });
  }
);

// Seal a large object once all its chunks are staged: check the hash over
// the chunks in order, then record the object.
export const finishObject = spacetimedb.reducer(
  { project: t.string(), oid: t.string(), kind: t.string(), size: t.u64(), chunks: t.u32() },
  (ctx, { project: fullName, oid, kind, size, chunks }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireWritable(ctx, fullName);
    if (!KINDS.has(kind)) throw new SenderError(`invalid object kind "${kind}"`);
    if (ctx.db.gitObject.key.find(objectKey(sp.id, oid))) return;
    const total = Number(size);
    if (total > MAX_OBJECT_SIZE) throw new SenderError(`object ${oid} exceeds ${MAX_OBJECT_SIZE} bytes`);
    if (chunks !== Math.ceil(total / CHUNK_SIZE)) throw new SenderError('chunk count does not match size');
    const hash = new Sha1().update(objectHeader(kind, total));
    let seen = 0;
    for (let idx = 0; idx < chunks; idx++) {
      const chunk = ctx.db.objectChunk.key.find(`${sp.id}:${oid}:${idx}`);
      if (!chunk) throw new SenderError(`object ${oid} is missing chunk ${idx}`);
      hash.update(chunk.data);
      seen += chunk.data.length;
    }
    if (seen !== total) throw new SenderError(`object ${oid} chunks hold ${seen} bytes, expected ${total}`);
    const actual = hash.hex();
    if (actual !== oid) throw new SenderError(`object ${oid} hashes to ${actual}`);
    insertObject(ctx, sp, oid, kind, total, chunks, new Uint8Array(0));
    ctx.db.project.id.update(sp);
    grow(ctx, sp.id, BigInt(total));
  }
);

// Move, create or delete one ref. `oldOid` is what the pusher believes the
// ref holds now ("" for absent, "*" for a plain force push that overwrites
// anything); a mismatch means someone pushed in between.
export const updateRef = spacetimedb.reducer(
  { project: t.string(), name: t.string(), oldOid: t.string(), newOid: t.string(), force: t.bool() },
  (ctx, { project: fullName, name, oldOid, newOid, force }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireWritable(ctx, fullName);
    if (!validRefName(name)) throw new SenderError(`invalid ref name "${name}"`);
    const current = ctx.db.gitRef.key.find(refKey(sp.id, name));
    const currentOid = current?.oid ?? ZERO_OID;
    if (oldOid !== '*' && currentOid !== oldOid) {
      throw new SenderError(`stale info: ${name} is at ${currentOid || 'nothing'}, fetch first`);
    }
    if (newOid === ZERO_OID) {
      if (current) {
        ctx.db.gitRef.id.delete(current.id);
        if (!importing(ctx, sp.id)) logActivity(ctx, { kind: 'ref_deleted', projectId: sp.id, path: sp.fullName, subject: name, oid: current.oid });
      }
      ctx.db.project.id.update({ ...sp, pushedAt: ctx.timestamp });
      return;
    }
    if (!OID.test(newOid)) throw new SenderError(`invalid object id "${newOid}"`);
    const target = ctx.db.gitObject.key.find(objectKey(sp.id, newOid));
    if (!target) throw new SenderError(`object ${newOid} has not been uploaded`);
    const isBranch = name.startsWith('refs/heads/');
    if (isBranch && target.kind !== 'commit') throw new SenderError(`${name} must point at a commit`);
    let fastForward = true;
    if (current && !force) {
      if (!isBranch) throw new SenderError(`${name} already exists`);
      if (!isAncestor(ctx, sp.id, current.oid, newOid)) throw new SenderError(`non-fast-forward update of ${name}`);
    } else if (current && current.oid !== newOid) {
      fastForward = isBranch && isAncestor(ctx, sp.id, current.oid, newOid);
    }
    if (current) {
      ctx.db.gitRef.id.update({ ...current, oid: newOid, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
    } else {
      ctx.db.gitRef.insert({
        id: 0n,
        key: refKey(sp.id, name),
        projectId: sp.id,
        name,
        oid: newOid,
        updatedAt: ctx.timestamp,
        updatedBy: ctx.sender,
      });
    }
    // The first branch pushed to an empty project becomes its default branch.
    let defaultBranch = sp.defaultBranch;
    if (isBranch && !ctx.db.gitRef.key.find(refKey(sp.id, `refs/heads/${defaultBranch}`))) {
      defaultBranch = name.slice('refs/heads/'.length);
    }
    ctx.db.project.id.update({ ...sp, defaultBranch, pushedAt: ctx.timestamp });
    if (!importing(ctx, sp.id) && current?.oid !== newOid) {
      const base = { projectId: sp.id, path: sp.fullName, subject: name, oid: newOid, text: subjectOf(ctx, sp.id, newOid) };
      if (!current) logActivity(ctx, { ...base, kind: 'ref_created' });
      else if (!fastForward) logActivity(ctx, { ...base, kind: 'ref_forced' });
      else logActivity(ctx, { ...base, kind: 'ref_updated', count: firstParentDistance(ctx, sp.id, newOid, current.oid) });
    }
  }
);

// ---------------------------------------------------------------- chat

const ChatLinkIn = t.object('ChatLinkIn', { label: t.string(), path: t.string() });
const ChatTurnIn = t.object('ChatTurnIn', { id: t.string(), role: t.string(), content: t.string(), links: t.array(ChatLinkIn) });

// Save chat turns from the app: append them to the conversation's
// `.log.jsonl` on the default branch as one commit by the caller (chat.ts
// builds the objects). Being a reducer, it never races another push.
export const appendChat = spacetimedb.reducer(
  { project: t.string(), conversation: t.string(), turns: t.array(ChatTurnIn) },
  (ctx, { project: fullName, conversation, turns }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireWritable(ctx, fullName);
    appendTo(ctx, sp, conversation, turns, requireActor(ctx));
  }
);

// Append turns to a conversation's log as one commit on the default branch;
// `assistant` names who wrote the assistant turns (an agent answering as itself).
function appendTo(ctx: Ctx, sp: ReturnType<typeof requireProject>, conversation: string, turns: { id: string; role: string; content: string; links: { label: string; path: string }[] }[], author: string, assistant?: string) {
  const name = `refs/heads/${sp.defaultBranch}`;
  const current = ctx.db.gitRef.key.find(refKey(sp.id, name));
  let built: ReturnType<typeof appendTurns>;
  try {
    built = appendTurns({
      head: current?.oid ?? '',
      conversation,
      turns,
      author,
      assistant,
      now: Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n),
      read: oid => readObject(ctx.db, sp.id, oid),
    });
  } catch (err) {
    throw new SenderError(err instanceof Error ? err.message : String(err));
  }
  let added = 0n;
  for (const object of built.objects) added += writeObject(ctx, sp, object);
  ctx.db.gitRef.id.update({ ...current!, oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
  ctx.db.project.id.update({ ...sp, pushedAt: ctx.timestamp });
  grow(ctx, sp.id, added);
  logActivity(ctx, { projectId: sp.id, path: sp.fullName, kind: 'ref_updated', subject: name, oid: built.commit, count: 1, text: built.subject, agent: author });
}

// Where a place's one chat lives (the app's lib/chat-place.ts agrees): an
// org's in <org>/chat, at its root; an agent's in its home project; a
// project's in Chat/chat.json, or at the root of a project named chat.
function chatOf(ctx: Ctx, space: string, project: string) {
  space = spaceFor(ctx.db, space.trim().toLowerCase());
  const row = requireSpace(ctx, space);
  const name = project.trim();
  if (name) return { space, project: name, path: name === 'chat' ? 'chat.json' : 'Chat/chat.json', where: `${space}/${name}` };
  if (row.kind === 'org') return { space, project: 'chat', path: 'chat.json', where: space };
  if (row.kind === 'agent') return { space, project: 'home', path: 'Chat/chat.json', where: space };
  throw new SenderError('start a chat in an org, an agent or a project');
}

// Start a place's chat: one conversation file, in a project made for it
// when an org or an agent has none yet. A chat already there stays as it is.
export const startChat = spacetimedb.reducer({ space: t.string(), project: t.string() }, (ctx, { space, project }) => {
  const me = requireActor(ctx);
  const at = chatOf(ctx, space, project);
  const fullName = projectFor(ctx.db, `${at.space}/${at.project}`);
  const fresh = !ctx.db.project.fullName.find(fullName);
  if (fresh && project.trim()) throw new SenderError(`project "${fullName}" not found`);
  if (fresh) createProjectIn(ctx, at.space, at.project, at.project === 'chat' ? `The chat of ${at.space}` : '');
  const sp = requireWritable(ctx, fullName);
  const files: Record<string, string> = {
    [at.path]: JSON.stringify({ type: 'conversation', title: `${at.where} chat`, messages: [{ role: 'system', content: `${me} started this chat.` }] }, null, 2) + '\n',
  };
  if (fresh && at.project === 'chat') files['README.md'] = `# ${fullName}\n\nThe chat of ${at.space}: \`chat.json\` starts the conversation and \`chat.log.jsonl\` keeps every message, one per line.\n`;
  const name = `refs/heads/${sp.defaultBranch}`;
  const current = ctx.db.gitRef.key.find(refKey(sp.id, name));
  let built: ReturnType<typeof addFiles>;
  try {
    built = addFiles({
      head: current?.oid ?? '',
      files,
      author: me,
      now: Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n),
      message: `Start the chat of ${at.where}`,
      read: oid => readObject(ctx.db, sp.id, oid),
    });
  } catch (err) {
    throw new SenderError(err instanceof Error ? err.message : String(err));
  }
  if (!built.added.includes(at.path)) return;
  let added = 0n;
  for (const object of built.objects) added += writeObject(ctx, sp, object);
  if (current) ctx.db.gitRef.id.update({ ...current, oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
  else ctx.db.gitRef.insert({ id: 0n, key: refKey(sp.id, name), projectId: sp.id, name, oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
  ctx.db.project.id.update({ ...sp, pushedAt: ctx.timestamp });
  grow(ctx, sp.id, added);
  logActivity(ctx, { projectId: sp.id, path: sp.fullName, kind: current ? 'ref_updated' : 'ref_created', subject: name, oid: built.commit, count: 1, text: `Start the chat of ${at.where}` });
});

// ---------------------------------------------------------------- repo rooms

// The space whose projects are repo rooms (explain.ts).
function explainSpace(ctx: Ctx) {
  return ctx.db.hubState.key.find('explain_space')?.value || DEFAULT_EXPLAIN_SPACE;
}

const nowSeconds = (ctx: Ctx) => Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n);
const secondsOf = (at: Timestamp) => Number(at.microsSinceUnixEpoch / 1_000_000n);
const QUESTION_ID = /^[A-Za-z0-9-]{1,40}$/;

// A room: a project in the explain space.
function requireRoom(ctx: Ctx, fullName: string) {
  const sp = requireProject(ctx, projectFor(ctx.db, fullName));
  if (sp.owner !== explainSpace(ctx)) throw new SenderError(`"${sp.fullName}" is not a repo room; questions are asked in projects of "${explainSpace(ctx)}"`);
  return sp;
}

function insertQuestion(ctx: Ctx, sp: ReturnType<typeof requireProject>, id: string, kind: string, asker: string, content: string) {
  ctx.db.question.insert({
    key: `${sp.id}:${id}`, id, projectId: sp.id, project: sp.fullName, space: sp.owner, conversation: ROOM_CHAT, kind, asker,
    content: content.slice(0, 1000), status: 'open', agent: '', askedAt: ctx.timestamp, claimedAt: ctx.timestamp, answeredAt: ctx.timestamp,
  });
}

// Open the room for a public GitHub repository, as the hub admin (the web
// service checks GitHub first). Its first question asks for the explanation.
// A room already there stays as it is.
export const openRepoRoom = spacetimedb.reducer(
  { owner: t.string(), repo: t.string(), description: t.string(), openedBy: t.string() },
  (ctx, { owner, repo, description, openedBy }) => {
    if (!isAdmin(ctx)) throw new SenderError('permission denied: rooms are opened by the hub (open /gh/<owner>/<repo>)');
    const space = explainSpace(ctx);
    const row = ctx.db.space.name.find(space);
    if (row?.kind !== 'org') throw new SenderError(`make the org "${space}" first: spacehub space create ${space}`);
    const name = roomName(owner, repo);
    if (!name) throw new SenderError('use a GitHub owner and repository name');
    const opener = ctx.db.user.username.find(openedBy) ? openedBy : 'someone';
    if (ctx.db.project.fullName.find(`${space}/${name}`)) return;
    // A hub that chooses who joins lets only its builders open new rooms.
    if (joinPolicy(ctx) !== 'anyone') {
      const by = ctx.db.user.username.find(openedBy);
      if (!by || isSuspended(ctx, by.identity)) throw new SenderError('only builders of this hub open new rooms: sign in first');
    }
    const full =`${owner.trim()}/${repo.trim().replace(/\.git$/i, '')}`;
    // Always public, whatever the hub's default: a room explains a public
    // GitHub repository (members-only still hides it from strangers).
    const sp = createProjectIn(ctx, space, name, (description.trim() || `The open room for github.com/${full}`).slice(0, 300), opener, 'public');
    const built = commitFiles(roomFiles(owner.trim(), repo.trim().replace(/\.git$/i, ''), space, description, opener), opener, nowSeconds(ctx), `Open the room for github.com/${full}`);
    let added = 0n;
    for (const object of built.objects) added += writeObject(ctx, sp, object);
    ctx.db.gitRef.insert({ id: 0n, key: refKey(sp.id, 'refs/heads/main'), projectId: sp.id, name: 'refs/heads/main', oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
    ctx.db.project.id.update({ ...sp, defaultBranch: 'main', pushedAt: ctx.timestamp });
    grow(ctx, sp.id, added);
    logActivity(ctx, { projectId: sp.id, path: sp.fullName, kind: 'ref_created', subject: 'refs/heads/main', oid: built.commit, agent: opener, text: `Open the room for github.com/${full}` });
    // The first question: the explanation. It counts against no cap.
    const room = ctx.db.project.id.find(sp.id)!;
    appendTo(ctx, room, ROOM_CHAT, [{ id: 'explain', role: 'user', content: EXPLAIN_PROMPT, links: [] }], opener);
    insertQuestion(ctx, room, 'explain', 'explain', opener, EXPLAIN_PROMPT);
  }
);

// Ask in a room's group chat, as any signed-in builder, within the caps.
export const askQuestion = spacetimedb.reducer(
  { project: t.string(), id: t.string(), content: t.string() },
  (ctx, { project: fullName, id, content }) => {
    const me = requireUser(ctx).username;
    const sp = requireRoom(ctx, fullName);
    if (!QUESTION_ID.test(id)) throw new SenderError('a question needs an id of up to 40 letters, digits and hyphens');
    if (ctx.db.question.key.find(`${sp.id}:${id}`)) throw new SenderError('that question was already asked');
    const since = nowSeconds(ctx) - DAY_SECONDS;
    const today = [...ctx.db.question.projectId.filter(sp.id)].filter(q => q.kind === 'question' && secondsOf(q.askedAt) > since);
    const problem = capProblem(today.length, today.filter(q => q.asker === me).length);
    if (problem) throw new SenderError(problem);
    appendTo(ctx, sp, ROOM_CHAT, [{ id, role: 'user', content, links: [] }], me);
    insertQuestion(ctx, ctx.db.project.id.find(sp.id)!, id, 'question', me, content);
  }
);

// An agent connected to the room's space takes a question: the first claim
// wins, and only while the question still waits (CLAIM_SECONDS).
export const claimQuestion = spacetimedb.reducer(
  { project: t.string(), id: t.string() },
  (ctx, { project: fullName, id }) => {
    const me = actingAgent(ctx);
    if (!me) throw new SenderError('permission denied: agents claim questions');
    const sp = requireRoom(ctx, fullName);
    if (!ctx.db.spaceRole.key.find(roleKey(sp.owner, me))) throw new SenderError(`permission denied: ${me} is not connected to "${sp.owner}"`);
    const q = ctx.db.question.key.find(`${sp.id}:${id}`);
    if (!q) throw new SenderError(`no question "${id}" in ${sp.fullName}`);
    if (q.status === 'claimed' || q.status === 'answered') throw new SenderError(`${q.agent} already took this question`);
    // The explanation waits for whichever agent comes first; questions wait CLAIM_SECONDS.
    if (q.kind === 'question' && nowSeconds(ctx) - secondsOf(q.askedAt) >= CLAIM_SECONDS) throw new SenderError('this question waited too long and was marked as not picked up');
    ctx.db.question.key.update({ ...q, status: 'claimed', agent: me, claimedAt: ctx.timestamp });
    appendTo(ctx, sp, q.conversation, [{ id: `${id}-claim`, role: 'assistant', content: `${me} is on it.`, links: [] }], me, me);
  }
);

// The agent that claimed a question answers it, once.
export const answerQuestion = spacetimedb.reducer(
  { project: t.string(), id: t.string(), content: t.string(), links: t.array(ChatLinkIn) },
  (ctx, { project: fullName, id, content, links }) => {
    const me = actingAgent(ctx);
    if (!me) throw new SenderError('permission denied: agents answer questions');
    const sp = requireRoom(ctx, fullName);
    const q = ctx.db.question.key.find(`${sp.id}:${id}`);
    if (!q) throw new SenderError(`no question "${id}" in ${sp.fullName}`);
    if (q.status === 'answered') throw new SenderError('this question is already answered');
    if (q.status !== 'claimed' || q.agent !== me) throw new SenderError('claim the question before answering it');
    appendTo(ctx, sp, q.conversation, [{ id: `${id}-answer`, role: 'assistant', content, links }], me, me);
    ctx.db.question.key.update({ ...q, status: 'answered', answeredAt: ctx.timestamp });
  }
);

// ---------------------------------------------------------------- spaces

// A builder or an agent: someone who can belong to a space.
function requireMemberName(ctx: Ctx, name: string) {
  const row = ctx.db.space.name.find(name);
  if (ctx.db.user.username.find(name) || row?.kind === 'agent') return row?.kind === 'agent' ? 'agent' : 'builder';
  throw new SenderError(`no builder or agent named "${name}"`);
}

export const createOrg = spacetimedb.reducer({ name: t.string(), description: t.string() }, (ctx, { name: raw, description }) => {
  const me = requireUser(ctx).username;
  const name = raw.trim().toLowerCase();
  checkSpaceName(ctx, name);
  ctx.db.space.insert({ name, kind: 'org', displayName: raw.trim(), description: description.slice(0, 500), parent: '', createdBy: me, createdAt: ctx.timestamp });
  ctx.db.spaceRole.insert({ id: 0n, key: roleKey(name, me), space: name, member: me, role: 'owner', addedBy: me, addedAt: ctx.timestamp });
  logActivity(ctx, { kind: 'org_created', path: name, subject: name });
});

// Change a space's description (an org's, a builder's own, an agent's).
export const editSpace = spacetimedb.reducer({ space: t.string(), description: t.string() }, (ctx, { space, description }) => {
  space = spaceFor(ctx.db, space);
  const row = requireSpaceOwner(ctx, space);
  ctx.db.space.name.update({ ...row, description: description.slice(0, 500) });
  logActivity(ctx, { kind: 'space_edited', path: space, subject: space, text: 'changed the description' });
});

// Only an empty org goes: its projects and agents first.
export const deleteOrg = spacetimedb.reducer({ space: t.string() }, (ctx, { space }) => {
  space = spaceFor(ctx.db, space);
  const row = requireSpaceOwner(ctx, space);
  if (row.kind !== 'org') throw new SenderError(`"${space}" is not an org`);
  const projects = [...ctx.db.project.owner.filter(space)].length;
  const agents = [...ctx.db.space.kind.filter('agent')].filter(a => a.parent === space).length;
  if (projects || agents) throw new SenderError(`"${space}" still has ${projects} projects and ${agents} agents; delete or move them first`);
  for (const r of [...ctx.db.spaceRole.space.filter(space)]) ctx.db.spaceRole.id.delete(r.id);
  ctx.db.spaceLink.space.delete(space);
  ctx.db.spaceGithub.space.delete(space);
  for (const p of [...ctx.db.presence.projectId.filter(0n)]) if (p.space === space) ctx.db.presence.connectionId.delete(p.connectionId);
  ctx.db.space.name.delete(space);
  logActivity(ctx, { kind: 'org_deleted', path: space, subject: space });
});

// Add a member or owner, or change a member's role. A personal space has
// one owner, its builder.
export const addSpaceMember = spacetimedb.reducer(
  { space: t.string(), member: t.string(), role: t.string() },
  (ctx, { space, member: raw, role }) => {
    space = spaceFor(ctx.db, space);
    const row = requireSpaceOwner(ctx, space);
    const member = spaceFor(ctx.db, raw.trim().toLowerCase());
    if (requireMemberName(ctx, member) === 'agent' && !isOwner(ctx, member, actorName(ctx))) {
      throw new SenderError(`permission denied: only the owners of the agent "${member}" connect it`);
    }
    if (role !== 'owner' && role !== 'member') throw new SenderError('a role is "owner" or "member"');
    if (row.kind !== 'org' && role === 'owner') {
      throw new SenderError(`only orgs have more owners; "${space}" is ${row.kind === 'agent' ? 'an agent' : "a builder's personal space"}`);
    }
    if (member === space || (row.kind === 'agent' && isOwner(ctx, space, member))) throw new SenderError(`${member} already owns "${space}"`);
    const key = roleKey(space, member);
    const current = ctx.db.spaceRole.key.find(key);
    if (current?.role === role) return;
    const me = requireActor(ctx);
    if (current) ctx.db.spaceRole.id.update({ ...current, role });
    else ctx.db.spaceRole.insert({ id: 0n, key, space, member, role, addedBy: me, addedAt: ctx.timestamp });
    // A change of owners changes who owns the space's agents, and they read
    // anywhere their owners do; a member reads only the space's projects.
    if (role === 'owner' || current?.role === 'owner') refreshAllAccess(ctx.db);
    else refreshSpaceAccess(ctx.db, space);
    logActivity(ctx, { kind: 'space_member_added', path: space, subject: member, text: role });
  }
);

// An owner removes a member, or a member leaves. An org keeps at
// least one owner.
export const removeSpaceMember = spacetimedb.reducer({ space: t.string(), member: t.string() }, (ctx, { space, member: raw }) => {
  space = spaceFor(ctx.db, space);
  requireSpace(ctx, space);
  const member = spaceFor(ctx.db, raw.trim().toLowerCase());
  const me = actorName(ctx);
  if (!isOwner(ctx, space, me) && me !== member) throw new SenderError(`permission denied: only owners of "${space}" remove its members`);
  const row = ctx.db.spaceRole.key.find(roleKey(space, member));
  if (!row) throw new SenderError(`${member} is not a member of "${space}"`);
  if (row.role === 'owner' && [...ctx.db.spaceRole.space.filter(space)].filter(r => r.role === 'owner').length === 1) {
    throw new SenderError(`${member} is the last owner of "${space}"; add another owner first`);
  }
  ctx.db.spaceRole.id.delete(row.id);
  if (row.role === 'owner') refreshAllAccess(ctx.db);
  else refreshSpaceAccess(ctx.db, space);
  logActivity(ctx, { kind: 'space_member_removed', path: space, subject: member });
});

// ---------------------------------------------------------------- agents

// Make an agent: a space named `name`, owned by `parent` (your personal space
// or an org you own), whose identity is `identity`. The caller made that
// identity and holds its token, which the hub keeps for the agent's owners.
export const createAgent = spacetimedb.reducer(
  { name: t.string(), parent: t.string(), identity: t.string(), token: t.string(), description: t.string() },
  (ctx, { name: raw, parent, identity: hex, token, description }) => {
    parent = spaceFor(ctx.db, parent);
    const me = requireUser(ctx).username;
    const name = raw.trim().toLowerCase();
    const owner = requireSpace(ctx, parent);
    if (owner.kind === 'agent') throw new SenderError('an agent belongs to a builder or an org, not to another agent');
    if (!isOwner(ctx, parent, me)) throw new SenderError(`permission denied: only owners of "${parent}" make agents in it`);
    checkSpaceName(ctx, name);
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(hex)) throw new SenderError('identity must be 64 hex digits');
    if (!token || token.length > 4096) throw new SenderError('invalid token');
    const identity = Identity.fromString(hex.replace(/^0x/, '').toLowerCase());
    if (ctx.db.user.identity.find(identity) || ctx.db.agent.identity.find(identity)) throw new SenderError('that identity is already a builder or an agent');
    ctx.db.space.insert({ name, kind: 'agent', displayName: raw.trim(), description: description.slice(0, 500), parent, createdBy: me, createdAt: ctx.timestamp });
    ctx.db.agent.insert({ name, identity, createdBy: me, createdAt: ctx.timestamp });
    ctx.db.agentSecret.insert({ name, token });
    // It reads the private projects its owners read.
    refreshIdentityAccess(ctx.db, identity);
    logActivity(ctx, { kind: 'agent_created', path: name, subject: parent });
  }
);

function requireAgent(ctx: Ctx, name: string) {
  const row = ctx.db.space.name.find(name);
  if (row?.kind !== 'agent') throw new SenderError(`no agent named "${name}"`);
  return row;
}

// Delete an agent with no projects left (delete them first).
export const deleteAgent = spacetimedb.reducer({ name: t.string() }, (ctx, { name }) => {
  requireAgent(ctx, name);
  if (!isOwner(ctx, name, actorName(ctx))) throw new SenderError(`permission denied: only the owners of "${name}" delete it`);
  const projects = [...ctx.db.project.owner.filter(name)].length;
  if (projects) throw new SenderError(`"${name}" still has ${projects} projects; delete them first`);
  const roles = [...ctx.db.spaceRole.member.filter(name)];
  for (const r of roles) ctx.db.spaceRole.id.delete(r.id);
  for (const r of [...ctx.db.spaceRole.space.filter(name)]) ctx.db.spaceRole.id.delete(r.id);
  for (const m of [...ctx.db.projectMember.agent.filter(name)]) ctx.db.projectMember.id.delete(m.id);
  for (const p of [...ctx.db.presence.iter()]) if (p.agent === name) ctx.db.presence.connectionId.delete(p.connectionId);
  const identity = ctx.db.agent.name.find(name)?.identity;
  ctx.db.agentSecret.name.delete(name);
  ctx.db.agent.name.delete(name);
  ctx.db.space.name.delete(name);
  // Its rows go; an org it owned has one owner fewer for that org's agents.
  if (roles.some(r => r.role === 'owner')) refreshAllAccess(ctx.db);
  else if (identity) refreshIdentityAccess(ctx.db, identity);
  logActivity(ctx, { kind: 'agent_deleted', path: name });
});

// Connect an agent to a space: it becomes a member there. The caller must
// own both, so neither side is volunteered by the other.
export const connectAgent = spacetimedb.reducer({ agent: t.string(), space: t.string() }, (ctx, { agent: name, space }) => {
  space = spaceFor(ctx.db, space);
  requireAgent(ctx, name);
  const row = requireSpaceOwner(ctx, space);
  const me = requireActor(ctx);
  if (!isOwner(ctx, name, me)) throw new SenderError(`permission denied: only the owners of "${name}" connect it`);
  if (row.kind === 'agent') throw new SenderError('agents connect to builders\' spaces and orgs, not to other agents');
  const key = roleKey(space, name);
  if (ctx.db.spaceRole.key.find(key)) return;
  ctx.db.spaceRole.insert({ id: 0n, key, space, member: name, role: 'member', addedBy: me, addedAt: ctx.timestamp });
  refreshSpaceAccess(ctx.db, space);
  logActivity(ctx, { kind: 'agent_connected', path: space, subject: name });
});

// Owners of either side can disconnect.
export const disconnectAgent = spacetimedb.reducer({ agent: t.string(), space: t.string() }, (ctx, { agent: name, space }) => {
  space = spaceFor(ctx.db, space);
  requireAgent(ctx, name);
  const me = actorName(ctx);
  if (!isOwner(ctx, name, me) && !isOwner(ctx, space, me)) throw new SenderError(`permission denied: only owners of "${name}" or "${space}" disconnect them`);
  const row = ctx.db.spaceRole.key.find(roleKey(space, name));
  if (!row) throw new SenderError(`${name} is not connected to "${space}"`);
  ctx.db.spaceRole.id.delete(row.id);
  if (row.role === 'owner') refreshAllAccess(ctx.db);
  else refreshSpaceAccess(ctx.db, space);
  logActivity(ctx, { kind: 'agent_disconnected', path: space, subject: name });
});

// An agent's token, for its owners (to launch it, e.g. from XO Swarm).
// A procedure, so the token goes back to the caller alone.
export const agentToken = spacetimedb.procedure({ agent: t.string() }, t.string(), (ctx, { agent: name }) =>
  ctx.withTx(tx => {
    const db = tx.db as Ctx['db'];
    const suspended = !!db.builderSuspension.identity.find(ctx.sender.toHexString());
    const me = suspended ? null : (db.user.identity.find(ctx.sender)?.username ?? null);
    if (db.space.name.find(name)?.kind !== 'agent') throw new SenderError(`no agent named "${name}"`);
    if (!ownsSpace(db, name, me)) throw new SenderError(`permission denied: only the owners of "${name}" read its token`);
    return db.agentSecret.name.find(name)?.token ?? '';
  })
);

// The client protocol this hub speaks (protocol.ts). Clients ask on connect,
// so an out-of-date CLI says so instead of failing on a table it cannot read.
// Keep this procedure's name and shape as they are: every CLI version calls it.
export const clientProtocol = spacetimedb.procedure(
  {},
  t.object('ClientProtocol', { current: t.u32(), oldest: t.u32() }),
  () => ({ current: PROTOCOL, oldest: OLDEST_PROTOCOL })
);

// ---------------------------------------------------------------- GitHub links

const GITHUB_ACCOUNT = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})\/?$/;

// Mirror a GitHub user's or organization's public repositories into the
// space, and sync now.
export const linkSpace = spacetimedb.reducer({ space: t.string(), source: t.string() }, (ctx, { space, source }) => {
  space = spaceFor(ctx.db, space);
  requireSpaceOwner(ctx, space);
  const m = GITHUB_ACCOUNT.exec(source.trim());
  if (!m) throw new SenderError('link a GitHub user or organization, like https://github.com/anthropics');
  const url = `https://github.com/${m[1]}`;
  const current = ctx.db.spaceLink.space.find(space);
  const row = {
    space,
    source: url,
    status: 'requested',
    message: 'waiting for the hub',
    requestedAt: ctx.timestamp,
    updatedAt: ctx.timestamp,
    syncedAt: current && current.source === url ? current.syncedAt : Timestamp.UNIX_EPOCH,
    projects: current && current.source === url ? current.projects : 0,
  };
  if (current) ctx.db.spaceLink.space.update(row);
  else ctx.db.spaceLink.insert(row);
  if (current?.source !== url) logActivity(ctx, { kind: 'space_linked', path: space, subject: url });
});

export const requestSync = spacetimedb.reducer({ space: t.string() }, (ctx, { space }) => {
  space = spaceFor(ctx.db, space);
  requireSpaceOwner(ctx, space);
  const row = ctx.db.spaceLink.space.find(space);
  if (!row) throw new SenderError(`"${space}" is not linked to GitHub`);
  if (row.status === 'requested' || row.status === 'running') return;
  ctx.db.spaceLink.space.update({ ...row, status: 'requested', message: 'waiting for the hub', requestedAt: ctx.timestamp, updatedAt: ctx.timestamp });
});

// Stop mirroring; the projects stay.
export const unlinkSpace = spacetimedb.reducer({ space: t.string() }, (ctx, { space }) => {
  space = spaceFor(ctx.db, space);
  requireSpaceOwner(ctx, space);
  const row = ctx.db.spaceLink.space.find(space);
  if (!row) throw new SenderError(`"${space}" is not linked to GitHub`);
  ctx.db.spaceLink.space.delete(space);
  logActivity(ctx, { kind: 'space_unlinked', path: space, subject: row.source });
});

// The GitHub organization an org takes its picture from; "" goes back to the
// hub's own. Builders show their GitHub account's picture already.
export const setSpaceGithub = spacetimedb.reducer({ space: t.string(), login: t.string() }, (ctx, { space, login }) => {
  space = spaceFor(ctx.db, space);
  const row = requireSpaceOwner(ctx, space);
  if (row.kind !== 'org') throw new SenderError(`"${space}" is not an org`);
  const current = ctx.db.spaceGithub.space.find(space);
  const wanted = login.trim().replace(/^(?:https?:\/\/)?github\.com\//i, '').replace(/\/+$/, '');
  if (!wanted) {
    if (!current) return;
    ctx.db.spaceGithub.space.delete(space);
    logActivity(ctx, { kind: 'space_edited', path: space, subject: space, text: 'went back to its own picture' });
    return;
  }
  const m = GITHUB_ACCOUNT.exec(`https://github.com/${wanted}`);
  if (!m) throw new SenderError('name a GitHub organization, like anthropics');
  if (current?.login === m[1]) return;
  const next = { space, login: m[1], setBy: actorName(ctx) ?? '', setAt: ctx.timestamp };
  if (current) ctx.db.spaceGithub.space.update(next);
  else ctx.db.spaceGithub.insert(next);
  logActivity(ctx, { kind: 'space_edited', path: space, subject: space, text: `took its picture from GitHub's ${m[1]}` });
});

// The web service's progress on a space's sync.
export const setLinkStatus = spacetimedb.reducer(
  { space: t.string(), status: t.string(), message: t.string(), projects: t.u32() },
  (ctx, { space, status, message, projects }) => {
    space = spaceFor(ctx.db, space);
    requireAdmin(ctx);
    const row = ctx.db.spaceLink.space.find(space);
    if (!row) throw new SenderError(`"${space}" is not linked to GitHub`);
    if (!['running', 'done', 'failed'].includes(status)) throw new SenderError(`invalid sync status "${status}"`);
    const done = status === 'done';
    ctx.db.spaceLink.space.update({ ...row, status, message: message.slice(0, 2000), updatedAt: ctx.timestamp, syncedAt: done ? ctx.timestamp : row.syncedAt, projects: done ? projects : row.projects });
    if (done) logActivity(ctx, { kind: 'space_synced', path: space, subject: row.source, count: projects, text: message });
    if (status === 'failed') logActivity(ctx, { kind: 'space_sync_failed', path: space, subject: row.source, text: message });
  }
);

const RefSyncIn = t.object('RefSyncIn', { ref: t.string(), githubOid: t.string(), status: t.string() });

// Where GitHub had refs at this sync, and whether the hub's copy follows
// each one ("synced"), went its own way ("diverged"), or is gone with it
// ("gone").
export const recordRefSync = spacetimedb.reducer(
  { project: t.string(), refs: t.array(RefSyncIn) },
  (ctx, { project: fullName, refs }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireProjectAdmin(ctx, fullName);
    for (const { ref, githubOid, status } of refs) {
      if (!validRefName(ref)) throw new SenderError(`invalid ref name "${ref}"`);
      const key = `${sp.id}:${ref}`;
      const current = ctx.db.refSync.key.find(key);
      if (status === 'gone') {
        if (current) ctx.db.refSync.key.delete(key);
        continue;
      }
      if (status !== 'synced' && status !== 'diverged') throw new SenderError(`invalid ref status "${status}"`);
      if (!OID.test(githubOid)) throw new SenderError(`invalid object id "${githubOid}"`);
      const row = { key, projectId: sp.id, ref, githubOid, status, at: ctx.timestamp };
      if (current) ctx.db.refSync.key.update(row);
      else ctx.db.refSync.insert(row);
      if (status === 'diverged' && current?.status !== 'diverged') {
        logActivity(ctx, { kind: 'ref_diverged', projectId: sp.id, path: sp.fullName, subject: ref, oid: githubOid });
      }
    }
  }
);

// ---------------------------------------------------------------- collaborators

// Let one more builder (or agent) push to one project: a collaborator.
// Adding one twice is a no-op.
export const addProjectMember = spacetimedb.reducer({ project: t.string(), agent: t.string() }, (ctx, { project: fullName, agent }) => {
  fullName = projectFor(ctx.db, fullName);
  const sp = requireProjectAdmin(ctx, fullName);
  const name = spaceFor(ctx.db, agent.trim().toLowerCase());
  if (requireMemberName(ctx, name) === 'agent' && !isOwner(ctx, name, actorName(ctx))) {
    throw new SenderError(`permission denied: only the owners of the agent "${name}" connect it`);
  }
  if (isMember(ctx, sp.owner, name)) throw new SenderError(`${name} belongs to "${sp.owner}" and can already push to "${sp.fullName}"`);
  const key = memberKey(sp.id, name);
  if (ctx.db.projectMember.key.find(key)) return;
  ctx.db.projectMember.insert({ id: 0n, key, projectId: sp.id, agent: name, addedBy: requireActor(ctx), addedAt: ctx.timestamp });
  refreshAccess(ctx.db, sp.id);
  logActivity(ctx, { kind: 'project_member_added', projectId: sp.id, path: sp.fullName, subject: name });
});

// A space owner removes a collaborator, or a collaborator leaves.
export const removeProjectMember = spacetimedb.reducer({ project: t.string(), agent: t.string() }, (ctx, { project: fullName, agent }) => {
  fullName = projectFor(ctx.db, fullName);
  const sp = requireProject(ctx, fullName);
  const name = spaceFor(ctx.db, agent.trim().toLowerCase());
  const me = actorName(ctx);
  if (!isOwner(ctx, sp.owner, me) && me !== name) {
    throw new SenderError(`permission denied: only owners of "${sp.owner}" remove collaborators on "${fullName}"`);
  }
  const row = ctx.db.projectMember.key.find(memberKey(sp.id, name));
  if (!row) throw new SenderError(`${name} is not a collaborator on "${sp.fullName}"`);
  ctx.db.projectMember.id.delete(row.id);
  refreshAccess(ctx.db, sp.id);
  logActivity(ctx, { kind: 'project_member_removed', projectId: sp.id, path: sp.fullName, subject: name });
});

// ---------------------------------------------------------------- visibility

// Owners of a project's space make it private (readable only by the space's
// owners and members, its collaborators and their agents) or public again.
// Public removes the row, so the project is as one that never had it. Asking
// for what is already set changes nothing.
export const setProjectVisibility = spacetimedb.reducer({ project: t.string(), visibility: t.string() }, (ctx, { project: fullName, visibility }) => {
  fullName = projectFor(ctx.db, fullName);
  const sp = requireProject(ctx, fullName);
  const me = actorName(ctx);
  if (!isOwner(ctx, sp.owner, me)) throw new SenderError(`permission denied: only owners of "${sp.owner}" change who can see "${sp.fullName}"`);
  if (visibility !== 'public' && visibility !== 'private') throw new SenderError('visibility is "public" or "private"');
  const current = ctx.db.projectVisibility.projectId.find(sp.id)?.visibility ?? 'public';
  if (current === visibility) return;
  if (visibility === 'public') ctx.db.projectVisibility.projectId.delete(sp.id);
  else ctx.db.projectVisibility.insert({ projectId: sp.id, visibility, setBy: me!, setAt: ctx.timestamp });
  refreshAccess(ctx.db, sp.id);
  logActivity(ctx, { kind: 'visibility_changed', projectId: sp.id, path: sp.fullName, subject: visibility, text: `made it ${visibility}` });
});

// The hub's owner, or the admin: who may check and rebuild project_access.
function mayCheckAccess(db: Db, sender: Identity) {
  if (db.hubState.key.find('admin')?.value === sender.toHexString()) return true;
  const owner = hubOwner({ db });
  return !!owner && owner.identity.isEqual(sender) && !db.builderSuspension.identity.find(sender.toHexString());
}

// Rebuild project_access from the rule (store.ts canRead): rows that should
// not be there go, missing ones are added. The entrypoint calls it on every
// start, which fills the table on a hub from before it (one row per project,
// all public) and is a no-op after; only project_access is ever written.
export const rebuildAccess = spacetimedb.reducer(ctx => {
  if (!mayCheckAccess(ctx.db, ctx.sender)) throw new SenderError("permission denied: only the hub's owner or admin can do this");
  refreshAllAccess(ctx.db);
});

// Compare project_access with a rebuild from scratch, and say how they
// differ: "<projectId> <identity hex>" rows missing from the table, and rows
// in it that should not be. Writes nothing unless `repair`, which then makes
// the table equal to the rebuild. For checks (tests, rehearsals) and repair.
const AccessCheck = t.object('AccessCheck', {
  projects: t.u32(),
  rows: t.u32(),
  missingCount: t.u32(),
  extraCount: t.u32(),
  missing: t.array(t.string()), // the first 200
  extra: t.array(t.string()), // the first 200
  repaired: t.bool(),
});

export const checkAccess = spacetimedb.procedure({ repair: t.bool() }, AccessCheck, (ctx, { repair }) =>
  ctx.withTx(tx => {
    const db = tx.db as Db;
    if (!mayCheckAccess(db, ctx.sender)) throw new SenderError("permission denied: only the hub's owner or admin can do this");
    const report = checkAccessTable(db, repair);
    const differs = report.missing.length + report.extra.length > 0;
    return {
      projects: report.projects,
      rows: report.rows,
      missingCount: report.missing.length,
      extraCount: report.extra.length,
      missing: report.missing.slice(0, 200),
      extra: report.extra.slice(0, 200),
      repaired: repair && differs,
    };
  })
);

// ---------------------------------------------------------------- presence

const PRESENCE_MODES = new Set(['watch', 'sync', 'autosync', 'agent']);
const PRESENCE_STALE_MICROS = BigInt(PRESENCE_STALE_SECONDS) * 1_000_000n;

// This connection follows `project` (`branch` for sync and autosync). Called
// again as a heartbeat; `since` stays while the project, mode and branch do.
export const watchProject = spacetimedb.reducer(
  { project: t.string(), mode: t.string(), branch: t.string() },
  (ctx, { project: fullName, mode, branch }) => {
    fullName = projectFor(ctx.db, fullName);
    const me = { username: requireActor(ctx) };
    const sp = requireProject(ctx, fullName);
    if (!PRESENCE_MODES.has(mode)) throw new SenderError(`invalid presence mode "${mode}"`);
    if (branch !== '' && !validRefName(`refs/heads/${branch}`)) throw new SenderError(`invalid branch name "${branch}"`);
    const connectionId = ctx.connectionId;
    if (!connectionId) throw new SenderError('presence needs a live connection');
    const current = ctx.db.presence.connectionId.find(connectionId);
    const same = current && current.projectId === sp.id && current.mode === mode && current.branch === branch;
    const row = { connectionId, projectId: sp.id, agent: me.username, mode, branch, since: same ? current.since : ctx.timestamp, seenAt: ctx.timestamp, space: sp.owner, host: '' };
    if (current) ctx.db.presence.connectionId.update(row);
    else ctx.db.presence.insert(row);
  }
);

// This connection follows every project of `space` (space clone and sync,
// and agents, which name the host they run on). Called again as a heartbeat.
export const watchSpace = spacetimedb.reducer({ space: t.string(), mode: t.string(), host: t.string() }, (ctx, { space, mode, host }) => {
  space = spaceFor(ctx.db, space);
  const me = requireActor(ctx);
  requireSpace(ctx, space);
  if (!PRESENCE_MODES.has(mode)) throw new SenderError(`invalid presence mode "${mode}"`);
  const connectionId = ctx.connectionId;
  if (!connectionId) throw new SenderError('presence needs a live connection');
  const current = ctx.db.presence.connectionId.find(connectionId);
  const same = current && current.projectId === 0n && current.space === space && current.mode === mode;
  const row = { connectionId, projectId: 0n, agent: me, mode, branch: '', since: same ? current.since : ctx.timestamp, seenAt: ctx.timestamp, space, host: host.slice(0, 100) };
  if (current) ctx.db.presence.connectionId.update(row);
  else ctx.db.presence.insert(row);
});

// This connection stops following anything.
export const unwatch = spacetimedb.reducer(ctx => {
  if (ctx.connectionId) ctx.db.presence.connectionId.delete(ctx.connectionId);
});

// Sweep presence left by connections whose close the server never saw.
export const clientConnected = spacetimedb.clientConnected(ctx => {
  ensureHubRow(ctx.db); // a new hub's: rows about no project pass the views through it
  const cutoff = ctx.timestamp.microsSinceUnixEpoch - PRESENCE_STALE_MICROS;
  for (const row of [...ctx.db.presence.iter()]) {
    if (row.seenAt.microsSinceUnixEpoch < cutoff) ctx.db.presence.connectionId.delete(row.connectionId);
  }
});

export const clientDisconnected = spacetimedb.clientDisconnected(ctx => {
  if (ctx.connectionId) ctx.db.presence.connectionId.delete(ctx.connectionId);
});

// ---------------------------------------------------------------- imports

const GITHUB_SOURCE = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

// Record that an import into the project has started.
export const startImport = spacetimedb.reducer(
  { project: t.string(), source: t.string() },
  (ctx, { project: fullName, source }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireProjectAdmin(ctx, fullName);
    if (!GITHUB_SOURCE.test(source)) throw new SenderError('only https://github.com/<owner>/<repo> can be imported');
    const row = ctx.db.projectImport.projectId.find(sp.id);
    if (row && row.status === 'running' && ctx.timestamp.microsSinceUnixEpoch - row.updatedAt.microsSinceUnixEpoch < IMPORT_STALE_MICROS) {
      throw new SenderError('an import into this project is already running');
    }
    const next = { projectId: sp.id, source, status: 'running', message: 'starting', startedAt: ctx.timestamp, updatedAt: ctx.timestamp };
    if (row) ctx.db.projectImport.projectId.update(next);
    else ctx.db.projectImport.insert(next);
    const syncing = ctx.db.gitRef.projectId.filter(sp.id).next().done === false;
    logActivity(ctx, { kind: syncing ? 'sync_started' : 'import_started', projectId: sp.id, path: sp.fullName, subject: source });
  }
);

// Report progress or the outcome of an import.
export const updateImport = spacetimedb.reducer(
  { project: t.string(), status: t.string(), message: t.string() },
  (ctx, { project: fullName, status, message }) => {
    fullName = projectFor(ctx.db, fullName);
    const sp = requireProjectAdmin(ctx, fullName);
    if (!['running', 'done', 'failed'].includes(status)) throw new SenderError(`invalid import status "${status}"`);
    const row = ctx.db.projectImport.projectId.find(sp.id);
    if (!row) throw new SenderError(`no import recorded for "${fullName}"`);
    ctx.db.projectImport.projectId.update({ ...row, status, message: message.slice(0, 2000), updatedAt: ctx.timestamp });
    const base = { projectId: sp.id, path: sp.fullName, subject: row.source, text: message };
    if (status === 'done') logActivity(ctx, { ...base, kind: 'import_done', count: [...ctx.db.gitRef.projectId.filter(sp.id)].length });
    if (status === 'failed') logActivity(ctx, { ...base, kind: 'import_failed' });
  }
);

// The web UI. Every page comes through the web service (cli/src/modulepage.ts)
// with the original request URI in X-Spacehub-Uri and the verified viewer in
// X-Spacehub-Viewer, vouched for by X-Spacehub-Secret (reader.ts); without
// the secret the page is for someone signed out. See ui.ts for the pages.
export const ui = spacetimedb.httpHandler((ctx, req) => {
  const res = ctx.withTx(tx =>
    renderUi(tx.db, {
      uri: req.uri,
      forwardedUri: req.headers.get('x-spacehub-uri'),
      viewer: webViewer(tx.db, req.headers.get(SECRET_HEADER), req.headers.get(VIEWER_HEADER)),
      proto: req.headers.get('x-forwarded-proto'),
      range: req.headers.get('range'),
      now: Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n),
    })
  );
  return new SyncResponse(res.body, { status: res.status, headers: res.headers });
});

// The app's data: the hub, a space or a project's files as JSON (workspace.ts),
// for the viewer the web service vouches for, as for ui above. The viewer
// decides what may be read and shows what is possible; the reducers check
// every write.
export const api = spacetimedb.httpHandler((ctx, req) => {
  const q = req.uri.indexOf('?');
  const query = parseQuery(q >= 0 ? req.uri.slice(q + 1) : '');
  const res = ctx.withTx(tx =>
    renderApi(tx.db, {
      query,
      viewer: webViewer(tx.db, req.headers.get(SECRET_HEADER), req.headers.get(VIEWER_HEADER)),
      now: Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n),
    })
  );
  return new SyncResponse(res.body, { status: res.status, headers: res.headers });
});

export const routes = spacetimedb.httpRouter(new Router().get('/ui', ui).get('/api', api));

// ---------------------------------------------------------------- runners and workers (admin only)
// The web service keeps each person's runners and the workers launched from chats here. Every reducer is the
// admin's: people reach these through the web service, which checks who may do what.

// One default per person: making one the default clears the others.
function soleDefault(ctx: Ctx, owner: string, id: string) {
  for (const r of [...ctx.db.runner.owner.filter(owner)]) {
    if (r.id !== id && r.isDefault) ctx.db.runner.id.update({ ...r, isDefault: false });
  }
}

export const runnerAdd = spacetimedb.reducer(
  { id: t.string(), owner: t.string(), name: t.string(), kind: t.string(), url: t.string(), sealedToken: t.string(), capabilities: t.string(), isDefault: t.bool() },
  (ctx, r) => {
    requireAdmin(ctx);
    if (ctx.db.runner.id.find(r.id)) throw new SenderError(`runner ${r.id} exists`);
    const first = [...ctx.db.runner.owner.filter(r.owner)].length === 0;
    const isDefault = first || r.isDefault;
    if (isDefault) soleDefault(ctx, r.owner, r.id);
    ctx.db.runner.insert({ ...r, isDefault, connectedAt: ctx.timestamp, checkedAt: ctx.timestamp });
  }
);

// Empty strings keep the stored value; isDefault true makes it the default (false leaves it as it is);
// checked records a successful call now.
export const runnerUpdate = spacetimedb.reducer(
  { id: t.string(), name: t.string(), sealedToken: t.string(), capabilities: t.string(), isDefault: t.bool(), checked: t.bool() },
  (ctx, { id, name, sealedToken, capabilities, isDefault, checked }) => {
    requireAdmin(ctx);
    const row = ctx.db.runner.id.find(id);
    if (!row) throw new SenderError(`no runner ${id}`);
    if (isDefault) soleDefault(ctx, row.owner, id);
    ctx.db.runner.id.update({
      ...row,
      name: name || row.name,
      sealedToken: sealedToken || row.sealedToken,
      capabilities: capabilities || row.capabilities,
      isDefault: isDefault || row.isDefault,
      checkedAt: checked ? ctx.timestamp : row.checkedAt,
    });
  }
);

export const runnerDelete = spacetimedb.reducer({ id: t.string() }, (ctx, { id }) => {
  requireAdmin(ctx);
  const row = ctx.db.runner.id.find(id);
  if (!row) return;
  ctx.db.runner.id.delete(id);
  // Keep one default while the person has runners left.
  const rest = [...ctx.db.runner.owner.filter(row.owner)];
  if (row.isDefault && rest.length && !rest.some(r => r.isDefault)) ctx.db.runner.id.update({ ...rest[0], isDefault: true });
});

export const workerAdd = spacetimedb.reducer(
  { taskId: t.string(), runnerId: t.string(), runnerUrl: t.string(), launcher: t.string(), space: t.string(), project: t.string(), conversation: t.string(), title: t.string() },
  (ctx, w) => {
    requireAdmin(ctx);
    if (ctx.db.worker.taskId.find(w.taskId)) throw new SenderError(`worker ${w.taskId} exists`);
    ctx.db.worker.insert({ ...w, status: 'running', result: '', createdAt: ctx.timestamp, updatedAt: ctx.timestamp });
  }
);

// Empty strings keep the stored value.
export const workerUpdate = spacetimedb.reducer(
  { taskId: t.string(), status: t.string(), result: t.string(), runnerId: t.string() },
  (ctx, { taskId, status, result, runnerId }) => {
    requireAdmin(ctx);
    const row = ctx.db.worker.taskId.find(taskId);
    if (!row) throw new SenderError(`no worker ${taskId}`);
    ctx.db.worker.taskId.update({
      ...row,
      status: status || row.status,
      result: result || row.result,
      runnerId: runnerId || row.runnerId,
      updatedAt: ctx.timestamp,
    });
  }
);
