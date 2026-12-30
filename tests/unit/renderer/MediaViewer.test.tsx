import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MediaViewer } from "../../../src/renderer/components/MediaViewer";

describe("MediaViewer", () => {
  it("opens the image lightbox with the supplied gallery", () => {
    render(
      <MediaViewer
        allImages={[
          { type: "image", path: "/w/a.jpg", relativePath: "a.jpg", url: "file:///w/a.jpg" },
          { type: "image", path: "/w/b.jpg", relativePath: "b.jpg", url: "file:///w/b.jpg" },
        ]}
        currentImageIndex={1}
        lightboxOpen
      />,
    );

    expect(screen.getByRole("dialog", { name: "图片查看" })).toBeTruthy();
    expect(screen.getByText(/2 \/ 2/)).toBeTruthy();
  });

  it("renders nothing visible when the lightbox is closed", () => {
    render(<MediaViewer allImages={[]} lightboxOpen={false} />);

    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
