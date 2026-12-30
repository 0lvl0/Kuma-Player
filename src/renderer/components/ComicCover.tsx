import { FilmSlate } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useComicCoverImage } from "../hooks/useComicCoverImage";
import "./comic-cover.css";

interface ComicCoverProps {
  url: string | null;
  title: string;
  immediate?: boolean;
  recycle?: boolean;
  layout?: "library" | "fill" | "compact";
  fit?: "contain" | "cover";
  className?: string;
  children?: ReactNode;
}

/** Shared loading and recovery; each host retains its existing cover dimensions. */
export function ComicCover({ url, title, immediate = false, recycle, layout = "library", fit = "contain", className = "", children }: ComicCoverProps) {
  const { container, near, image, attempt, ready, failed, decode, fail, shouldRequest, slot } =
    useComicCoverImage(url, immediate, { recycle, style: { alt: title + " 封面", className: "comic-cover-image", fit } });
  const frame = layout === "library" ? "voice-comic-cover"
    : `comic-cover-frame${layout === "fill" ? " comic-cover-fill" : ""}`;
  return <span className={`${frame} ${className}`.trim()} ref={container}>
    {slot ? <span ref={slot} style={{ display: "contents" }} /> : url && shouldRequest ? <img key={attempt} ref={image} className="comic-cover-image" src={url}
      alt={`${title} 封面`} loading="eager" decoding="async" style={{ objectFit: fit }}
      data-ready={ready ? "true" : "false"} onLoad={(event) => void decode(event.currentTarget)}
      onError={(event) => fail(event.currentTarget)} /> : null}
    {near && !ready ? <span className="comic-cover-placeholder voice-comic-cover-placeholder" aria-hidden={Boolean(url && !failed)}>
      <FilmSlate aria-hidden="true" size={30} weight="light" />
      {failed || !url ? <span>{failed ? "封面暂不可用" : "暂无封面"}</span> : null}
    </span> : null}
    {children}
  </span>;
}
