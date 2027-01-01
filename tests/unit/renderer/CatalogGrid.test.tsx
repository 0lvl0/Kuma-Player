import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CatalogGrid } from "../../../src/renderer/components/CatalogGrid";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  { description: "变窄后跟随末行", nextColumns: 3, nextHeight: 300, scroll: false, expected: 500 },
  { description: "变矮后跟随末行", nextColumns: 5, nextHeight: 200, scroll: false, expected: 300 },
  { description: "变窄时优先保留主动滚动", nextColumns: 3, nextHeight: 300, scroll: true, expected: 0 },
])("旧测量提交前列表$description", ({ nextColumns, nextHeight, scroll, expected }) => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, platform: "darwin" });
  let measure!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
  const items = Array.from({ length: 25 }, (_, i) => ({ id: String(i) }));
  const catalog = (count: number) => <div className="list">
    <CatalogGrid items={items.slice(0, count)} className="grid">{item => <button key={item.id}>{item.id}</button>}</CatalogGrid>
  </div>;
  const { container, rerender } = render(catalog(24));
  const list = container.querySelector<HTMLElement>(".list")!;
  const grid = container.querySelector<HTMLElement>(".grid")!;
  let columns = 5, height = 300, top = 0;
  const reflow = (count: number) => {
    columns = count;
    grid.style.gridTemplateColumns = Array(columns).fill("100px").join(" ");
  };
  grid.style.rowGap = "0px";
  Object.defineProperties(list, {
    clientWidth: { get: () => columns * 100 },
    clientHeight: { get: () => height },
    scrollHeight: { get: () => Math.ceil(grid.childElementCount / columns) * 100 },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, list.scrollHeight - list.clientHeight); } },
  });
  reflow(5);
  act(measure);
  list.scrollTop = 200;
  fireEvent.scroll(list);
  // Cross the windowing threshold without adding another row.
  rerender(catalog(25));
  rerender(catalog(24));
  expect(list.scrollTop).toBe(200);
  // CSS changes after the observer has queued the old range, before React
  // commits it. The new observation arrives in the next frame.
  act(() => {
    measure();
    reflow(nextColumns);
    height = nextHeight;
    if (scroll) list.scrollTop = 0;
  });
  act(measure);
  expect(list.scrollTop).toBe(expected);
});
