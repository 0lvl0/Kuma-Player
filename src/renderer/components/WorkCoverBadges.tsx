import type { WorkSummary } from "./types";
import { formatWorkDuration, getWorkDisplayCode, getWorkTiming, getWorkVoiceActors } from "./workMetadata";
import "./work-cover-badges.css";

export function WorkCoverBadges({ work }: { work: WorkSummary }) {
  const tooltips = !window.dlsitePlayer?.isTauri;
  const mobile = window.dlsitePlayer?.isMobile;
  const code = !mobile && getWorkDisplayCode(work);
  const voices = !mobile && getWorkVoiceActors(work).join("、");
  const { durationMs } = getWorkTiming(work);
  const duration = durationMs !== null ? formatWorkDuration(durationMs, true) : null;
  if (mobile && !duration) return null;

  return (
    <span className="work-cover-facts">
      {voices ? (
        <span className="work-cover-badge work-voice-badge" aria-label={`声优 ${voices}`} title={tooltips ? voices : undefined}>
          {voices}
        </span>
      ) : null}
      {code ? <span className="work-cover-badge work-code-badge" title={tooltips ? code : undefined}>{code}</span> : null}
      {duration ? (
        <span
          aria-label={`作品总时长 ${duration}`}
          className="work-cover-badge work-duration-badge"
          title={tooltips ? `作品总时长：${duration}` : undefined}
        >{duration}</span>
      ) : null}
    </span>
  );
}
