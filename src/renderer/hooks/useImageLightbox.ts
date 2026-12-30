import { useCallback, useState } from "react";
import type { LibraryMediaItem } from "../../shared/types";

export interface ImageLightboxState {
  open: boolean;
  images: LibraryMediaItem[];
  index: number;
  /** 打开灯箱并按 path 定位到对应图片；找不到时从第一张开始。 */
  openLightbox: (images: LibraryMediaItem[], media: LibraryMediaItem) => void;
  closeLightbox: () => void;
}

/** 详情页图片灯箱的独立状态域，从 AppContent 顶层状态中拆出。 */
export function useImageLightbox(): ImageLightboxState {
  const [open, setOpen] = useState(false);
  const [images, setImages] = useState<LibraryMediaItem[]>([]);
  const [index, setIndex] = useState(0);

  const openLightbox = useCallback((nextImages: LibraryMediaItem[], media: LibraryMediaItem) => {
    const sorted = [...nextImages].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    const targetIndex = sorted.findIndex((image) => image.path === media.path);
    setImages(sorted);
    setIndex(targetIndex >= 0 ? targetIndex : 0);
    setOpen(true);
  }, []);

  const closeLightbox = useCallback(() => {
    setOpen(false);
  }, []);

  return { closeLightbox, images, index, open, openLightbox };
}
