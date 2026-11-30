import { CLEAN, CLEAN_ALL, DELTA, EVIDENCE, RECEIPT, REPORT, REPORT_VERBOSE, WHY } from "./terminal-commands";
import {
  appendTerminalLine,
  createTerminalFollow,
  revealTerminalLine,
  switchTerminalTab,
} from "./terminal-shared";

export function initFeatureScroll() {

  type TerminalKey = "measure" | "find" | "clean" | "prove" | "protect";
  type Token = { cancelled: boolean };

  const reduceMotion = window.matchMedia(
    "(prefers-reduced-motion: reduce)",
  ).matches;

  class Cancelled extends Error {}

  const isTerminalKey = (value: string | undefined): value is TerminalKey =>
    value === "measure" ||
    value === "find" ||
    value === "clean" ||
    value === "prove" ||
    value === "protect";

  class FeatureTerminalController {
    private readonly terminal: HTMLElement;
    private readonly screen: HTMLElement;
    private readonly tab: HTMLElement;
    private readonly size: HTMLElement;
    private readonly key: TerminalKey;
    private readonly initial: string;
    private token: Token | null = null;
    private startTimer = 0;
    private readonly followController: ReturnType<typeof createTerminalFollow>;
    private instant = false;
    private readonly pendingWaits = new Set<{
      timer: number;
      reject: (error: unknown) => void;
    }>();

    constructor(terminal: HTMLElement, key: TerminalKey) {
      const screen = terminal.querySelector<HTMLElement>(
        "[data-terminal-screen]",
      );
      const tab = terminal.querySelector<HTMLElement>("[data-terminal-tab]");
      const size = terminal.querySelector<HTMLElement>("[data-terminal-size]");
      if (!screen || !tab || !size) {
        throw new Error("Feature terminal is missing its chrome");
      }
      this.terminal = terminal;
      this.screen = screen;
      this.tab = tab;
      this.size = size;
      this.key = key;
      this.initial = terminal.dataset.terminalInitial ?? "";
      this.followController = createTerminalFollow(this.screen);
      this.updateSize();
      if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(() => this.updateSize()).observe(terminal);
      }
    }

    start() {
      if (this.token || this.startTimer) return;
      this.startTimer = window.setTimeout(
        () => {
          this.startTimer = 0;
          this.begin();
        },
        reduceMotion ? 0 : 220,
      );
    }

    stop() {
      if (this.startTimer) {
        window.clearTimeout(this.startTimer);
        this.startTimer = 0;
      }
      if (this.token) {
        this.token.cancelled = true;
        this.token = null;
      }
      this.followController.cancel();
      this.cancelWaits();
      this.cancelAnimations();
      this.renderInitial();
    }

    private begin() {
      if (this.token) return;
      this.token = { cancelled: false };
      this.cancelWaits();
      this.cancelAnimations();
      this.reset();
      if (reduceMotion) {
        this.instant = true;
        void this.play()
          .catch(() => {})
          .finally(() => {
            this.instant = false;
          });
        return;
      }
      void this.loop();
    }

    private async loop() {
      try {
        while (this.token && !this.token.cancelled) {
          await this.play();
          await this.wait(2600);
          await this.fadeOut();
          await this.wait(180);
          this.reset();
        }
      } catch (error) {
        if (
          error instanceof Cancelled ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        this.instant = true;
        this.reset();
        try {
          await this.play();
        } catch {
          this.renderInitial();
        } finally {
          this.instant = false;
        }
      }
    }

    private check() {
      if (!this.token || this.token.cancelled) {
        throw new Cancelled();
      }
    }

    private cancelAnimations() {
      for (const animation of this.screen.getAnimations()) {
        animation.cancel();
      }
      for (const animation of this.tab.getAnimations()) {
        animation.cancel();
      }
      this.screen.style.opacity = "";
      this.tab.style.opacity = "";
      this.tab.style.filter = "";
      this.tab.style.transform = "";
    }

    private wait(ms: number) {
      if (this.instant || reduceMotion) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const entry = { timer: 0, reject };
        entry.timer = window.setTimeout(() => {
          this.pendingWaits.delete(entry);
          try {
            this.check();
            resolve();
          } catch (error) {
            reject(error);
          }
        }, ms);
        this.pendingWaits.add(entry);
      });
    }

    private cancelWaits() {
      for (const entry of this.pendingWaits) {
        window.clearTimeout(entry.timer);
        entry.reject(new Cancelled());
      }
      this.pendingWaits.clear();
    }

    private updateSize() {
      this.size.textContent = `Sample output - ${Math.round(this.terminal.clientWidth)}x${Math.round(this.terminal.clientHeight)}`;
    }

    private follow() {
      this.followController.follow();
    }

    private addLine(html: string, className = "") {
      return appendTerminalLine(this.screen, html, className, () =>
        this.follow(),
      );
    }

    private reveal(line: HTMLElement, duration = 420) {
      revealTerminalLine(line, duration, this.instant || reduceMotion);
    }

    private async add(
      html: string,
      {
        className = "",
        pause = 80,
        duration = 420,
      }: { className?: string; pause?: number; duration?: number } = {},
    ) {
      const line = this.addLine(html, className);
      this.reveal(line, duration);
      await this.wait(pause);
      return line;
    }

    private async setTab(label: string) {
      await switchTerminalTab(
        this.tab,
        label,
        this.instant || reduceMotion,
        () => this.check(),
      );
    }

    private async typeCommand(command: string) {
      const line = this.addLine(
        `<span class="terminal-dim">$ </span><span data-typed></span><span class="terminal-cursor" data-cursor></span>`,
      );
      this.reveal(line, 300);
      const typed = line.querySelector<HTMLElement>("[data-typed]");
      const cursor = line.querySelector<HTMLElement>("[data-cursor]");
      if (!typed) return;
      for (const char of command) {
        this.check();
        typed.textContent = `${typed.textContent ?? ""}${char}`;
        await this.wait(char === " " ? 28 : 14);
      }
      await this.wait(180);
      cursor?.remove();
    }

    private reset() {
      this.followController.cancel();
      this.screen.replaceChildren();
      this.screen.style.opacity = "";
      this.screen.scrollTop = 0;
    }

    private renderInitial() {
      this.reset();
      this.addLine(
        `<span class="terminal-dim">$ </span><span>${this.initial}</span><span class="terminal-cursor"></span>`,
      );
    }

    private async fadeOut() {
      const fade = this.screen.animate(
        [
          { opacity: 1, filter: "blur(0px)" },
          { opacity: 0, filter: "blur(4px)" },
        ],
        { duration: 320, easing: "ease-in", fill: "both" },
      );
      await fade.finished;
      this.check();
      this.screen.style.opacity = "0";
      fade.cancel();
    }

    private async play() {
      switch (this.key) {
        case "measure": {
          await this.setTab("report");
          await this.wait(160);
          await this.typeCommand(REPORT);
          await this.wait(420);
          await this.add(
            `<span class="terminal-dim">Shrike report · current state · 9f2c1ab</span>`,
            { pause: 180 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-muted">Dead weight</span>  <span class="terminal-bright">4.8%</span>`,
            { pause: 140 },
          );
          await this.add(
            `<span class="terminal-muted">1,284 removable lines</span> <span class="terminal-dim">/ 26,900 analyzed source lines</span>`,
            { pause: 110 },
          );
          await this.add(
            `<span class="terminal-dim">███████████████████░░░░░░░░░░░░░░░░░░░░░░░░░</span>`,
            { pause: 120 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-muted">1 file · 61 symbols · 4 dependencies (advisory)</span>`,
            { pause: 110 },
          );
          await this.add(
            `<span class="terminal-muted">12 protected</span> <span class="terminal-dim">· 7 diagnostics (2 actionable)</span>`,
            { pause: 110 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-dim">src/features/billing    12 lines   1 symbol   1 file</span>`,
            { pause: 80 },
          );
          await this.add(
            `<span class="terminal-dim">src/features/onboarding 238 lines   6 symbols</span>`,
            { pause: 80 },
          );
          await this.add(
            `<span class="terminal-dim">src/components/legacy   197 lines   4 symbols</span>`,
            { pause: 80 },
          );
          await this.add(
            `<span class="terminal-dim">... 3 more groups (--verbose)</span>`,
            { pause: 100 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(`<span class="terminal-muted">Protected reasons</span>`, {
            pause: 80,
          });
          await this.add(`<span class="terminal-dim">  public-api   7</span>`, {
            pause: 70,
          });
          await this.add(`<span class="terminal-dim">  entry-role  3</span>`, {
            pause: 70,
          });
          await this.add(`<span class="terminal-dim">  test-entry  2</span>`, {
            pause: 100,
          });
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-dim">Next: ${CLEAN_ALL}</span>`,
            { pause: 90 },
          );
          await this.add(
            `<span class="terminal-dim">      ${REPORT_VERBOSE}</span>`,
            { pause: 160 },
          );
          await this.add(
            `<span class="terminal-dim">$ </span><span class="terminal-cursor"></span>`,
            { className: "terminal-prompt", pause: 0 },
          );
          break;
        }

        case "find": {
          await this.setTab("delta");
          await this.wait(160);
          await this.typeCommand(DELTA);
          await this.wait(420);
          await this.add(
            `<span class="terminal-bright">Shrike delta: 14 newly dead symbols in 6 files</span>`,
            { pause: 180 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-muted">src/lib/currency.ts#formatInvoice</span>  <span class="terminal-dim">-12 lines  [removed-import]</span>`,
            { className: "terminal-wide-only", pause: 90 },
          );
          await this.add(
            `<span class="terminal-muted">src/lib/currency.ts#formatCents</span>  <span class="terminal-dim">-6 lines  [indirect]</span>`,
            { className: "terminal-wide-only", pause: 90 },
          );
          await this.add(
            `<span class="terminal-muted">src/features/billing/legacy.tsx#render</span>  <span class="terminal-dim">-48 lines  [removed-jsx]</span>`,
            { className: "terminal-wide-only", pause: 90 },
          );
          await this.add(
            `<span class="terminal-muted">src/components/old-header.tsx</span>  <span class="terminal-dim">(file)</span>`,
            { className: "terminal-wide-only", pause: 90 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-bright">Cascade: 3 symbols, 1 files, 18 lines</span>`,
            { pause: 160 },
          );
          await this.add(
            `<span class="terminal-dim">$ </span><span class="terminal-cursor"></span>`,
            { className: "terminal-prompt", pause: 0 },
          );
          break;
        }

        case "clean": {
          await this.setTab("clean");
          await this.wait(160);
          await this.typeCommand(CLEAN);
          await this.wait(320);
          await this.add(
            `<span class="terminal-dim">Plan 9f2c: 61 symbols, 10 files, 1,284 lines</span>`,
            { pause: 140 },
          );
          await this.add(
            `<span class="terminal-dim">  batch-1: 28 symbols, 4 files, 412 lines</span>`,
            { pause: 80 },
          );
          await this.add(
            `<span class="terminal-dim">  batch-2: 21 symbols, 3 files, 238 lines</span>`,
            { pause: 80 },
          );
          await this.add(
            `<span class="terminal-dim">  batch-3: 12 symbols, 3 files, 197 lines</span>`,
            { pause: 80 },
          );
          await this.add(
            `<span class="terminal-dim">Blocked: 2 items</span>`,
            { pause: 140 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-check">✓</span> <span class="terminal-muted">Verified batch-1: 28 symbols, 4 files.</span>`,
            { pause: 110 },
          );
          await this.add(
            `<span class="terminal-check">✓</span> <span class="terminal-muted">Verified batch-2: 21 symbols, 3 files.</span>`,
            { pause: 110 },
          );
          await this.add(
            `<span class="terminal-muted">Shrike: batch-3 rejected (new-failure); changes reverted.</span>`,
            { className: "terminal-wide-only", pause: 110 },
          );
          await this.add(
            `<span class="terminal-muted">Shrike: rejected 3 symbols from batch-3 (test).</span>`,
            { className: "terminal-wide-only", pause: 110 },
          );
          await this.add(
            `<span class="terminal-check">✓</span> <span class="terminal-muted">Verified 9 of 12 symbols from batch-3.</span>`,
            { pause: 110 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-bright">Shrike: 58 symbols removed on shrike/cleanup.</span>`,
            { pause: 100 },
          );
          await this.add(
            `<span class="terminal-dim">Worktree: .shrike/worktrees/cleanup</span>`,
            { pause: 100 },
          );
          await this.add(
            `<span class="terminal-dim">Receipts: .shrike/receipts/1.json, 2.json (3 batches)</span>`,
            { className: "terminal-wide-only", pause: 100 },
          );
          await this.add(`<span class="terminal-dim">Next:</span>`, { pause: 80 });
          await this.add(
            `<span class="terminal-dim">  ${RECEIPT}</span>`,
            { pause: 80 },
          );
          await this.add(
            `<span class="terminal-dim">  gh pr create --draft --head shrike/cleanup</span>`,
            { className: "terminal-wide-only", pause: 160 },
          );
          await this.add(
            `<span class="terminal-dim">$ </span><span class="terminal-cursor"></span>`,
            { className: "terminal-prompt", pause: 0 },
          );
          break;
        }

        case "prove": {
          await this.setTab("why");
          await this.wait(160);
          await this.typeCommand(
            WHY,
          );
          await this.wait(380);
          await this.add(
            `<span class="terminal-bright">src/lib/currency.ts#formatInvoice</span>`,
            { pause: 100 },
          );
          await this.add(`<span class="terminal-dim">  file: src/lib/currency.ts</span>`, {
            pause: 80,
          });
          await this.add(`<span class="terminal-dim">  kind: function</span>`, {
            pause: 80,
          });
          await this.add(`<span class="terminal-dim">  lines: 12</span>`, {
            pause: 100,
          });
          await this.add(`<span class="terminal-muted">  dead at HEAD</span>`, {
            pause: 120,
          });
          await this.add(
            `<span class="terminal-dim">  proof: no witness from any entry</span>`,
            { pause: 110 },
          );
          await this.add(
            `<span class="terminal-dim">    incoming: src/lib/currency.ts#formatCents</span>`,
            { className: "terminal-wide-only", pause: 140 },
          );
          await this.add("", { className: "terminal-spacer", pause: 20 });
          await this.add(
            `<span class="terminal-dim">  Next: ${CLEAN_ALL}</span>`,
            { pause: 140 },
          );
          await this.wait(700);
          await this.setTab("receipt");
          await this.typeCommand(RECEIPT);
          await this.wait(320);
          await this.add(`<span class="terminal-bright">1 verified</span>`, {
            pause: 120,
          });
          await this.add(
            `<span class="terminal-dim">$ </span><span class="terminal-cursor"></span>`,
            { className: "terminal-prompt", pause: 0 },
          );
          break;
        }

        case "protect": {
          await this.setTab("evidence");
          await this.wait(160);
          await this.typeCommand(EVIDENCE);
          await this.wait(380);
          await this.add(`<span class="terminal-dim">{</span>`, { pause: 70 });
          await this.add(
            `<span class="terminal-muted">  "status": "full",</span>`,
            { pause: 70 },
          );
          await this.add(
            `<span class="terminal-muted">  "joined": 41, "total": 42,</span>`,
            { pause: 70 },
          );
          await this.add(
            `<span class="terminal-muted">  "coverage": 0.976,</span>`,
            { pause: 70 },
          );
          await this.add(
            `<span class="terminal-muted">  "routes": ["/", "/settings", "/api/webhooks"],</span>`,
            { className: "terminal-wide-only", pause: 70 },
          );
          await this.add(
            `<span class="terminal-muted">  "bytes": { "matched": 184320, "shared": 40960 },</span>`,
            { className: "terminal-wide-only", pause: 70 },
          );
          await this.add(
            `<span class="terminal-muted">  "verdicts": [</span>`,
            { pause: 70 },
          );
          await this.add(
            `<span class="terminal-dim">    { "symbol": "…#handler", "verdict": "present" },</span>`,
            { className: "terminal-wide-only", pause: 70 },
          );
          await this.add(
            `<span class="terminal-dim">    { "symbol": "…#serverOnly", "verdict": "server-only" }</span>`,
            { className: "terminal-wide-only", pause: 70 },
          );
          await this.add(`<span class="terminal-muted">  ]</span>`, { pause: 70 });
          await this.add(`<span class="terminal-dim">}</span>`, { pause: 160 });
          await this.add(
            `<span class="terminal-dim">$ </span><span class="terminal-cursor"></span>`,
            { className: "terminal-prompt", pause: 0 },
          );
          break;
        }
      }
    }
  }

  const init = (scrollSection: HTMLElement) => {
    scrollSection.dataset.enhanced = "true";

    const controllers = new Map<string, FeatureTerminalController>();
    for (const terminal of scrollSection.querySelectorAll<HTMLElement>(
      "[data-feature-terminal]",
    )) {
      const key = terminal.dataset.featureTerminal;
      if (!isTerminalKey(key)) continue;
      try {
        controllers.set(key, new FeatureTerminalController(terminal, key));
      } catch {
        // Leave the initial terminal line in place when the chrome is incomplete.
      }
    }

    const revealElements = Array.from(
      scrollSection.querySelectorAll<HTMLElement>("[data-feature-reveal]"),
    );

    const hasObserver = typeof IntersectionObserver !== "undefined";

    if (reduceMotion || !hasObserver) {
      for (const element of revealElements) {
        element.classList.add("is-visible");
      }
    }

    if (!hasObserver) {
      for (const controller of controllers.values()) controller.start();
    } else {
      if (!reduceMotion) {
        const revealObserver = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              entry.target.classList.add("is-visible");
              revealObserver.unobserve(entry.target);
            }
          },
          { threshold: 0.12, rootMargin: "0px 0px -8% 0px" },
        );
        for (const element of revealElements) revealObserver.observe(element);
      }

      const terminalObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const key = (entry.target as HTMLElement).dataset.featureTerminal;
            if (!key) continue;
            const controller = controllers.get(key);
            if (!controller) continue;
            if (entry.isIntersecting) {
              controller.start();
            } else {
              controller.stop();
            }
          }
        },
        { threshold: 0.25 },
      );
      for (const terminal of scrollSection.querySelectorAll<HTMLElement>(
        "[data-feature-terminal]",
      )) {
        terminalObserver.observe(terminal);
      }
    }

    const sections = Array.from(
      scrollSection.querySelectorAll<HTMLElement>("[data-feature-section]"),
    );
    const links = new Map<string, HTMLElement>();
    for (const link of scrollSection.querySelectorAll<HTMLElement>(
      "[data-feature-link]",
    )) {
      const id = link.dataset.featureLink;
      if (id) links.set(id, link);
    }

    let activeId = "";
    const setActive = (id: string) => {
      if (id === activeId) return;
      activeId = id;
      for (const [sectionId, link] of links) {
        if (sectionId === id) {
          link.setAttribute("aria-current", "true");
        } else {
          link.removeAttribute("aria-current");
        }
      }
    };

    const rail = scrollSection.querySelector<HTMLElement>("[data-feature-rail]");

    // Match the colors to the section actually behind the rail, not the
    // scroll-spy anchor, so the transition lands with the visible background.
    const updateRailTheme = () => {
      if (!rail || rail.offsetParent === null) return;
      const probe = rail.getBoundingClientRect().top + 18;
      let theme = "dark";
      for (const section of sections) {
        const rect = section.getBoundingClientRect();
        if (rect.top <= probe && rect.bottom > probe) {
          theme = section.dataset.navTheme === "light" ? "light" : "dark";
          break;
        }
      }
      if (rail.dataset.navTheme !== theme) {
        rail.dataset.navTheme = theme;
      }
    };

    const updateActive = () => {
      if (!sections.length) return;
      const anchor = window.innerHeight * 0.3;
      let current = sections[0].id;
      for (const section of sections) {
        if (section.getBoundingClientRect().top <= anchor) {
          current = section.id;
        }
      }
      setActive(current);
      updateRailTheme();
    };

    let ticking = false;
    const requestUpdate = () => {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(() => {
        updateActive();
        ticking = false;
      });
    };

    window.addEventListener("scroll", requestUpdate, { passive: true });
    window.addEventListener("resize", requestUpdate);
    window.addEventListener("hashchange", requestUpdate);
    setActive(sections[0]?.id ?? "");
    updateActive();
  };

  const scrollSection = document.querySelector<HTMLElement>(
    "[data-feature-scroll]",
  );

  if (scrollSection) {
    try {
      init(scrollSection);
    } catch {
      scrollSection.dataset.enhanced = "true";
      for (const element of scrollSection.querySelectorAll<HTMLElement>(
        "[data-feature-reveal]",
      )) {
        element.classList.add("is-visible");
      }
    }
  }

}
