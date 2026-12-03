export type FluidTarget = {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
};

export type FluidProgram = {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
};

export type Fluid = {
  advect: FluidProgram;
  force: FluidProgram;
  divergence: FluidProgram;
  pressure: FluidProgram;
  gradient: FluidProgram;
  curl: FluidProgram;
  vorticity: FluidProgram;
  dye: FluidProgram;
  display: FluidProgram;
  velocity: [FluidTarget, FluidTarget];
  pressureTargets: [FluidTarget, FluidTarget];
  divergenceTarget: FluidTarget;
  curlTarget: FluidTarget;
  dyeTargets: [FluidTarget, FluidTarget];
  pattern: FluidTarget;
  velocityCurrent: number;
  pressureCurrent: number;
  dyeCurrent: number;
  forceX: number;
  forceY: number;
  forcePointX: number;
  forcePointY: number;
  splatX: number;
  splatY: number;
  splatStrength: number;
  accumulator: number;
  idle: number;
  lastPattern: number;
};

export type Orb = {
  canvas: HTMLCanvasElement;
  gl: WebGLRenderingContext;
  program: WebGLProgram;
  texture: WebGLTexture;
  time: WebGLUniformLocation | null;
  hoverLocation: WebGLUniformLocation | null;
  tiltLocation: WebGLUniformLocation | null;
  grainLocation: WebGLUniformLocation | null;
  seed: number;
  start: number;
  visible: boolean;
  lost: boolean;
  hover: number;
  hoverTarget: number;
  tiltX: number;
  tiltY: number;
  tiltVX: number;
  tiltVY: number;
  pointerX: number;
  pointerY: number;
  pointerInside: boolean;
  pointerReady: boolean;
  last: number;
  fluid: Fluid | null;
};
