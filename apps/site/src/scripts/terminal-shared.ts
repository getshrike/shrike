/**
 * Shared terminal mechanics. Both playback engines call these with their own
 * screen, tab, and skip conditions; no playback schedule lives here.
 */
export function createTerminalFollow(screen: HTMLElement) {
  let frame = 0;

  const follow = () => {
    window.cancelAnimationFrame(frame);
    const step = () => {
      const max = screen.scrollHeight - screen.clientHeight;
      const diff = max - screen.scrollTop;
      if (diff > 0.5) {
        screen.scrollTop += Math.max(0.5, diff * 0.12);
        frame = window.requestAnimationFrame(step);
      }
    };
    frame = window.requestAnimationFrame(step);
  };

  return { follow, cancel: () => window.cancelAnimationFrame(frame) };
}

export function revealTerminalLine(
  line: HTMLElement,
  duration: number,
  skip: boolean,
) {
  if (skip) return;
  line.animate(
    [
      { opacity: 0, filter: "blur(6px)", transform: "translateY(8px)" },
      { opacity: 1, filter: "blur(0px)", transform: "translateY(0)" },
    ],
    {
      duration,
      easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      fill: "both",
    },
  );
}

export function appendTerminalLine(
  screen: HTMLElement,
  html: string,
  className: string,
  follow: () => void,
) {
  const line = document.createElement("div");
  line.className = `terminal-line ${className}`.trim();
  line.innerHTML = html;
  screen.append(line);
  follow();
  return line;
}

export async function switchTerminalTab(
  tab: HTMLElement,
  label: string,
  skip: boolean,
  check?: () => void,
) {
  if (tab.textContent === label) return;
  if (skip) {
    tab.textContent = label;
    return;
  }
  await tab.animate(
    [
      { opacity: 1, filter: "blur(0px)", transform: "translateY(0)" },
      { opacity: 0, filter: "blur(4px)", transform: "translateY(-3px)" },
    ],
    { duration: 140, easing: "ease-out", fill: "both" },
  ).finished;
  check?.();
  tab.textContent = label;
  await tab.animate(
    [
      { opacity: 0, filter: "blur(4px)", transform: "translateY(3px)" },
      { opacity: 1, filter: "blur(0px)", transform: "translateY(0)" },
    ],
    {
      duration: 220,
      easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      fill: "both",
    },
  ).finished;
  check?.();
}
