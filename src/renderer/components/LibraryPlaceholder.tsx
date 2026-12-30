/** Keep the first visible rows in place while the catalog is still resolving. */
export function LibraryPlaceholder({ label, comic = false }: { label: string; comic?: boolean }) {
  return <div className={comic ? "voice-comic-grid" : "work-grid"} role="status">
    <span className="visually-hidden">{label}</span>
    {Array.from({ length: 8 }, (_, index) =>
      <div className="fs-work-skeleton" aria-hidden="true" key={index}>
        <span className="fs-skeleton-cover" />
        <span className="fs-skeleton-line fs-skeleton-line-strong" />
        <span className="fs-skeleton-line" />
      </div>)}
  </div>;
}
