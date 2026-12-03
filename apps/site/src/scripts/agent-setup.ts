import { copyToClipboard, createFeedback } from "./clipboard";

/** Copies the agent setup prompt and briefly confirms the copy. */
export const initAgentSetup = () => {
  const button = document.querySelector<HTMLButtonElement>("[data-agent-setup]");
  if (!button) return;

  const label = button.querySelector<HTMLElement>("[data-agent-setup-label]");
  const check = button.querySelector<HTMLElement>("[data-agent-setup-check]");
  const idleLabel = button.dataset.label ?? "Setup with agent";

  const flash = createFeedback(
    () => {
      if (label) label.textContent = "Prompt copied";
      check?.classList.remove("hidden");
    },
    () => {
      if (label) label.textContent = idleLabel;
      check?.classList.add("hidden");
    },
  );

  button.addEventListener("click", async () => {
    if (await copyToClipboard(button.dataset.prompt ?? "")) flash();
  });
};
