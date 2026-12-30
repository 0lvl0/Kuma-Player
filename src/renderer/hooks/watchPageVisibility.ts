// Geometry remains available under a back gesture. A covered list should
// keep its decoded pixels, but loading and pagination wait for its return.
export function watchPageVisibility(root: Element | null, changed: () => void) {
  const mobile = !!window.dlsitePlayer?.isMobile;
  // A playlist is a page inside the ASMR.one stack. Either layer can be
  // covered independently while the inner scroller keeps its dimensions.
  const pages: Element[] = [];
  for (let page = root?.closest(".mobile-page"); page; page = page.parentElement?.closest(".mobile-page")) {
    pages.push(page);
  }
  let observer: MutationObserver | undefined;
  if (pages.length) {
    observer = new MutationObserver(changed);
    for (const page of pages) observer.observe(page, { attributes: true, attributeFilter: ["inert"] });
  }
  if (mobile) document.addEventListener("visibilitychange", changed);
  return {
    hidden: () => (mobile && document.hidden) || pages.some(page => page.hasAttribute("inert")),
    dispose() {
      observer?.disconnect();
      if (mobile) document.removeEventListener("visibilitychange", changed);
    },
  };
}
