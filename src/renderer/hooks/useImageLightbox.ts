import { useCallback, useState } from "react";
import type { LibraryMediaItem } from "../../shared/types";

export interface ImageLightboxState {
  open: boolean;
  images: LibraryMediaItem[];
  index: number;
  /** 沿用图片列表或文件树的顺序，从选中项开始翻页。 */
  openLightbox: (images: LibraryMediaItem[], media: LibraryMediaItem) => void;
  closeLightbox: () => void;
}

/** 详情页图片灯箱的独立状态域，从 AppContent 顶层状态中拆出。 */
export function useImageLightbox(): ImageLightboxState {
  const [open, setOpen] = useState(false);
  const [images, setImages] = useState<LibraryMediaItem[]>([]);
  const [index, setIndex] = useState(0);

  const openLightbox = useCallback((nextImages: LibraryMediaItem[], media: LibraryMediaItem) => {
    const selected = nextImages.indexOf(media);
    const targetIndex = selected >= 0 ? selected : nextImages.findIndex((image) => image.path === media.path);
    setImages(nextImages);
    setIndex(targetIndex >= 0 ? targetIndex : 0);
    setOpen(true);
  }, []);

  const closeLightbox = useCallback(() => {
    setOpen(false);
    setImages([]);
    setIndex(0);
  }, []);

  return { closeLightbox, images, index, open, openLightbox };
}
