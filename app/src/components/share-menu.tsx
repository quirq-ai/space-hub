import { useState } from "react";
import { Rss, Share2 } from "lucide-react";
import type { Place } from "@/api";
import { shareUrl } from "@/router";
import { CopyButton, Popover } from "@/ui/primitives";

/** What sharing a place offers: its link, the phone's share sheet, a README badge and its activity feed. */
export function shareLinks(origin: string, place: Place, path = "") {
  const page = origin + (place.project ? shareUrl(place, path) : `/${encodeURIComponent(place.space)}`);
  const where = place.project ? `${place.space}/${place.project}` : place.space;
  const home = `${origin}/${where}`;
  const badge = place.project ? `${origin}/-/badge/${where}.svg` : "";
  return {
    page,
    badge,
    badgeMarkdown: badge ? `[![${where} on spacehub](${badge})](${home})` : "",
    feed: `${origin}/-/feed/${where}.atom`,
  };
}

function Field({ label, value }: { label: string; value: string }) {
  return <div className="share-field">
    <span className="share-label">{label}</span>
    <div className="share-value"><input readOnly value={value} aria-label={label} onFocus={event => event.currentTarget.select()} /><CopyButton text={value} label={`Copy ${label.toLowerCase()}`} /></div>
  </div>;
}

/** The Share button on a project, a file in it, or a space. */
export function ShareMenu({ place, path = "" }: { place: Place; path?: string }) {
  const links = shareLinks(location.origin, place, path);
  const title = path ? path.split("/").pop()! : place.project || place.space;
  const [shared, setShared] = useState("");
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  return <Popover label="Share" icon={<Share2 size={15} />} width={420}>
    <div className="popover-title">Share {title}</div>
    <div className="share-menu">
      <Field label="Link" value={links.page} />
      {canShare && <button type="button" className="button" onClick={async () => {
        try { await navigator.share({ title: `${title} on spacehub`, url: links.page }); setShared("Shared."); } catch { setShared(""); }
      }}><Share2 size={15} />Share with an app…</button>}
      {shared && <p className="quiet share-note">{shared}</p>}
      {links.badge && <>
        <Field label="README badge" value={links.badgeMarkdown} />
        <img className="share-badge" src={links.badge} alt={`${place.space}/${place.project} on spacehub`} height={20} />
      </>}
      <Field label="Activity feed" value={links.feed} />
      <p className="quiet share-note"><Rss size={12} /> Follow it in any feed reader, no account needed.</p>
    </div>
  </Popover>;
}
