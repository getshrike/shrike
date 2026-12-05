/** Theme probing and mobile menu behavior for the site header. */
export const initSiteHeader = () => {
  const header = document.querySelector<HTMLElement>("[data-site-header]");

  if (header) {
    const surfaces = Array.from(
      document.querySelectorAll<HTMLElement>("[data-header-surface]"),
    );

    const update = () => {
      const probe = header.getBoundingClientRect().bottom;
      let theme = "light";
      for (const surface of surfaces) {
        const rect = surface.getBoundingClientRect();
        if (rect.top <= probe && rect.bottom > probe) {
          theme = surface.dataset.headerSurface === "dark" ? "dark" : "light";
          break;
        }
      }
      if (header.dataset.headerTheme !== theme) {
        header.dataset.headerTheme = theme;
      }
    };

    let ticking = false;
    const requestUpdate = () => {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(() => {
        update();
        ticking = false;
      });
    };

    window.addEventListener("scroll", requestUpdate, { passive: true });
    window.addEventListener("resize", requestUpdate);
    update();
  }

  const toggle = document.querySelector<HTMLButtonElement>("[data-mobile-nav-toggle]");
  const layer = document.querySelector<HTMLElement>("[data-mobile-nav]");
  const backdrop = layer?.querySelector<HTMLElement>("[data-mobile-nav-backdrop]");
  const links = layer?.querySelectorAll<HTMLAnchorElement>("[data-mobile-nav-link]");
  const featuresToggle = layer?.querySelector<HTMLButtonElement>(
    "[data-mobile-features-toggle]",
  );
  const featuresPanel = layer?.querySelector<HTMLElement>(
    "[data-mobile-features-panel]",
  );

  if (toggle && layer) {
    let closeTimer: number | undefined;
    let previousOverflow = "";

    const setFeaturesOpen = (open: boolean) => {
      if (!featuresToggle || !featuresPanel) return;
      featuresToggle.setAttribute("aria-expanded", String(open));
      featuresPanel.hidden = !open;
    };

    const setOpen = (open: boolean) => {
      window.clearTimeout(closeTimer);
      const expanded = String(open);
      toggle.setAttribute("aria-expanded", expanded);
      toggle.setAttribute("aria-label", open ? "Close mobile menu" : "Open mobile menu");
      layer.setAttribute("aria-hidden", String(!open));
      layer.dataset.state = open ? "open" : "closing";

      if (open) {
        layer.classList.remove("hidden");
        previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
      } else {
        setFeaturesOpen(false);
        document.body.style.overflow = previousOverflow;
        closeTimer = window.setTimeout(() => {
          layer.dataset.state = "closed";
          layer.classList.add("hidden");
        }, 220);
      }
    };

    toggle.addEventListener("click", () => {
      setOpen(toggle.getAttribute("aria-expanded") !== "true");
    });
    featuresToggle?.addEventListener("click", () => {
      setFeaturesOpen(featuresToggle.getAttribute("aria-expanded") !== "true");
    });
    backdrop?.addEventListener("click", () => setOpen(false));
    links?.forEach((link) => link.addEventListener("click", () => setOpen(false)));
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && toggle.getAttribute("aria-expanded") === "true") {
        setOpen(false);
      }
    });
  }
};
