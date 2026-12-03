/** Animated FAQ disclosure used by the dead code guide. */
export const initFaq = () => {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  for (const item of document.querySelectorAll<HTMLDetailsElement>("[data-faq-item]")) {
    const answer = item.querySelector<HTMLElement>("[data-faq-answer]");
    const summary = item.querySelector<HTMLElement>("summary");
    if (!answer || !summary) continue;

    let isOpen = item.open;
    let animation: Animation | null = null;

    const animateTo = (from: number, to: number, onDone?: () => void) => {
      animation?.cancel();
      if (reduceMotion.matches) {
        onDone?.();
        return;
      }
      answer.style.height = `${from}px`;
      animation = answer.animate(
        [
          { height: `${from}px`, opacity: from === 0 ? 0 : 1 },
          { height: `${to}px`, opacity: to === 0 ? 0 : 1 },
        ],
        {
          duration: 260,
          easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
          fill: "both",
        },
      );
      void animation.finished
        .then(() => {
          answer.style.height = "";
          animation?.cancel();
          onDone?.();
        })
        .catch(() => {});
    };

    summary.addEventListener("click", (event) => {
      if (reduceMotion.matches) return;
      event.preventDefault();
      isOpen = !isOpen;
      if (isOpen) {
        item.open = true;
        animateTo(0, answer.scrollHeight);
      } else {
        animateTo(answer.scrollHeight, 0, () => {
          item.open = false;
        });
      }
    });
  }
};
