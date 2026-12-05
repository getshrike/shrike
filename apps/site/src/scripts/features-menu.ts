/** Hover, click, and keyboard behavior for the header Features menu. */
const CLOSE_DELAY = 100;

export const initFeaturesMenu = () => {
  const trigger = document.querySelector<HTMLButtonElement>("[data-features-trigger]");
  const panel = document.querySelector<HTMLElement>("[data-features-panel]");

  if (!trigger || !panel) return;

  const items = Array.from(
    panel.querySelectorAll<HTMLAnchorElement>("[data-features-item]"),
  );
  const previews = Array.from(
    panel.querySelectorAll<HTMLElement>("[data-features-preview]"),
  );
  const highlight = panel.querySelector<HTMLElement>("[data-features-highlight]");

  if (items.length === 0) return;

  let open = false;
  let activeIndex = 0;
  let closeTimer: number | undefined;

  const setActive = (index: number) => {
    const next = Math.max(0, Math.min(items.length - 1, index));
    activeIndex = next;

    items.forEach((item, itemIndex) => {
      item.dataset.active = String(itemIndex === next);
    });
    previews.forEach((preview, previewIndex) => {
      preview.dataset.active = String(previewIndex === next);
    });

    if (!highlight) return;
    const item = items[next];
    highlight.style.height = `${item.offsetHeight}px`;
    highlight.style.transform = `translateY(${item.offsetTop}px)`;
  };

  const setOpen = (next: boolean) => {
    if (next === open) return;

    if (!next && panel.contains(document.activeElement)) {
      trigger.focus({ preventScroll: true });
    }

    open = next;
    trigger.setAttribute("aria-expanded", String(next));
    panel.dataset.state = next ? "open" : "closed";
    panel.setAttribute("aria-hidden", String(!next));

    if (next) {
      panel.removeAttribute("inert");
      setActive(activeIndex);
    } else {
      panel.setAttribute("inert", "");
    }
  };

  const clearClose = () => {
    if (closeTimer === undefined) return;
    window.clearTimeout(closeTimer);
    closeTimer = undefined;
  };

  const scheduleClose = () => {
    clearClose();
    if (!open) return;

    closeTimer = window.setTimeout(() => {
      closeTimer = undefined;
      if (!panel.contains(document.activeElement)) setOpen(false);
    }, CLOSE_DELAY);
  };

  trigger.addEventListener("mouseenter", () => {
    clearClose();
    setOpen(true);
  });
  trigger.addEventListener("mouseleave", scheduleClose);
  panel.addEventListener("mouseenter", clearClose);
  panel.addEventListener("mouseleave", scheduleClose);

  trigger.addEventListener("click", (event) => {
    clearClose();
    // A pointer click after hover has already opened the panel keeps it open;
    // keyboard and assistive-technology activation toggles it.
    if (open && event.detail > 0) return;
    setOpen(!open);
  });

  items.forEach((item, index) => {
    item.addEventListener("mouseenter", () => setActive(index));
    item.addEventListener("focus", () => setActive(index));
  });

  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      (trigger.contains(next) || panel.contains(next))
    ) {
      return;
    }
    setOpen(false);
  };
  trigger.addEventListener("focusout", onFocusOut);
  panel.addEventListener("focusout", onFocusOut);

  trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      items[activeIndex]?.focus();
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
    }
  });

  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      trigger.focus({ preventScroll: true });
      return;
    }

    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();

    const current = items.indexOf(document.activeElement as HTMLAnchorElement);
    let next = current;

    if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = items.length - 1;
    } else if (event.key === "ArrowDown") {
      next = current < 0 ? 0 : (current + 1) % items.length;
    } else if (event.key === "ArrowUp") {
      next = current <= 0 ? items.length - 1 : current - 1;
    }

    setActive(next);
    items[next]?.focus();
  });

  document.addEventListener("pointerdown", (event) => {
    if (!open) return;
    const target = event.target;
    if (
      target instanceof Node &&
      (trigger.contains(target) || panel.contains(target))
    ) {
      return;
    }
    setOpen(false);
  });

  const desktop = window.matchMedia("(min-width: 1000px)");
  desktop.addEventListener("change", (event) => {
    if (!event.matches) setOpen(false);
  });

  window.addEventListener(
    "resize",
    () => {
      if (open) setActive(activeIndex);
    },
    { passive: true },
  );

  setActive(0);
};
