import { copyToClipboard, createFeedback } from "./clipboard";

/** Tab selection and copy feedback for both install widget variants. */
export const initInstallWidgets = () => {
  for (const widget of document.querySelectorAll<HTMLElement>("[data-install-widget]")) {
    const hero = widget.dataset.installVariant === "hero";
    const commandText = widget.querySelector<HTMLElement>("[data-install-command-text]");
    const prompt = widget.querySelector<HTMLElement>("[data-install-prompt]");
    const copyButton = widget.querySelector<HTMLButtonElement>("[data-install-copy]");
    const copyIcon = widget.querySelector<HTMLElement>("[data-install-copy-icon]");
    const checkIcon = widget.querySelector<HTMLElement>("[data-install-check-icon]");
    const status = widget.querySelector<HTMLElement>("[data-install-status]");
    const tabs = Array.from(
      widget.querySelectorAll<HTMLButtonElement>("[data-install-tab]"),
    );

    let command = commandText?.textContent?.trim() ?? "";

    const selectTab = (tab: HTMLButtonElement) => {
      for (const candidate of tabs) {
        const selected = candidate === tab;
        candidate.setAttribute("aria-selected", String(selected));
        if (hero) {
          candidate.classList.toggle("bg-neutral-900", selected);
          candidate.classList.toggle("text-white", selected);
          candidate.classList.toggle("text-neutral-500", !selected);
          candidate.classList.toggle("hover:text-neutral-800", !selected);
        } else {
          candidate.tabIndex = selected ? 0 : -1;
        }
      }

      command = tab.dataset.command ?? command;
      if (commandText) commandText.textContent = command;
      if (!hero && prompt) prompt.textContent = tab.dataset.prompt ?? "$ ";
    };

    for (const tab of tabs) {
      tab.addEventListener("click", () => selectTab(tab));
      if (hero) continue;
      tab.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const index = tabs.indexOf(tab);
        const next =
          tabs[
            (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) %
              tabs.length
          ];
        if (!next) return;
        selectTab(next);
        next.focus();
      });
    }

    if (!copyButton) continue;
    const flash = createFeedback(
      () => {
        copyIcon?.classList.add("hidden");
        checkIcon?.classList.remove("hidden");
        if (status) status.textContent = "Copied to clipboard";
      },
      () => {
        copyIcon?.classList.remove("hidden");
        checkIcon?.classList.add("hidden");
        if (status) status.textContent = "";
      },
    );

    copyButton.addEventListener("click", async () => {
      if (await copyToClipboard(command)) flash();
    });
  }
};
