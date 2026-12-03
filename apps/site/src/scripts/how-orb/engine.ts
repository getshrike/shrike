import { stepFluid } from "./fluid";
import { FLUID_STEP } from "./shaders";
import { createOrb, renderSize } from "./orb";
import {
  drawFluid,
  drawInitial,
  drawPattern,
  renderPattern,
  renderStatic,
  resetFluid,
} from "./renderer";
import type { Orb } from "./types";

/*
 * The orb is a real 2D liquid, not a texture distortion. A stable-fluids
 * step advects a velocity field, injects the pointer's drag, projects the
 * field to remove divergence, and advects a dye texture that holds the
 * silver FBM pattern. The pattern is re-injected slowly, so the liquid
 * keeps flowing when the pointer is still. Lighting comes from the dye's
 * own luminance gradient, so highlights follow the moving liquid.
 *
 * A static silver gradient sampled through animated FBM UVs supplies the
 * dye source. The square uses a planar chrome shear, the circle a sphere
 * warp, and the triangle a prism fan. A 1024px source texture, mipmaps, and
 * a DPR-aware canvas keep the silver smooth at display size.
 */

const orbs: Orb[] = [];
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let frameId = 0;

const frame = (now: number) => {
  frameId = 0;
  let active = false;

  for (const orb of orbs) {
    if (!orb.visible || orb.lost) continue;
    active = true;
    const delta = orb.last ? Math.min((now - orb.last) / 1000, 0.05) : 1 / 60;
    orb.last = now;

    const rate = orb.hoverTarget > orb.hover ? 9 : 6;
    orb.hover +=
      (orb.hoverTarget - orb.hover) * (1 - Math.exp(-delta * rate));

    // A critically damped spring leans the surface toward the pointer.
    const targetX = orb.pointerInside ? orb.pointerX * 2 - 1 : 0;
    const targetY = orb.pointerInside ? orb.pointerY * 2 - 1 : 0;
    const stiffness = 36;
    const damping = 2 * Math.sqrt(stiffness) * 0.95;
    orb.tiltVX +=
      ((targetX - orb.tiltX) * stiffness - orb.tiltVX * damping) * delta;
    orb.tiltVY +=
      ((targetY - orb.tiltY) * stiffness - orb.tiltVY * damping) * delta;
    orb.tiltX += orb.tiltVX * delta;
    orb.tiltY += orb.tiltVY * delta;

    const seconds = orb.seed + (now - orb.start) / 1000;
    if (orb.fluid) {
      // The source pattern drifts slowly and is blended into the dye at
      // 0.15% per frame, so refreshing it at 10 Hz while the liquid, grain,
      // and tilt still run every frame is visually the same flow for a
      // third of the fragment work. Keep full rate while the pointer is in.
      const patternInterval =
        orb.pointerInside || orb.hoverTarget > 0 ? 0 : 1000 / 10;
      if (now - orb.fluid.lastPattern >= patternInterval) {
        renderPattern(orb, seconds);
      }
      // Fixed-step substepping keeps the liquid moving at real time even
      // when the page drops frames; a single clamped step would make the
      // stir sluggish on slow devices.
      orb.fluid.accumulator += delta;
      let steps = 0;
      while (orb.fluid.accumulator >= FLUID_STEP && steps < 6) {
        stepFluid(orb, FLUID_STEP, seconds);
        orb.fluid.accumulator -= FLUID_STEP;
        steps++;
      }
      drawFluid(orb, seconds);
    } else {
      drawPattern(orb, seconds);
    }
  }

  if (active) frameId = window.requestAnimationFrame(frame);
};

const start = () => {
  if (frameId || reduceMotion.matches) return;
  frameId = window.requestAnimationFrame(frame);
};

const stop = () => {
  if (!frameId) return;
  window.cancelAnimationFrame(frameId);
  frameId = 0;
};

let initialized = false;

const init = () => {
  if (initialized) return;
  initialized = true;

  const pending = Array.from(
    document.querySelectorAll<HTMLCanvasElement>("[data-how-orb-canvas]"),
  );

  const attachInteractions = (orb: Orb) => {
    const wrapper = orb.canvas.closest<HTMLElement>("[data-how-orb]");
    if (!wrapper) return;

    const updatePointer = (event: PointerEvent) => {
      const rect = wrapper.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const nx = (event.clientX - rect.left) / rect.width;
      const ny = 1 - (event.clientY - rect.top) / rect.height;

      // The pointer's screen delta becomes a velocity impulse in the fluid.
      // The dye is carried by that velocity; it is not a UV offset.
      if (orb.fluid && orb.pointerReady) {
        const dx = nx - orb.pointerX;
        const dy = ny - orb.pointerY;
        let fx = orb.fluid.forceX + dx * 100;
        let fy = orb.fluid.forceY + dy * 100;
        const magnitude = Math.hypot(fx, fy);
        if (magnitude > 5) {
          fx *= 5 / magnitude;
          fy *= 5 / magnitude;
        }
        orb.fluid.forceX = fx;
        orb.fluid.forceY = fy;
        orb.fluid.forcePointX = nx;
        orb.fluid.forcePointY = ny;
        orb.fluid.idle = 0;
      }

      orb.pointerX = nx;
      orb.pointerY = ny;
      orb.pointerReady = true;
      orb.pointerInside = true;
    };

    const enter = (event: PointerEvent) => {
      if (reduceMotion.matches) return;
      updatePointer(event);
      orb.hoverTarget = 1;
      start();
    };

    const leave = (event: PointerEvent) => {
      // Ignore a synthesized leave if hit testing still resolves inside the
      // orb, but honor it at the clipped corners of the circle and triangle.
      const target = document.elementFromPoint(event.clientX, event.clientY);
      if (target && wrapper.contains(target)) return;
      orb.hoverTarget = 0;
      orb.pointerInside = false;
      orb.pointerReady = false;
    };

    const down = (event: PointerEvent) => {
      if (reduceMotion.matches) return;
      updatePointer(event);
      if (orb.fluid) {
        orb.fluid.splatX = orb.pointerX;
        orb.fluid.splatY = orb.pointerY;
        orb.fluid.splatStrength = 1.4;
        orb.fluid.idle = 0;
      }
      orb.hoverTarget = 1;
      start();
    };

    wrapper.addEventListener("pointerenter", enter);
    wrapper.addEventListener("pointermove", enter);
    wrapper.addEventListener("pointerleave", leave);
    wrapper.addEventListener("pointerdown", down);
    wrapper.addEventListener("pointercancel", () => {
      orb.hoverTarget = 0;
      orb.pointerInside = false;
      orb.pointerReady = false;
    });
  };

  const finish = () => {
    const resetInteraction = () => {
      for (const orb of orbs) {
        orb.hoverTarget = 0;
        orb.pointerInside = false;
        orb.pointerReady = false;
        if (orb.fluid) {
          orb.fluid.forceX = 0;
          orb.fluid.forceY = 0;
          orb.fluid.splatStrength = 0;
        }
      }
    };

    // Drop the interaction state when the page loses focus so the liquid
    // does not resume from a stale pointer position.
    window.addEventListener("blur", resetInteraction);

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return;
      resetInteraction();
      for (const orb of orbs) resetFluid(orb);
    });

    if (typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const canvas = (entry.target as HTMLElement).querySelector<
              HTMLCanvasElement
            >("[data-how-orb-canvas]");
            const orb = orbs.find((candidate) => candidate.canvas === canvas);
            if (!orb) continue;
            orb.visible = entry.isIntersecting;
            if (!entry.isIntersecting) {
              orb.hover = 0;
              orb.hoverTarget = 0;
              orb.pointerInside = false;
              orb.pointerReady = false;
              orb.tiltX = 0;
              orb.tiltY = 0;
              orb.tiltVX = 0;
              orb.tiltVY = 0;
              resetFluid(orb);
            }
          }
          if (orbs.some((orb) => orb.visible)) start();
          else stop();
        },
        { threshold: 0.01 },
      );

      for (const orb of orbs) {
        const wrapper = orb.canvas.closest("[data-how-orb]");
        if (wrapper) observer.observe(wrapper);
      }
    } else {
      for (const orb of orbs) orb.visible = true;
    }

    // The static frame above is already drawn; start() is a no-op while the
    // reduced-motion preference is set.
    start();

    reduceMotion.addEventListener("change", (event) => {
      if (event.matches) {
        stop();
        for (const orb of orbs) {
          orb.hover = 0;
          orb.hoverTarget = 0;
          orb.pointerInside = false;
          orb.pointerReady = false;
          orb.tiltX = 0;
          orb.tiltY = 0;
          orb.tiltVX = 0;
          orb.tiltVY = 0;
          renderStatic(orb);
        }
      } else if (orbs.some((orb) => orb.visible)) {
        start();
      }
    });

    // Keep the render resolution matched to the orb's CSS size on breakpoints
    // and orientation changes.
    if (typeof ResizeObserver !== "undefined") {
      const resizeObserver = new ResizeObserver(() => {
        for (const orb of orbs) {
          const size = renderSize(orb.canvas);
          if (size === orb.canvas.width) continue;
          orb.canvas.width = size;
          orb.canvas.height = size;
          orb.gl.viewport(0, 0, size, size);
          const seconds =
            reduceMotion.matches || !orb.visible
              ? orb.seed
              : orb.seed + (performance.now() - orb.start) / 1000;
          if (orb.fluid) drawFluid(orb, seconds);
          else drawPattern(orb, seconds);
        }
      });

      for (const orb of orbs) {
        const wrapper = orb.canvas.closest("[data-how-orb]");
        if (wrapper) resizeObserver.observe(wrapper);
      }
    }
  };

  // One context and source texture per frame, not three in a single task.
  // The static fallback keeps each card painted while the others initialize.
  const createNext = () => {
    const canvas = pending.shift();
    if (!canvas) {
      finish();
      return;
    }
    const orb = createOrb(canvas);
    if (!orb) {
      canvas.remove();
    } else {
      drawInitial(orb, orb.seed);
      orbs.push(orb);
      attachInteractions(orb);
    }
    window.requestAnimationFrame(createNext);
  };

  createNext();
};

export const initHowOrbs = () => {
  const canvases = Array.from(
    document.querySelectorAll<HTMLCanvasElement>("[data-how-orb-canvas]"),
  );

  // The orbs sit below the fold and each one builds a WebGL context, a
  // 1024px texture, and a fluid solver. Defer that work until the cards are
  // close to the viewport so the hero stays cheap to render; the CSS fallback
  // is already painted underneath each canvas.
  if (typeof IntersectionObserver !== "undefined" && canvases.length) {
    const lazyObserver = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        lazyObserver.disconnect();
        init();
      },
      { rootMargin: "400px 0px" },
    );
    for (const canvas of canvases) {
      const wrapper = canvas.closest("[data-how-orb]");
      if (wrapper) lazyObserver.observe(wrapper);
    }
  } else {
    init();
  }
};
