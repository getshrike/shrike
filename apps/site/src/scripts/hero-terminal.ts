import { CLEAN, DELTA, PLAN, RECEIPT, REPORT, VERIFY } from "./terminal-commands";
import {
  appendTerminalLine,
  createTerminalFollow,
  revealTerminalLine,
  switchTerminalTab,
} from "./terminal-shared";

export function initHeroTerminal() {

  const terminal = document.querySelector<HTMLElement>("[data-terminal]");
  const shell = document.querySelector<HTMLElement>("[data-terminal-shell]");

  if (terminal && shell) {
    const screen = terminal.querySelector<HTMLElement>(
      "[data-terminal-screen]",
    );
    const tab = terminal.querySelector<HTMLElement>("[data-terminal-tab]");
    const size = terminal.querySelector<HTMLElement>("[data-terminal-size]");
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;

    if (screen && tab) {
      const wait = (ms: number) =>
        new Promise<void>((resolve) => window.setTimeout(resolve, ms));

      const updateSize = () => {
        if (!size) return;
        size.textContent = `Terminal - ${Math.round(terminal.clientWidth)}x${Math.round(terminal.clientHeight)}`;
      };
      updateSize();
      if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(updateSize).observe(terminal);
      }

      const { follow } = createTerminalFollow(screen);

      const addLine = (html: string, className = "") =>
        appendTerminalLine(screen, html, className, follow);

      const reveal = (line: HTMLElement, duration = 420) =>
        revealTerminalLine(line, duration, reduceMotion);

      const add = async (
        html: string,
        {
          className = "",
          pause = 80,
          duration = 420,
        }: { className?: string; pause?: number; duration?: number } = {},
      ) => {
        const line = addLine(html, className);
        reveal(line, duration);
        await wait(pause);
        return line;
      };

      const setTab = (label: string) =>
        switchTerminalTab(tab, label, reduceMotion);

      const typeCommand = async (command: string) => {
        const line = addLine(
          `<span class="terminal-dim">$ </span><span data-typed></span><span class="terminal-cursor" data-cursor></span>`,
        );
        reveal(line, 300);
        const typed = line.querySelector<HTMLElement>("[data-typed]");
        const cursor = line.querySelector<HTMLElement>("[data-cursor]");
        if (!typed) return;
        for (const char of command) {
          typed.textContent = `${typed.textContent ?? ""}${char}`;
          await wait(char === " " ? 34 : 18);
        }
        await wait(180);
        cursor?.remove();
      };

      const renderStatic = async () => {
        screen.replaceChildren();
        screen.style.opacity = "";
        screen.scrollTop = 0;
        await setTab("report");
        const lines = [
          "$ ${REPORT}",
          "Shrike report · current state · 9f2c1ab",
          "Dead weight  4.8%",
          "1,284 removable lines / 26,900 analyzed source lines",
          "1 file · 61 symbols · 4 dependencies (advisory)",
          "$ ${DELTA}",
          "Shrike delta: 14 newly dead symbols in 6 files",
          "Cascade: 3 symbols, 1 files, 18 lines",
          "$ ${PLAN}",
          "Plan 9f2c: 61 symbols, 10 files, 1,284 lines",
          "$ ${CLEAN}",
          "Verified batch-1: 28 symbols, 4 files.",
          "Shrike: 58 symbols removed on shrike/cleanup.",
          "$ ${RECEIPT}",
          "1 verified",
        ];
        for (const line of lines) {
          addLine(`<span class="terminal-dim">${line}</span>`);
        }
        follow();
      };

      const play = async () => {
        screen.replaceChildren();
        screen.scrollTop = 0;
        await setTab("~");
        await wait(160);

        // 1. Report the dead weight.
        await typeCommand(REPORT);
        await wait(260);
        await setTab("report");
        await add(
          `<span class="terminal-dim">Shrike report · current state · 9f2c1ab</span>`,
          { pause: 100 },
        );
        await add("", { className: "terminal-spacer", pause: 20 });
        await add(
          `<span class="terminal-muted">Dead weight</span>  <span class="terminal-bright">4.8%</span>`,
          { pause: 90 },
        );
        await add(
          `<span class="terminal-muted">1,284 removable lines</span> <span class="terminal-dim">/ 26,900 analyzed source lines</span>`,
          { pause: 80 },
        );
        await add(
          `<span class="terminal-dim">███████████████████░░░░░░░░░░░░░░░░░░░░░░░░░</span>`,
          { pause: 80 },
        );
        await add("", { className: "terminal-spacer", pause: 20 });
        await add(
          `<span class="terminal-muted">1 file · 61 symbols · 4 dependencies (advisory)</span>`,
          { pause: 80 },
        );
        await add(
          `<span class="terminal-muted">12 protected</span> <span class="terminal-dim">· 7 diagnostics (2 actionable)</span>`,
          { pause: 80 },
        );
        await add("", { className: "terminal-spacer", pause: 20 });
        await add(
          `<span class="terminal-dim">src/features/billing    12 lines   1 symbol   1 file</span>`,
          { pause: 60 },
        );
        await add(
          `<span class="terminal-dim">src/features/onboarding 238 lines   6 symbols</span>`,
          { pause: 60 },
        );
        await add(
          `<span class="terminal-dim">src/components/legacy   197 lines   4 symbols</span>`,
          { pause: 60 },
        );
        await add(`<span class="terminal-dim">... 3 more groups (--verbose)</span>`, {
          pause: 80,
        });
        await add("", { className: "terminal-spacer", pause: 20 });
        await add(`<span class="terminal-muted">Protected reasons</span>`, {
          pause: 60,
        });
        await add(`<span class="terminal-dim">  public-api   7</span>`, {
          pause: 60,
        });
        await add(`<span class="terminal-dim">  entry-role  3</span>`, {
          pause: 60,
        });
        await add(`<span class="terminal-dim">  test-entry  2</span>`, {
          pause: 80,
        });
        await add("", { className: "terminal-spacer", pause: 20 });
        await add(
          `<span class="terminal-dim">Next: ${DELTA}</span>`,
          { pause: 120 },
        );
        await wait(650);

        // 2. See what the change orphaned.
        await setTab("delta");
        await typeCommand(DELTA);
        await wait(240);
        await add(
          `<span class="terminal-bright">Shrike delta: 14 newly dead symbols in 6 files</span>`,
          { pause: 100 },
        );
        await add("", { className: "terminal-spacer", pause: 20 });
        await add(
          `<span class="terminal-muted">src/lib/currency.ts#formatInvoice</span>  <span class="terminal-dim">-12 lines  [removed-import]</span>`,
          { className: "terminal-wide-only", pause: 60 },
        );
        await add(
          `<span class="terminal-muted">src/lib/currency.ts#formatCents</span>  <span class="terminal-dim">-6 lines  [indirect]</span>`,
          { className: "terminal-wide-only", pause: 60 },
        );
        await add(
          `<span class="terminal-muted">src/features/billing/legacy.tsx#render</span>  <span class="terminal-dim">-48 lines  [removed-jsx]</span>`,
          { className: "terminal-wide-only", pause: 60 },
        );
        await add(
          `<span class="terminal-muted">src/components/old-header.tsx</span>  <span class="terminal-dim">(file)</span>`,
          { className: "terminal-wide-only", pause: 60 },
        );
        await add("", { className: "terminal-spacer", pause: 20 });
        await add(
          `<span class="terminal-bright">Cascade: 3 symbols, 1 files, 18 lines</span>`,
          { pause: 140 },
        );
        await wait(650);

        // 3. Plan the batches.
        await setTab("plan");
        await typeCommand(PLAN);
        await wait(220);
        await add(
          `<span class="terminal-dim">Plan 9f2c: 61 symbols, 10 files, 1,284 lines</span>`,
          { pause: 90 },
        );
        await add(
          `<span class="terminal-dim">  batch-1: 28 symbols, 4 files, 412 lines</span>`,
          { pause: 60 },
        );
        await add(
          `<span class="terminal-dim">  batch-2: 21 symbols, 3 files, 238 lines</span>`,
          { pause: 60 },
        );
        await add(
          `<span class="terminal-dim">  batch-3: 12 symbols, 3 files, 197 lines</span>`,
          { pause: 60 },
        );
        await add(`<span class="terminal-dim">Blocked: 2 items</span>`, {
          pause: 140,
        });
        await wait(650);

        // 4. Apply and verify.
        await setTab("clean");
        await typeCommand(CLEAN);
        await wait(240);
        await add(
          `<span class="terminal-check">✓</span> <span class="terminal-muted">Verified batch-1: 28 symbols, 4 files.</span>`,
          { pause: 90 },
        );
        await add(
          `<span class="terminal-check">✓</span> <span class="terminal-muted">Verified batch-2: 21 symbols, 3 files.</span>`,
          { pause: 90 },
        );
        await add(
          `<span class="terminal-muted">Shrike: batch-3 rejected (new-failure); changes reverted.</span>`,
          { className: "terminal-wide-only", pause: 90 },
        );
        await add(
          `<span class="terminal-muted">Shrike: rejected 3 symbols from batch-3 (test).</span>`,
          { className: "terminal-wide-only", pause: 90 },
        );
        await add(
          `<span class="terminal-check">✓</span> <span class="terminal-muted">Verified 9 of 12 symbols from batch-3.</span>`,
          { pause: 90 },
        );
        await add("", { className: "terminal-spacer", pause: 20 });
        await add(
          `<span class="terminal-bright">Shrike: 58 symbols removed on shrike/cleanup.</span>`,
          { pause: 90 },
        );
        await add(
          `<span class="terminal-dim">Receipts: .shrike/receipts/1.json, 2.json (3 batches)</span>`,
          { className: "terminal-wide-only", pause: 90 },
        );
        await add(`<span class="terminal-dim">Next:</span>`, { pause: 60 });
        await add(
          `<span class="terminal-dim">  ${RECEIPT}</span>`,
          { pause: 60 },
        );
        await add(
          `<span class="terminal-dim">  gh pr create --draft --head shrike/cleanup</span>`,
          { className: "terminal-wide-only", pause: 120 },
        );
        await wait(650);

        // 5. Re-check the plan and inspect the receipt.
        await setTab("verify");
        await typeCommand(VERIFY);
        await wait(220);
        await add(
          `<span class="terminal-check">✓</span> <span class="terminal-muted">Verified batch-1: 28 symbols, 4 files.</span>`,
          { pause: 80 },
        );
        await add(
          `<span class="terminal-check">✓</span> <span class="terminal-muted">Verified batch-2: 21 symbols, 3 files.</span>`,
          { pause: 80 },
        );
        await add(
          `<span class="terminal-muted">Shrike: re-verification verified; 3 receipts.</span>`,
          { pause: 140 },
        );
        await setTab("receipt");
        await typeCommand(RECEIPT);
        await wait(220);
        await add(`<span class="terminal-bright">1 verified</span>`, {
          pause: 120,
        });
        const success = addLine(
          `<div class="terminal-success"><span class="terminal-success-mark">✓</span><span class="terminal-success-copy"><span class="terminal-bright">Verified cleanup</span><span class="terminal-dim">58 symbols · 3 batches · receipt 1</span></span></div>`,
          "terminal-card",
        );
        reveal(success, 520);
        addLine(
          `<span class="terminal-dim">$ </span><span class="terminal-cursor"></span>`,
          "terminal-prompt",
        );
        await wait(2600);

        const fade = screen.animate(
          [
            { opacity: 1, filter: "blur(0px)" },
            { opacity: 0, filter: "blur(4px)" },
          ],
          { duration: 340, easing: "ease-in", fill: "both" },
        );
        await fade.finished;
        screen.style.opacity = "0";
        fade.cancel();
        await wait(180);
        screen.style.opacity = "";
      };

      const loop = async () => {
        try {
          while (true) {
            await play();
          }
        } catch {
          await renderStatic();
        }
      };

      let started = false;
      const start = () => {
        if (started) return;
        started = true;
        if (reduceMotion) {
          void renderStatic();
        } else {
          void loop();
        }
      };

      if (reduceMotion) {
        start();
      } else if (typeof IntersectionObserver !== "undefined") {
        const observer = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
              observer.disconnect();
              window.setTimeout(start, 650);
            }
          },
          { threshold: 0.2 },
        );
        observer.observe(shell);
      } else {
        window.setTimeout(start, 650);
      }
    }
  }

}
