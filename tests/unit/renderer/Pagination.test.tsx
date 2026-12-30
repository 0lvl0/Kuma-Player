import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Pagination } from "../../../src/renderer/components/Pagination";

describe("Pagination", () => {
  it("renders page numbers with current page highlighted", () => {
    render(<Pagination currentPage={3} totalPages={5} onPageChange={vi.fn()} />);

    expect(screen.getByText("3")).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("1")).toBeTruthy();
    expect(screen.getByText("5")).toBeTruthy();
  });

  it("calls onPageChange when a page number is clicked", () => {
    const onPageChange = vi.fn();
    render(<Pagination currentPage={1} totalPages={5} onPageChange={onPageChange} />);

    fireEvent.click(screen.getByText("3"));
    expect(onPageChange).toHaveBeenCalledWith(3);
  });

  it("disables previous button on first page", () => {
    render(<Pagination currentPage={1} totalPages={5} onPageChange={vi.fn()} />);

    expect(screen.getByLabelText("上一页")).toBeDisabled();
  });

  it("disables next button on last page", () => {
    render(<Pagination currentPage={5} totalPages={5} onPageChange={vi.fn()} />);

    expect(screen.getByLabelText("下一页")).toBeDisabled();
  });

  it("shows ellipsis when total pages exceed 7", () => {
    render(<Pagination currentPage={5} totalPages={20} onPageChange={vi.fn()} />);

    const ellipsis = screen.getAllByText("...");
    expect(ellipsis.length).toBe(2);
  });

  it("renders nothing when totalPages is 1", () => {
    const { container } = render(<Pagination currentPage={1} totalPages={1} onPageChange={vi.fn()} />);

    expect(container.firstChild).toBeNull();
  });
});
