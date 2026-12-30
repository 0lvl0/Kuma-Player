import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const legacyCss = readFileSync(resolve(process.cwd(), "src/renderer/styles.css"), "utf8");
const focusedCss = readFileSync(resolve(process.cwd(), "src/renderer/focused-shell.css"), "utf8");
const headerCss = readFileSync(resolve(process.cwd(), "src/renderer/components/library-page-header.css"), "utf8");

function installStyles(): void {
  const legacy = document.createElement("style");
  legacy.textContent = headerCss + legacyCss;
  document.head.append(legacy);

  const focused = document.createElement("style");
  focused.textContent = focusedCss;
  document.head.append(focused);
}

describe("focused shell theme cascade", () => {
  it("prevents legacy white controls from winning inside the dark shell", () => {
    document.body.innerHTML = `
      <main class="app-shell">
        <section class="workspace">
          <header class="library-page-header">
            <button class="library-header-action">来源</button>
            <label class="library-header-search"><input aria-label="搜索作品" /></label>
          </header>
          <div class="source-panel-popup">资料库来源</div>
        </section>
        <footer class="player-bar">
          <div class="player-extra">
            <button class="player-icon-button active" aria-pressed="true">CC</button>
            <button class="player-icon-button">队列</button>
          </div>
        </footer>
      </main>
    `;
    installStyles();

    for (const selector of [
      ".library-header-search",
      ".library-header-search input",
      ".library-header-action",
      ".source-panel-popup",
      ".player-icon-button.active",
      ".player-icon-button:not(.active)",
    ]) {
      const element = document.querySelector(selector);
      expect(element, selector).not.toBeNull();
      expect(getComputedStyle(element!).backgroundColor, selector).not.toBe("rgb(255, 255, 255)");
    }
  });

  it("keeps modal and dropdown surfaces out of the light palette", () => {
    document.body.innerHTML = `
      <div class="dialog-box"><input /><div class="dialog-actions"><button>取消</button></div></div>
      <ul class="dropdown-menu"><li><button>列表</button></li></ul>
    `;
    installStyles();

    for (const selector of [".dialog-box", ".dialog-box input", ".dialog-actions button", ".dropdown-menu"]) {
      const element = document.querySelector(selector);
      expect(element, selector).not.toBeNull();
      expect(getComputedStyle(element!).backgroundColor, selector).not.toBe("rgb(255, 255, 255)");
    }
  });
});
