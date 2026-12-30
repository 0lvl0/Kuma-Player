import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerTransition } from "../../../src/renderer/mobile/usePlayerTransition";

class TestAnimation {
  currentTime = 0;
  playbackRate = 1;
  onfinish: ((event: Event) => void) | null = null;
  releasedDuringSwitch = false;

  constructor(private readonly target: Element) {}

  reverse() { this.playbackRate *= -1; }

  cancel = vi.fn(() => {
    this.releasedDuringSwitch ||= Boolean(this.target.closest('[role="region"]')?.hasAttribute("data-switching"));
  });
}

function PlayerStage() {
  const [visible, setVisible] = useState(false);
  const { stage, toggling, beginToggle } = usePlayerTransition(visible);
  return (
    <div ref={stage} role="region" aria-label="播放器" data-switching={toggling || undefined}>
      <button aria-pressed={visible} onClick={() => { beginToggle(); setVisible(!visible); }}>切换字幕</button>
      <button className="mobile-small-cover" ref={el => {
        if (el) Object.defineProperty(el, "offsetWidth", { configurable: true, value: 54 });
      }} />
      <div className="mobile-reading-content">{visible && "字幕内容"}</div>
    </div>
  );
}

function CaptionStage({ tablet }: { tablet: boolean }) {
  const [visible, setVisible] = useState(true);
  const { stage, toggling, beginToggle } = usePlayerTransition(visible, tablet);
  return <section>
    <div ref={stage}>
      <div className="mobile-reel"><div data-current="true"><img alt="" /></div></div>
      <div className="mobile-track" />
      {(visible || toggling) && <div className={tablet ? "mobile-reading-content" : "mobile-preview"}>字幕内容</div>}
    </div>
    <div className="mobile-transport">
      <button aria-pressed={visible} onClick={() => { beginToggle(); setVisible(!visible); }}>CC</button>
    </div>
  </section>;
}

function QueueStage({ available }: { available: boolean }) {
  const { stage, queueOpen, queueMounted, changeQueue } = usePlayerTransition(available, true);
  return <div ref={stage}>
    {available && <div className="mobile-reading-lyrics" />}
    {queueMounted && <div className="mobile-reading-queue">曲目列表</div>}
    <button onClick={() => changeQueue(!queueOpen)}>队列</button>
  </div>;
}

const animations: TestAnimation[] = [];
const media = Object.assign(new EventTarget(), { matches: false });
const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
const toggle = () => fireEvent.click(screen.getByRole("button", { name: "切换字幕" }));
const stage = () => screen.getByRole("region", { name: "播放器" });

beforeEach(() => {
  animations.length = 0;
  media.matches = false;
  vi.stubGlobal("matchMedia", () => media);
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value(this: Element) {
      const animation = new TestAnimation(this);
      animations.push(animation);
      return animation;
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalAnimate) Object.defineProperty(Element.prototype, "animate", originalAnimate);
  else Reflect.deleteProperty(Element.prototype, "animate");
});

describe("usePlayerTransition", () => {
  it("settles the queue at either endpoint if reversed before the first frame", () => {
    render(<QueueStage available />);
    const queue = screen.getByRole("button", { name: "队列" });
    fireEvent.click(queue);
    fireEvent.click(queue);
    expect(screen.queryByText("曲目列表")).toBeNull();
    fireEvent.click(queue);
    act(() => animations.forEach(animation => animation.onfinish?.(new Event("finish"))));
    fireEvent.click(queue);
    fireEvent.click(queue);
    expect(screen.getByText("曲目列表")).toBeInTheDocument();
    expect(animations.every(animation => animation.onfinish === null && animation.cancel.mock.calls.length === 1)).toBe(true);
  });

  it("reverses the in-place queue swap without restarting it when the next track loads", () => {
    const view = render(<QueueStage available />);
    const queue = screen.getByRole("button", { name: "队列" });
    fireEvent.click(queue);
    expect(animations).toHaveLength(2);
    animations.forEach(a => { a.currentTime = 240; });
    fireEvent.click(queue);
    view.rerender(<QueueStage available={false} />);
    view.rerender(<QueueStage available />);
    expect(animations).toHaveLength(2);
    expect(animations.every(a => a.playbackRate === -1 && a.currentTime === 240)).toBe(true);
    expect(screen.getByText("曲目列表")).toBeInTheDocument();
    act(() => animations[0]!.onfinish?.(new Event("finish")));
    expect(screen.queryByText("曲目列表")).toBeNull();
  });

  it.each([true, false])("fades CC out before unmount and reverses from the current frame (tablet %s)", tablet => {
    render(<CaptionStage tablet={tablet} />);
    const cc = screen.getByRole("button", { name: "CC" });
    const pane = screen.getByText("字幕内容");
    const image = document.querySelector(".mobile-reel img")!;
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 200));
    fireEvent.click(cc);
    expect(cc).toHaveAttribute("aria-pressed", "false");
    expect(pane).toBeInTheDocument();
    const group = animations.slice();
    expect(group.length).toBeGreaterThan(1);
    expect(group.every(a => a.playbackRate < 0 && a.currentTime === (tablet ? 470 : 390))).toBe(true);
    group.forEach(a => { a.currentTime = 275; });
    fireEvent.click(cc);
    expect(animations).toEqual(group);
    expect(group.every(a => a.playbackRate > 0 && a.currentTime === 275)).toBe(true);
    fireEvent.click(cc);
    act(() => group[0]!.onfinish?.(new Event("finish")));
    expect(pane).not.toBeInTheDocument();
    expect(group.every(a => a.cancel.mock.calls.length === 1)).toBe(true);
  });

  it("reverses the active animations in place without resetting their progress", () => {
    render(<PlayerStage />);
    toggle();
    const active = animations.slice();
    expect(active.length).toBeGreaterThan(0);
    active.forEach(animation => { animation.currentTime = 160; });

    toggle();
    expect(active.every(animation => animation.playbackRate < 0 && animation.currentTime === 160)).toBe(true);
    active.forEach(animation => { animation.currentTime = 93; });
    toggle();
    expect(animations).toEqual(active);
    expect(active.every(animation => animation.playbackRate > 0 && animation.currentTime === 93)).toBe(true);
  });

  it("releases the final frame only after the stage commits its resting layout", () => {
    render(<PlayerStage />);
    toggle();
    expect(stage()).toHaveAttribute("data-switching");
    act(() => animations.forEach(animation => animation.onfinish?.(new Event("finish"))));
    expect(stage()).not.toHaveAttribute("data-switching");
    expect(screen.getByRole("button", { pressed: true })).toBeInTheDocument();
    expect(animations.every(animation => !animation.releasedDuringSwitch)).toBe(true);
    animations.forEach(animation => expect(animation.cancel).toHaveBeenCalled());
  });

  it("changes modes immediately when reduced motion is preferred", () => {
    media.matches = true;
    render(<PlayerStage />);
    toggle();
    expect(screen.getByRole("button", { pressed: true })).toBeInTheDocument();
    expect(stage()).not.toHaveAttribute("data-switching");
    expect(animations).toHaveLength(0);
  });

  it("cancels the active animations and detaches completion handlers on unmount", () => {
    const { unmount } = render(<PlayerStage />);
    toggle();
    expect(animations.length).toBeGreaterThan(0);
    unmount();
    animations.forEach(animation => {
      expect(animation.cancel).toHaveBeenCalled();
      expect(animation.onfinish).toBeNull();
    });
  });
});
