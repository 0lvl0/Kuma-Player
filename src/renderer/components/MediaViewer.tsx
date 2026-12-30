import { kikoeruImageUrl } from "../../shared/kikoeruProvider";
import { ImageLightbox } from "./ImageLightbox";
import type { LibraryMediaItem } from "../../shared/types";

export interface MediaViewerProps {
  workId?: string;
  allImages?: LibraryMediaItem[];
  currentImageIndex?: number;
  lightboxOpen?: boolean;
  onCloseLightbox?: () => void;
}

/**
 * 详情页的图片灯箱宿主。视频播放由沉浸页（NowPlayingView）与底栏
 * （PlayerBar）统一承担，这里不再内嵌视频播放器。
 */
export function MediaViewer({
  workId,
  allImages = [],
  currentImageIndex = 0,
  lightboxOpen = false,
  onCloseLightbox,
}: MediaViewerProps) {
  const lightboxImages = allImages.map((img) => ({
    url: kikoeruImageUrl(workId, img.url),
    relativePath: img.relativePath,
  }));

  return (
    <ImageLightbox
      images={lightboxImages}
      initialIndex={currentImageIndex}
      open={lightboxOpen}
      onClose={onCloseLightbox ?? (() => {})}
    />
  );
}
