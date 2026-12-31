import { ImageBroken, MusicNotes } from "@phosphor-icons/react";
import { memo } from "react";
import appIcon from "../../../build/icon-source.png";
import { useComicCoverImage } from "../hooks/useComicCoverImage";
import "./comic-cover.css";

interface ArtworkProps {
  url: string;
  alt: string;
  className?: string;
  eager?: boolean;
  prepare?: boolean;
  recycle?: boolean;
}

// Only list cards request downsampling. Details, the player and saved work
// descriptors keep the original URL, including its file extension.
export function cardPreview(url: string) {
  // Retain the authenticated suffix verbatim when asking for a smaller JPEG.
  return url.replace(/^(http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f0-9]{32}\/image[a-f0-9]{64}(?:[a-f0-9]{32}|\.[a-z0-9_-]{38,45000})?\/)file\.[a-z0-9]+$/i, "$1preview.jpg");
}

export function localCardPreview(url: string) {
  return url.replace(/^(http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f0-9]+\/[a-f0-9]+\/)file\.jpe?g$/i, "$1preview.jpg");
}

export const CardArtwork = memo(function CardArtwork(props: ArtworkProps) {
  const url = cardPreview(props.url);
  return <Artwork key={url} {...props} url={url} />;
});

// Keep a plain img in compact player layouts, including while a retry waits.
export function PlayerCover({ url, fallback = appIcon, className, lazy }: {
  url: string; fallback?: string; className?: string; lazy?: boolean;
}) {
  const { image, attempt, shouldRequest, ready, decode, fail } = useComicCoverImage(url, true);
  return shouldRequest
    ? <img key={attempt} ref={image} alt="" className={className} src={url} decoding="async"
        data-artwork={ready ? "ready" : "loading"}
        loading={lazy ? "lazy" : "eager"} fetchPriority={lazy ? "low" : "auto"}
        onError={event => fail(event.currentTarget)} onLoad={event => void decode(event.currentTarget)} />
    : <img alt="" className={className} src={fallback} />;
}

function Artwork({url, alt, className, eager = false, recycle, prepare}: ArtworkProps) {
  const { container, image, attempt, ready, failed, decode, fail, shouldRequest, near, slot } =
    useComicCoverImage(url, eager, { card: true, recycle, prepare, style: { alt, className } });
  return <span ref={container} className="card-artwork">
    {slot ? <span ref={slot} style={{ display: "contents" }} /> : shouldRequest && <img key={attempt} ref={image} alt={alt} src={url} className={className}
      loading={eager || window.dlsitePlayer?.isMobile ? "eager" : "lazy"} decoding="async" data-artwork={ready ? "ready" : "loading"}
      onError={event => fail(event.currentTarget)} onLoad={event => void decode(event.currentTarget)} />}
    {!ready && near && <span className="artwork-placeholder" data-failed={failed || undefined}
      aria-hidden={!failed} aria-label={failed ? "封面暂不可用" : undefined}>
      {failed ? <ImageBroken size={28} weight="light" /> : <MusicNotes size={30} weight="duotone" />}
    </span>}
  </span>;
}
