import { createFluid } from "./fluid";
import { link } from "./gl";
import { createPatternTexture } from "./pattern";
import { PATTERN_FRAGMENT_SHADER, VERTEX_SHADER } from "./shaders";
import type { Orb } from "./types";

export const renderSize = (canvas: HTMLCanvasElement): number => {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssSize = canvas.clientWidth || 239;
  return Math.min(1024, Math.max(320, Math.round(cssSize * dpr)));
};

export const createOrb = (canvas: HTMLCanvasElement): Orb | null => {
  const options: WebGLContextAttributes = {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
  };
  const gl2 = canvas.getContext("webgl2", options);
  const gl = (gl2 ??
    canvas.getContext("webgl", options)) as WebGLRenderingContext | null;
  if (!gl) return null;

  const program = link(gl, VERTEX_SHADER, PATTERN_FRAGMENT_SHADER);
  if (!program) return null;

  gl.useProgram(program);

  const buffer = gl.createBuffer();
  if (!buffer) {
    gl.deleteProgram(program);
    return null;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 3, -1, -1, 3]),
    gl.STATIC_DRAW,
  );
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  const wrapper = canvas.closest<HTMLElement>("[data-how-orb]");
  const variant = Number(wrapper?.dataset.howOrbVariant ?? 0);
  const seed = Number(wrapper?.dataset.howOrbSeed ?? 0);

  gl.uniform1i(gl.getUniformLocation(program, "uTexture"), 0);
  gl.uniform1f(gl.getUniformLocation(program, "uVariant"), variant);
  gl.uniform1f(gl.getUniformLocation(program, "uSeed"), seed);

  gl.activeTexture(gl.TEXTURE0);
  const texture = createPatternTexture(gl, variant);
  if (!texture) {
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
    return null;
  }

  // The fluid is a WebGL2 path: RG16F velocity and pressure targets plus an
  // RGBA16F dye target keep the simulation signed and smooth. If the
  // context cannot render to float textures, the pattern shader is used
  // directly, exactly as the old fallback did.
  const fluid = gl2 ? createFluid(gl, gl2) : null;

  const size = renderSize(canvas);
  canvas.width = size;
  canvas.height = size;
  gl.viewport(0, 0, size, size);

  const orb: Orb = {
    canvas,
    gl,
    program,
    texture,
    time: gl.getUniformLocation(program, "uTime"),
    hoverLocation: gl.getUniformLocation(program, "uHover"),
    tiltLocation: gl.getUniformLocation(program, "uTilt"),
    grainLocation: gl.getUniformLocation(program, "uGrain"),
    seed,
    start: performance.now(),
    visible: false,
    lost: false,
    hover: 0,
    hoverTarget: 0,
    tiltX: 0,
    tiltY: 0,
    tiltVX: 0,
    tiltVY: 0,
    pointerX: 0.5,
    pointerY: 0.5,
    pointerInside: false,
    pointerReady: false,
    last: 0,
    fluid,
  };

  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    orb.lost = true;
    canvas.hidden = true;
  });

  return orb;
};
