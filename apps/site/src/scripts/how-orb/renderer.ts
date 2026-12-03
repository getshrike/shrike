import { DYE_SIZE } from "./shaders";
import type { Orb } from "./types";

export const renderPattern = (orb: Orb, seconds: number) => {
  const fluid = orb.fluid;
  if (!fluid) return;
  const { gl } = orb;
  gl.useProgram(orb.program);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fluid.pattern.framebuffer);
  gl.viewport(0, 0, DYE_SIZE, DYE_SIZE);
  gl.uniform1f(orb.time, seconds);
  gl.uniform1f(orb.hoverLocation, 0);
  gl.uniform1f(orb.grainLocation, 0);
  gl.uniform2f(orb.tiltLocation, 0, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, orb.texture);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  fluid.lastPattern = performance.now();
};

export const fillDye = (orb: Orb, seconds: number) => {
  const fluid = orb.fluid;
  if (!fluid) return;
  const { gl } = orb;
  gl.useProgram(orb.program);
  gl.uniform1f(orb.time, seconds);
  gl.uniform1f(orb.hoverLocation, 0);
  gl.uniform1f(orb.grainLocation, 0);
  gl.uniform2f(orb.tiltLocation, 0, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, orb.texture);
  for (const target of fluid.dyeTargets) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, DYE_SIZE, DYE_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  fluid.dyeCurrent = 0;
};

export const drawFluid = (orb: Orb, seconds: number) => {
  const fluid = orb.fluid;
  if (!fluid) return;
  const { gl } = orb;
  gl.useProgram(fluid.display.program);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, orb.canvas.width, orb.canvas.height);
  gl.uniform2f(fluid.display.uniforms["uTilt"], orb.tiltX, orb.tiltY);
  gl.uniform1f(fluid.display.uniforms["uHover"], orb.hover);
  gl.uniform1f(fluid.display.uniforms["uTime"], seconds);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, fluid.dyeTargets[fluid.dyeCurrent].texture);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
};

export const drawPattern = (orb: Orb, seconds: number) => {
  const { gl } = orb;
  gl.useProgram(orb.program);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, orb.canvas.width, orb.canvas.height);
  gl.uniform1f(orb.time, seconds);
  gl.uniform1f(orb.hoverLocation, orb.hover);
  gl.uniform1f(orb.grainLocation, 0.018);
  gl.uniform2f(orb.tiltLocation, orb.tiltX, orb.tiltY);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, orb.texture);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
};

export const drawInitial = (orb: Orb, seconds: number) => {
  if (orb.fluid) {
    renderPattern(orb, seconds);
    fillDye(orb, seconds);
    drawFluid(orb, seconds);
  } else {
    drawPattern(orb, seconds);
  }
};

export const resetFluid = (orb: Orb) => {
  const fluid = orb.fluid;
  if (!fluid) return;
  const { gl } = orb;
  gl.clearColor(0, 0, 0, 1);
  for (const target of [
    ...fluid.velocity,
    ...fluid.pressureTargets,
    fluid.divergenceTarget,
  ]) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  fluid.velocityCurrent = 0;
  fluid.pressureCurrent = 0;
  fluid.dyeCurrent = 0;
  fluid.forceX = 0;
  fluid.forceY = 0;
  fluid.splatStrength = 0;
  fluid.accumulator = 0;
  fluid.idle = 0;
  renderPattern(orb, orb.seed);
  fillDye(orb, orb.seed);
};

export const renderStatic = (orb: Orb) => {
  resetFluid(orb);
  if (orb.fluid) drawFluid(orb, orb.seed);
  else drawPattern(orb, orb.seed);
};
