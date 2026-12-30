import { fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ModalDialog } from "../../../src/renderer/components/ModalDialog";
import { useMobileBack } from "../../../src/renderer/mobile/useMobileBack";

afterEach(() => vi.unstubAllGlobals());

function Page({ back, dismiss }: { back: () => boolean; dismiss?: () => void }) {
  useMobileBack(true, back);
  return <div className="mobile-page" data-page="detail">{dismiss && <ModalDialog titleId="heading" onClose={dismiss}>
    <h2 id="heading">设置</h2>
  </ModalDialog>}</div>;
}

it("Android 返回优先关闭弹窗，首页交回系统", () => {
  vi.stubGlobal("dlsitePlayer", { platform: "android" });
  const back = vi.fn(() => false);
  const dismiss = vi.fn();
  const view = render(<Page back={back} dismiss={dismiss} />);
  const press = () => fireEvent(window, new Event("kuma:android-back", { cancelable: true }));
  expect(press()).toBe(false);
  expect(dismiss).toHaveBeenCalledOnce();
  expect(back).not.toHaveBeenCalled();
  view.rerender(<Page back={back} />);
  expect(press()).toBe(true);
  back.mockReturnValue(true);
  expect(press()).toBe(false);
  expect(back).toHaveBeenCalledTimes(2);
});

it.each(["ios", "android"])("%s 页面中间可右滑，纵向或斜向起手、轮播和底栏不会返回", platform => {
  vi.stubGlobal("dlsitePlayer", { platform });
  const back = vi.fn(() => true);
  const { container } = render(<Page back={back} />);
  const panel = container.querySelector(".mobile-page")!;
  const swipe = (target: Element, start: number, end: number, first = end, down = 0) => {
    const point = (x: number, y: number) => ({ clientX: x, clientY: y + 100, identifier: 1 });
    fireEvent.touchStart(target, { touches: [point(start, 0)] });
    fireEvent.touchMove(target, { touches: [point(first, down)] });
    fireEvent.touchMove(target, { touches: [point(end, 2)] });
    fireEvent.touchEnd(target, { touches: [], changedTouches: [point(end, 2)] });
  };
  swipe(panel, 300, 500, 305, 30);
  swipe(panel, 300, 500, 330, 24);
  swipe(panel, 300, 500, 480, 135);
  swipe(panel, 300, 100);
  swipe(container, 300, 500);
  for (const name of ["mobile-reel", "mobile-mini", "mobile-tabs", "mobile-scrub"]) {
    const child = panel.appendChild(document.createElement("div"));
    child.className = name;
    swipe(child, 300, 500);
  }
  expect(back).not.toHaveBeenCalled();
  swipe(panel, 300, 500);
  expect(back).toHaveBeenCalledOnce();
  swipe(panel, 4, 155);
  expect(back).toHaveBeenCalledTimes(2);
  swipe(panel, window.innerWidth - 4, window.innerWidth - 155);
  expect(back).toHaveBeenCalledTimes(platform === "ios" ? 3 : 2);
});
