import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WindowsTitleBar } from "../../../src/renderer/components/WindowsTitleBar";

it("keeps the latest native window state when the initial query arrives late", async () => {
  let resolveInitial!: (value: boolean) => void;
  const initialState = new Promise<boolean>((resolve) => { resolveInitial = resolve; });
  const unsubscribe = vi.fn();
  let notify!: (value: unknown) => void;
  const desktop = {
    invoke: vi.fn().mockReturnValue(initialState),
    on: vi.fn((_name, listener) => { notify = listener; return unsubscribe; }),
  };
  const view = render(<WindowsTitleBar desktop={desktop} />);
  act(() => notify(true));
  await act(async () => {
    resolveInitial(false);
    await initialState;
  });
  expect(screen.getByRole("button", { name: "还原" })).toBeVisible();
  act(() => notify(false));
  expect(screen.getByRole("button", { name: "最大化" })).toBeVisible();
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
