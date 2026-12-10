import { Compass } from "lucide-react";
import { Empty } from "@/ui/primitives";

/** Whether an error says the place is not on this hub (the module's "There is no …"). */
export function isMissing(error: string): boolean {
  return /^there is no (project|space)\b/i.test(error.trim());
}

/** A link to a place that is not here: say so, and offer the way on instead of a dead end. */
export function NotFound({ what, error, signedIn, signIn }: { what: string; error: string; signedIn: boolean; signIn: string }) {
  return <Empty icon={<Compass size={20} />} title={`${what} isn't here`}>
    <p>{error} It may have been renamed or deleted, or the link has a typo.</p>
    <p className="not-found-actions">
      <a className="button primary" href="/">Explore the hub</a>
      {!signedIn && <a className="button" href={signIn}>Sign in with GitHub</a>}
    </p>
  </Empty>;
}
