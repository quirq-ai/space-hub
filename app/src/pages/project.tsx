import { Bot, Boxes, CloudDownload, Download, FolderGit2, GitBranch, HardDrive } from "lucide-react";
import { placeUrl, rawUrl, size, type ImportInfo, type Place, type ProjectMeta, type View } from "@/api";
import { hashOf, onLink, type Route } from "@/router";
import { Ago, Avatar, AvatarStack, CommandTabs, Empty, ErrorNote, Popover, Skeleton } from "@/ui/primitives";
import { ActivityStream, HereNow, PageHeader, People, placeOf, Tabs } from "./common";
import { ChatSection } from "./chat-section";
import { BranchesTab, CodeTab, CommitTab, CommitsTab } from "./code";
import { DepsTab } from "./deps";
import { FilesTab, isChannel } from "./files";
import { GoalChip, GoalPanel } from "./goal";
import { RawFiles } from "@/components/content-view";
import { ShareMenu } from "@/components/share-menu";
import { isMissing, NotFound } from "@/components/not-found";

type ProjectRoute = Extract<Route, { page: "project" }>;

export function ProjectPage({ route, view, error, me, signIn, refresh }: { route: ProjectRoute; view: View<ProjectMeta> | undefined; error: string; me: string | null; signIn: string; refresh: () => void }) {
  const { place } = route;
  const meta = view?.meta;
  const base = placeUrl(place);
  // History and single commits open from Code (and Activity); old #branches links land there too.
  const tab = route.tab === "commit" || route.tab === "commits" || route.tab === "branches" ? "code" : route.tab;
  const people = meta ? new Set([...meta.owners, ...meta.members, ...meta.collaborators, ...meta.agents]).size : undefined;
  const path = route.tab === "files" ? route.path : "";
  if (!meta && error) return <div className="page"><PageHeader title={place.project} />{isMissing(error) ? <NotFound what={`${place.space}/${place.project}`} error={error} signedIn={!!me} signIn={signIn} /> : <ErrorNote message={error} retry={refresh} />}</div>;
  // A first import that has pushed no branch yet: Files and Code have nothing to show, so they say why.
  const importing = meta?.import?.status === "running" && !meta.head ? meta.import : null;
  const chatty = route.tab === "files" && view && (view.snapshot.file?.format === "json" || (!view.snapshot.file && route.as !== "folder" && isChannel(view.snapshot)));
  return <RawFiles.Provider value={meta ? file => rawUrl(place, meta.defaultBranch, file) : undefined}><div className={`page${chatty ? " page-chat" : ""}`}>
    <PageHeader
      leading={<span className="project-mark"><FolderGit2 size={22} /></span>}
      title={place.project}
      subtitle={meta ? meta.description || undefined : <Skeleton width={220} />}
      actions={meta ? <><ShareMenu place={place} path={path} /><Popover label="Clone" icon={<Download size={15} />}><CloneProject place={place} /></Popover></> : undefined}>
      {meta ? <ProjectStrip place={place} meta={meta} /> : <div className="meta-strip"><Skeleton width={360} height={14} /></div>}
    </PageHeader>
    <Tabs active={tab} tabs={[
      { key: "files", label: "Files", href: base + "#" + hashOf("files") },
      ...(meta?.deps || route.tab === "deps" ? [{ key: "deps", label: "Dependencies", href: base + "#" + hashOf("deps"), count: meta?.deps || undefined }] : []),
      { key: "code", label: "Code", href: base + "#" + hashOf("code") },
      { key: "chat", label: "Chat", href: base + "#" + hashOf("chat") },
      { key: "activity", label: "Activity", href: base + "#" + hashOf("activity"), count: meta?.activity.length || undefined },
      { key: "people", label: "Contributors", href: base + "#" + hashOf("people"), count: people },
    ]} />
    {meta?.import && <ImportNote place={place} info={meta.import} />}
    {importing && (route.tab === "files" || route.tab === "code") && <Empty icon={<CloudDownload size={20} />} title="Importing from GitHub"><p>The files appear here when the first branch arrives.</p></Empty>}
    {meta?.goal && route.tab === "files" && !path && !chatty && <GoalPanel place={place} goal={meta.goal} canWrite={meta.canWrite} />}
    {route.tab === "files" && !importing && <FilesTab place={place} path={route.path} as={route.as} view={view} error={error} me={me} signIn={signIn} refresh={refresh} />}
    {meta && route.tab === "code" && !importing && <CodeTab place={place} ref={route.ref} path={route.path} defaultBranch={meta.defaultBranch} />}
    {meta && route.tab === "commits" && <CommitsTab place={place} ref={route.ref} path={route.path} num={route.num} defaultBranch={meta.defaultBranch} />}
    {route.tab === "commit" && <CommitTab place={place} oid={route.oid} />}
    {route.tab === "deps" && <DepsTab place={place} />}
    {route.tab === "branches" && <BranchesTab place={place} />}
    {meta && route.tab === "chat" && <ChatSection place={place} me={me} signIn={signIn} canStart={!!me && meta.canWrite} />}
    {meta && route.tab === "activity" && <ActivityStream items={meta.activity} agents={meta.agents} place={placeOf(meta)} total={meta.activityTotal} />}
    {meta && route.tab === "people" && <>
      {meta.here.length > 0 && <><h2 className="section-title">Here now</h2><HereNow here={meta.here} /></>}
      <Contributors place={place} meta={meta} />
    </>}
  </div></RawFiles.Provider>;
}

/**
 * A GitHub import or sync that is running, failed or was interrupted (a finished one says nothing). The
 * project's meta is re-read every few seconds, so this follows the import live and goes away when it is done.
 */
function ImportNote({ place, info }: { place: Place; info: ImportInfo }) {
  const source = <a href={info.source} target="_blank" rel="noreferrer">{info.source.replace(/^https:\/\//, "")}</a>;
  if (info.status === "running") return <div className="import-note" role="status">
    <span className="import-spinner" aria-hidden="true" />
    <span><strong>Importing from {source}</strong> <span className="quiet">{info.message}</span><br /><span className="quiet">Started <Ago iso={info.startedAt} />. Big repositories take a few minutes; this page follows along.</span></span>
  </div>;
  if (info.status !== "failed" && info.status !== "interrupted") return null;
  const why = info.status === "failed" ? info.message : "The import was interrupted.";
  return <div className="error-note" role="alert">
    <span><strong>Import from {source} failed.</strong> {why}</span>
    {info.canRetry && <form method="post" action={`/-/sync/${encodeURIComponent(place.space)}/${encodeURIComponent(place.project)}`}><button type="submit">Try again</button></form>}
  </div>;
}

/** Everyone who may push here, humans and agents, each saying why. */
function Contributors({ place, meta }: { place: Place; meta: ProjectMeta }) {
  const isAgent = new Set(meta.agents);
  const humans = [...new Set([...meta.owners, ...meta.members, ...meta.collaborators])].filter(name => !isAgent.has(name));
  const why = (name: string) => name === meta.founder ? `Founder of ${place.space}` : meta.owners.includes(name) ? `Owner of ${place.space}` : meta.members.includes(name) ? `Member of ${place.space}` : "Collaborator on this project";
  return <People here={meta.here} agents={meta.agents} counted={n => `${n} ${n === 1 ? "contributor" : "contributors"}`} groups={[
    { title: "Humans", names: humans, note: `${place.space}'s ${meta.founder ? "founder, owners" : "owners"} and members, and this project's collaborators.`, detail: why },
    { title: "Agents", names: meta.agents, note: `Agents connected to ${place.space}, or collaborating on this project.`, detail: name => meta.collaborators.includes(name) ? "Collaborator on this project" : `Connected to ${place.space}` },
  ]} />;
}

const MODES: Record<string, string> = { watch: "watching", sync: "syncing", autosync: "editing", agent: "running", app: "in the app" };

/** The project's facts in one line under its name: branch, size, last change, people, who is here. */
function ProjectStrip({ place, meta }: { place: Place; meta: ProjectMeta }) {
  const people = [...new Set([...meta.owners, ...meta.members, ...meta.collaborators])];
  const here = [...new Set(meta.here.map(who => who.agent))];
  return <div className="meta-strip">
    {meta.goal && <GoalChip place={place} goal={meta.goal} />}
    <a href={placeUrl(place, hashOf("code"))} onClick={onLink} title="Default branch"><GitBranch size={14} />{meta.defaultBranch}</a>
    <span title="Stored on the hub"><HardDrive size={14} />{size(meta.bytes)}</span>
    {meta.deps > 0 && <a href={placeUrl(place, hashOf("deps"))} onClick={onLink} title="Repositories pinned by DEPS"><Boxes size={14} />{meta.deps} pinned {meta.deps === 1 ? "repo" : "repos"}</a>}
    {meta.head ? <a href={placeUrl(place, hashOf("commit", { oid: meta.head.oid }))} onClick={onLink} title={meta.head.subject}><Avatar name={meta.head.author} size={18} /><span>Updated <Ago iso={meta.head.time} /> by {meta.head.author}</span></a> : <span>Nothing pushed yet</span>}
    {people.length > 0 && <a href={placeUrl(place, hashOf("people"))} onClick={onLink} title={people.join(", ")}><AvatarStack names={people} max={5} size={20} /><span>{people.length} {people.length === 1 ? "person" : "people"}</span></a>}
    {meta.agents.length > 0 && <a href={placeUrl(place, hashOf("people"))} onClick={onLink} title={meta.agents.join(", ")}><Bot size={14} />{meta.agents.length} {meta.agents.length === 1 ? "agent" : "agents"}</a>}
    {here.length > 0 && <span className="strip-here" title={meta.here.map(who => `${who.agent} · ${MODES[who.mode] ?? who.mode}`).join("\n")}><i className="online-dot" />{here.length} here now</span>}
  </div>;
}

/** How to get the project onto a machine: spacehub or plain git. */
function CloneProject({ place }: { place: Place }) {
  const name = `${place.space}/${place.project}`;
  return <>
    <div className="popover-title">Clone {name}</div>
    <CommandTabs tabs={[
      { label: "spacehub", lines: [`spacehub project clone ${name}`] },
      { label: "git", lines: [`git clone -o quirq quirq://${location.host}/${name}`] },
    ]} note={<>Then keep it in step as you and others edit: <code>spacehub project sync --watch --auto</code></>} />
  </>;
}
