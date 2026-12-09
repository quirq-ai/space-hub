import type { ActivityItem, AgentInfo, Here } from "@/api";

/** What someone connected is doing, by presence mode. */
export const MODES: Record<string, string> = { watch: "watching", sync: "syncing", autosync: "editing", agent: "running", app: "in the app" };

/** "Today", "Yesterday", the weekday this past week, else the date. */
export function dayOf(iso: string, now = new Date()): string {
  const day = new Date(iso);
  const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((start(now) - start(day)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return day.toLocaleDateString("en-US", { weekday: days < 7 ? "long" : undefined, month: "short", day: "numeric", year: day.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

export const FILTERS = [{ key: "all", label: "All" }, { key: "humans", label: "Humans" }, { key: "agents", label: "Agents" }] as const;
export type ActivityFilter = typeof FILTERS[number]["key"];

/**
 * Whether an activity row shows under a filter: everything, or split by who
 * did it, a human builder or an agent (their pushes included). `agents`
 * names the agents, since a row only says who.
 */
export function keepActivity(filter: ActivityFilter, item: ActivityItem, agents: Set<string>): boolean {
  if (filter === "agents") return agents.has(item.agent);
  if (filter === "humans") return !!item.agent && !agents.has(item.agent);
  return true;
}

export type LiveRow = { name: string; agent: boolean; text: string };

/**
 * Who is connected now, each once: agents first, with the machine they run
 * on when known, then people with what they are doing and where. `place`
 * (the project being viewed) is left out of where.
 */
export function liveRows(here: Here[], agents: AgentInfo[] = [], known: string[] = [], place = ""): LiveRow[] {
  const hosts = new Map(agents.map(agent => [agent.name, agent.running.map(run => run.host).filter(Boolean)]));
  const isAgent = new Set([...known, ...agents.map(agent => agent.name)]);
  const byName = new Map<string, Here[]>();
  for (const who of here) byName.set(who.agent, [...(byName.get(who.agent) ?? []), who]);
  return [...byName].map(([name, rows]) => {
    const running = rows.some(row => row.mode === "agent");
    const where = [...new Set(rows.map(row => row.project).filter(project => project && project !== place))];
    const machines = hosts.get(name) ?? [];
    const doing = running ? `running${machines.length ? ` on ${machines.join(", ")}` : ""}` : [...new Set(rows.map(row => MODES[row.mode] ?? row.mode))].join(", ");
    const at = where.length > 2 ? `${where.slice(0, 2).join(", ")} and ${where.length - 2} more` : where.join(", ");
    return { name, agent: running || isAgent.has(name), text: [doing, at].filter(Boolean).join(" · ") };
  }).sort((a, b) => Number(b.agent) - Number(a.agent) || a.name.localeCompare(b.name));
}

/**
 * The newest rows a page polls for, then the older pages loaded after them,
 * each row once, newest first (ids grow with time). New rows that arrive
 * while older pages are open join the top without losing them.
 */
export function mergeActivity(newest: ActivityItem[], older: ActivityItem[]): ActivityItem[] {
  const seen = new Set<string>();
  const out: ActivityItem[] = [];
  for (const item of [...newest, ...older]) {
    if (item.id && seen.has(item.id)) continue;
    if (item.id) seen.add(item.id);
    out.push(item);
  }
  const key = (item: ActivityItem) => (item.id ? BigInt(item.id) : -1n);
  return out.sort((a, b) => { const d = key(b) - key(a); return d > 0n ? 1 : d < 0n ? -1 : 0; });
}

const GROUP_GAP_MS = 15 * 60_000;

/**
 * Whether a push joins the (newer) push above it: both to one branch of one
 * project, and either within minutes of each other (a chat turn and the
 * autosync after it, a run of small commits) or a routine, the same person
 * pushing the same commit message again, however far apart (an agent's
 * scheduled "agent-channels: sync"). Routines fold into one line, so a
 * visitor's first look at a project is its real work, not a bot's
 * heartbeat.
 */
export function joinsPush(last: ActivityItem, item: ActivityItem): boolean {
  if (item.kind !== "ref_updated" || last.kind !== "ref_updated" || item.path !== last.path || item.subject !== last.subject) return false;
  if (Math.abs(Date.parse(last.at) - Date.parse(item.at)) <= GROUP_GAP_MS) return true;
  return !!item.text && item.text === last.text && item.agent === last.agent;
}

/** Activity as entries: runs of pushes that join (above) as one. Items are newest first. */
export function groupActivity(items: ActivityItem[]): ActivityItem[][] {
  const groups: ActivityItem[][] = [];
  for (const item of items) {
    const group = groups[groups.length - 1];
    const last = group?.[group.length - 1];
    if (last && joinsPush(last, item)) group.push(item);
    else groups.push([item]);
  }
  return groups;
}
