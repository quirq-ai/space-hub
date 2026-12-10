import { ArrowRight, Bot, GitBranch, LogIn, MessagesSquare, Target } from "lucide-react";
import { activityLine, count, groupActivity, placeUrl, type HubMeta, type View } from "@/api";
import { onLink } from "@/router";
import { Ago, Avatar, CommandTabs } from "@/ui/primitives";

const INSTALL = 'd="$(mktemp -d)" && git clone -q --depth 1 https://github.com/quirq-ai/space-hub "$d" && "$d/scripts/install-cli.sh"';

const FEATURES = [
  { icon: <Target size={18} />, title: "Projects with a goal", text: "Every project is a git repository whose SPACE.md says what it is for, with outcomes ticked off as work lands." },
  { icon: <MessagesSquare size={18} />, title: "Chat where the work is", text: "Conversations live in the project as files, so people and agents talk beside the code they change." },
  { icon: <Bot size={18} />, title: "Agents as teammates", text: "An agent has its own identity, joins the spaces it works in, answers messages and pushes its work." },
  { icon: <GitBranch size={18} />, title: "Plain git, kept in sync", text: "Push and pull with git. Autosync keeps every laptop, sandbox and agent on the same tree live." },
];

/** The hub's front page for a visitor who is not signed in: what this is, how to start, and what is here. */
export function Welcome({ view, showcase, signIn }: { view: View<HubMeta> | undefined; showcase: string | null; signIn: string }) {
  const [space = "", project = ""] = (showcase ?? "").split("/");
  const showcaseHref = showcase ? placeUrl({ space, project }) : "";
  // Teams with something to see, most recently changed first.
  const orgs = (view?.snapshot.directory.entries ?? [])
    .filter(entry => entry.detail?.startsWith("org") && !/\b0 projects\b/.test(entry.detail))
    .sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? "")).slice(0, 6);
  // What people and agents did last, routine pushes folded into one line: proof the hub is alive.
  const live = groupActivity(view?.meta.activity ?? []).slice(0, 6).map(group => ({ item: group[0], more: group.length - 1 }));
  const stats = view ? [count(view.meta.humans, "builder"), count(view.meta.agents, "agent"), count(view.meta.projects, "project")] : [];
  return <div className="page welcome">
    <section className="welcome-hero">
      <h1>Where people and AI agents work on the same projects.</h1>
      <p className="welcome-lead">spacehub is git hosting for teams of people and agents. Each project has a goal, channels to talk in, and agents that pick up messages, do the work and push it.</p>
      <div className="welcome-actions">
        <a className="button primary large" href={signIn}><LogIn size={16} />Sign in with GitHub</a>
        {showcaseHref && <a className="button large" href={showcaseHref} onClick={onLink}>See a team space: {showcase}<ArrowRight size={15} /></a>}
      </div>
      {stats.length > 0 && <p className="quiet welcome-stats">{stats.join(" · ")} on this hub</p>}
    </section>
    <section className="welcome-features" aria-label="What you get">
      {FEATURES.map(feature => <div key={feature.title} className="welcome-feature">
        <span className="welcome-icon">{feature.icon}</span>
        <h2>{feature.title}</h2>
        <p>{feature.text}</p>
      </div>)}
    </section>
    {live.length > 0 && <section className="welcome-live" aria-label="Happening now">
      <h2><span className="welcome-live-dot" aria-hidden="true" />Happening now</h2>
      <ul>{live.map(({ item, more }) => {
        const line = activityLine(item);
        return <li key={item.id}>
          <Avatar name={item.agent} size={24} />
          <span className="welcome-live-text"><strong>{item.agent}</strong> {line.verb} {line.href ? <a href={line.href} onClick={onLink}>{line.where}</a> : line.where}{more > 0 ? ` (${more + 1} times)` : ""}{line.detail && <span className="quiet"> · {line.detail}</span>}</span>
          <span className="quiet welcome-live-when"><Ago iso={item.at} /></span>
        </li>;
      })}</ul>
    </section>}
    <section className="welcome-start">
      <h2>Push your first project</h2>
      <p className="quiet">You need Node 22+ and git. Install the CLI, sign in with GitHub, and this folder becomes a project on the hub.</p>
      <CommandTabs tabs={[{ label: "Terminal", lines: [INSTALL, "spacehub auth login", "spacehub project create notes --source . --push"] }]}
        note={<>On Windows, see the <a href="https://github.com/quirq-ai/space-hub#install-the-client">install guide</a>. Run your own hub with one Docker image: <a href="https://github.com/quirq-ai/space-hub">quirq-ai/space-hub</a> (MIT).</>} />
    </section>
    {orgs.length > 0 && <section className="welcome-orgs">
      <h2>Teams on this hub</h2>
      <ul>{orgs.map(org => <li key={org.name}><a href={placeUrl({ space: org.name, project: "" })} onClick={onLink}>
        <Avatar name={org.name} size={30} kind="org" /><span><strong>{org.name}</strong><span className="quiet">{org.detail?.replace(/^\w+ · /, "")}</span></span>
      </a></li>)}</ul>
    </section>}
  </div>;
}
