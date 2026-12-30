import { Check } from "@phosphor-icons/react";

export const cachedAudioDescription = "已缓存到本地";

export function CachedAudioBadge() {
  return (
    <span aria-hidden="true" className="cached-audio-badge" title={cachedAudioDescription}>
      <Check size={13} weight="bold" />
    </span>
  );
}
