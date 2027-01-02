import { Check, CheckCircle } from "@phosphor-icons/react";

export const cachedAudioDescription = "临时缓存完整";
export const downloadedDescription = "已缓存到本地";

export function CachedWorkCheck() {
  return <CheckCircle size="1.15em" weight="fill" color="var(--fs-online)"
    role="img" aria-label={downloadedDescription} style={{ verticalAlign: "-0.18em" }} />;
}

export function CachedAudioBadge({ downloaded = false, playing = false }: { downloaded?: boolean; playing?: boolean }) {
  if (downloaded) return (
    <span aria-hidden="true" className="cached-audio-badge offline-file-badge" title={downloadedDescription}>
      <CheckCircle size={14} weight="fill" />{playing ? "本地播放" : "已缓存"}
    </span>
  );
  return (
    <span aria-hidden="true" className="cached-audio-badge" title={cachedAudioDescription}>
      <Check size={13} weight="bold" />
    </span>
  );
}
