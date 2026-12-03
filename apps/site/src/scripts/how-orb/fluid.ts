import { createTarget, linkFluid } from "./gl";
import {
  ADVECT_FRAGMENT_SHADER,
  CURL_FRAGMENT_SHADER,
  DISPLAY_FRAGMENT_SHADER,
  DIVERGENCE_FRAGMENT_SHADER,
  DYE_FRAGMENT_SHADER,
  DYE_SIZE,
  FORCE_FRAGMENT_SHADER,
  GRADIENT_FRAGMENT_SHADER,
  PRESSURE_FRAGMENT_SHADER,
  PRESSURE_ITERATIONS,
  SIM_SIZE,
  VORTICITY_FRAGMENT_SHADER,
} from "./shaders";
import type { Fluid, Orb } from "./types";

export const createFluid = (
  gl: WebGLRenderingContext,
  gl2: WebGL2RenderingContext,
): Fluid | null => {
  if (!gl2.getExtension("EXT_color_buffer_float")) return null;

  const advect = linkFluid(gl, ADVECT_FRAGMENT_SHADER, [
    "uVelocity",
    "uSource",
    "uDt",
    "uDissipation",
  ]);
  const force = linkFluid(gl, FORCE_FRAGMENT_SHADER, [
    "uVelocity",
    "uPointer",
    "uSplat",
    "uRadius",
    "uTime",
    "uDt",
  ]);
  const divergence = linkFluid(gl, DIVERGENCE_FRAGMENT_SHADER, [
    "uVelocity",
    "uTexel",
  ]);
  const pressure = linkFluid(gl, PRESSURE_FRAGMENT_SHADER, [
    "uPressure",
    "uDivergence",
    "uTexel",
  ]);
  const gradient = linkFluid(gl, GRADIENT_FRAGMENT_SHADER, [
    "uPressure",
    "uVelocity",
    "uTexel",
  ]);
  const curl = linkFluid(gl, CURL_FRAGMENT_SHADER, [
    "uVelocity",
    "uTexel",
  ]);
  const vorticity = linkFluid(gl, VORTICITY_FRAGMENT_SHADER, [
    "uVelocity",
    "uCurl",
    "uTexel",
    "uStrength",
    "uDt",
  ]);
  const dye = linkFluid(gl, DYE_FRAGMENT_SHADER, [
    "uVelocity",
    "uDye",
    "uPattern",
    "uDt",
    "uDissipation",
    "uBlend",
  ]);
  const display = linkFluid(gl, DISPLAY_FRAGMENT_SHADER, [
    "uDye",
    "uTexel",
    "uTilt",
    "uHover",
    "uTime",
  ]);

  if (
    !advect ||
    !force ||
    !divergence ||
    !pressure ||
    !gradient ||
    !curl ||
    !vorticity ||
    !dye ||
    !display
  ) {
    for (const program of [
      advect,
      force,
      divergence,
      pressure,
      gradient,
      curl,
      vorticity,
      dye,
      display,
    ]) {
      if (program) gl.deleteProgram(program.program);
    }
    return null;
  }

  const velocityA = createTarget(
    gl,
    SIM_SIZE,
    gl2.RG16F,
    gl2.RG,
    gl2.HALF_FLOAT,
    gl.LINEAR,
  );
  const velocityB = createTarget(
    gl,
    SIM_SIZE,
    gl2.RG16F,
    gl2.RG,
    gl2.HALF_FLOAT,
    gl.LINEAR,
  );
  const pressureA = createTarget(
    gl,
    SIM_SIZE,
    gl2.RG16F,
    gl2.RG,
    gl2.HALF_FLOAT,
    gl.NEAREST,
  );
  const pressureB = createTarget(
    gl,
    SIM_SIZE,
    gl2.RG16F,
    gl2.RG,
    gl2.HALF_FLOAT,
    gl.NEAREST,
  );
  const divergenceTarget = createTarget(
    gl,
    SIM_SIZE,
    gl2.RG16F,
    gl2.RG,
    gl2.HALF_FLOAT,
    gl.NEAREST,
  );
  const curlTarget = createTarget(
    gl,
    SIM_SIZE,
    gl2.RG16F,
    gl2.RG,
    gl2.HALF_FLOAT,
    gl.LINEAR,
  );
  const dyeA = createTarget(
    gl,
    DYE_SIZE,
    gl2.RGBA16F,
    gl2.RGBA,
    gl2.HALF_FLOAT,
    gl.LINEAR,
  );
  const dyeB = createTarget(
    gl,
    DYE_SIZE,
    gl2.RGBA16F,
    gl2.RGBA,
    gl2.HALF_FLOAT,
    gl.LINEAR,
  );
  const pattern = createTarget(
    gl,
    DYE_SIZE,
    gl2.RGBA8,
    gl2.RGBA,
    gl.UNSIGNED_BYTE,
    gl.LINEAR,
  );

  if (
    !velocityA ||
    !velocityB ||
    !pressureA ||
    !pressureB ||
    !divergenceTarget ||
    !curlTarget ||
    !dyeA ||
    !dyeB ||
    !pattern
  ) {
    for (const target of [
      velocityA,
      velocityB,
      pressureA,
      pressureB,
      divergenceTarget,
      curlTarget,
      dyeA,
      dyeB,
      pattern,
    ]) {
      if (!target) continue;
      gl.deleteFramebuffer(target.framebuffer);
      gl.deleteTexture(target.texture);
    }
    for (const program of [
      advect,
      force,
      divergence,
      pressure,
      gradient,
      curl,
      vorticity,
      dye,
      display,
    ]) {
      gl.deleteProgram(program.program);
    }
    return null;
  }

  gl.useProgram(advect.program);
  gl.uniform1i(advect.uniforms["uVelocity"], 0);
  gl.uniform1i(advect.uniforms["uSource"], 1);

  gl.useProgram(force.program);
  gl.uniform1i(force.uniforms["uVelocity"], 0);
  gl.uniform1f(force.uniforms["uRadius"], 0.06);

  gl.useProgram(divergence.program);
  gl.uniform1i(divergence.uniforms["uVelocity"], 0);
  gl.uniform2f(divergence.uniforms["uTexel"], 1 / SIM_SIZE, 1 / SIM_SIZE);

  gl.useProgram(pressure.program);
  gl.uniform1i(pressure.uniforms["uPressure"], 0);
  gl.uniform1i(pressure.uniforms["uDivergence"], 1);
  gl.uniform2f(pressure.uniforms["uTexel"], 1 / SIM_SIZE, 1 / SIM_SIZE);

  gl.useProgram(gradient.program);
  gl.uniform1i(gradient.uniforms["uPressure"], 0);
  gl.uniform1i(gradient.uniforms["uVelocity"], 1);
  gl.uniform2f(gradient.uniforms["uTexel"], 1 / SIM_SIZE, 1 / SIM_SIZE);

  gl.useProgram(curl.program);
  gl.uniform1i(curl.uniforms["uVelocity"], 0);
  gl.uniform2f(curl.uniforms["uTexel"], 1 / SIM_SIZE, 1 / SIM_SIZE);

  gl.useProgram(vorticity.program);
  gl.uniform1i(vorticity.uniforms["uVelocity"], 0);
  gl.uniform1i(vorticity.uniforms["uCurl"], 1);
  gl.uniform2f(vorticity.uniforms["uTexel"], 1 / SIM_SIZE, 1 / SIM_SIZE);
  gl.uniform1f(vorticity.uniforms["uStrength"], 4.0);

  gl.useProgram(dye.program);
  gl.uniform1i(dye.uniforms["uVelocity"], 0);
  gl.uniform1i(dye.uniforms["uDye"], 1);
  gl.uniform1i(dye.uniforms["uPattern"], 2);

  gl.useProgram(display.program);
  gl.uniform1i(display.uniforms["uDye"], 0);
  gl.uniform2f(display.uniforms["uTexel"], 1 / DYE_SIZE, 1 / DYE_SIZE);

  return {
    advect,
    force,
    divergence,
    pressure,
    gradient,
    curl,
    vorticity,
    dye,
    display,
    velocity: [velocityA, velocityB],
    pressureTargets: [pressureA, pressureB],
    divergenceTarget,
    curlTarget,
    dyeTargets: [dyeA, dyeB],
    pattern,
    velocityCurrent: 0,
    pressureCurrent: 0,
    dyeCurrent: 0,
    forceX: 0,
    forceY: 0,
    forcePointX: 0.5,
    forcePointY: 0.5,
    splatX: 0.5,
    splatY: 0.5,
    splatStrength: 0,
    accumulator: 0,
    idle: 0,
    lastPattern: 0,
  };
};

export const stepFluid = (orb: Orb, dt: number, seconds: number) => {
  const fluid = orb.fluid;
  if (!fluid) return;
  const { gl } = orb;

  // 1. Advect the velocity field through itself.
  {
    const source = fluid.velocity[fluid.velocityCurrent];
    const destination = fluid.velocity[1 - fluid.velocityCurrent];
    gl.useProgram(fluid.advect.program);
    gl.uniform1f(fluid.advect.uniforms["uDt"], dt);
    gl.uniform1f(fluid.advect.uniforms["uDissipation"], 0.9995);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination.framebuffer);
    gl.viewport(0, 0, SIM_SIZE, SIM_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    fluid.velocityCurrent = 1 - fluid.velocityCurrent;
  }

  // 2. Inject the pointer's drag, a click splat, and the ambient drift.
  {
    const source = fluid.velocity[fluid.velocityCurrent];
    const destination = fluid.velocity[1 - fluid.velocityCurrent];
    gl.useProgram(fluid.force.program);
    gl.uniform4f(
      fluid.force.uniforms["uPointer"],
      fluid.forceX,
      fluid.forceY,
      fluid.forcePointX,
      fluid.forcePointY,
    );
    gl.uniform4f(
      fluid.force.uniforms["uSplat"],
      fluid.splatX,
      fluid.splatY,
      fluid.splatStrength,
      0.09,
    );
    gl.uniform1f(fluid.force.uniforms["uTime"], seconds);
    gl.uniform1f(fluid.force.uniforms["uDt"], dt);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination.framebuffer);
    gl.viewport(0, 0, SIM_SIZE, SIM_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    fluid.velocityCurrent = 1 - fluid.velocityCurrent;
    fluid.forceX = 0;
    fluid.forceY = 0;
    fluid.splatStrength = 0;
  }

  // 3. Curl and vorticity confinement. The pointer's shear becomes a
  //    coherent eddy instead of a brief dent the pressure solve smooths.
  {
    gl.useProgram(fluid.curl.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(
      gl.TEXTURE_2D,
      fluid.velocity[fluid.velocityCurrent].texture,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, fluid.curlTarget.framebuffer);
    gl.viewport(0, 0, SIM_SIZE, SIM_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  {
    const source = fluid.velocity[fluid.velocityCurrent];
    const destination = fluid.velocity[1 - fluid.velocityCurrent];
    gl.useProgram(fluid.vorticity.program);
    gl.uniform1f(fluid.vorticity.uniforms["uDt"], dt);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, fluid.curlTarget.texture);
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination.framebuffer);
    gl.viewport(0, 0, SIM_SIZE, SIM_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    fluid.velocityCurrent = 1 - fluid.velocityCurrent;
  }

  // 4. Divergence of the forced field.
  {
    gl.useProgram(fluid.divergence.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(
      gl.TEXTURE_2D,
      fluid.velocity[fluid.velocityCurrent].texture,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, fluid.divergenceTarget.framebuffer);
    gl.viewport(0, 0, SIM_SIZE, SIM_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // 5. Jacobi pressure solve. Removing the divergence is what makes the
  //    pointer's push spread and swirl like a liquid instead of smearing.
  {
    gl.useProgram(fluid.pressure.program);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, fluid.divergenceTarget.texture);
    gl.viewport(0, 0, SIM_SIZE, SIM_SIZE);

    const first = fluid.pressureTargets[fluid.pressureCurrent];
    gl.bindFramebuffer(gl.FRAMEBUFFER, first.framebuffer);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    for (let i = 0; i < PRESSURE_ITERATIONS; i++) {
      const source = fluid.pressureTargets[fluid.pressureCurrent];
      const destination = fluid.pressureTargets[1 - fluid.pressureCurrent];
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source.texture);
      gl.bindFramebuffer(gl.FRAMEBUFFER, destination.framebuffer);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      fluid.pressureCurrent = 1 - fluid.pressureCurrent;
    }
  }

  // 6. Subtract the pressure gradient so the field is divergence-free.
  {
    const source = fluid.velocity[fluid.velocityCurrent];
    const destination = fluid.velocity[1 - fluid.velocityCurrent];
    gl.useProgram(fluid.gradient.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(
      gl.TEXTURE_2D,
      fluid.pressureTargets[fluid.pressureCurrent].texture,
    );
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination.framebuffer);
    gl.viewport(0, 0, SIM_SIZE, SIM_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    fluid.velocityCurrent = 1 - fluid.velocityCurrent;
  }

  // 7. Carry the silver dye with the projected velocity, then add back a
  //    little of the moving pattern so the marbling never fully washes out.
  {
    const source = fluid.dyeTargets[fluid.dyeCurrent];
    const destination = fluid.dyeTargets[1 - fluid.dyeCurrent];
    gl.useProgram(fluid.dye.program);
    gl.uniform1f(fluid.dye.uniforms["uDt"], dt);
    gl.uniform1f(fluid.dye.uniforms["uDissipation"], 0.9995);
    // While the pointer is stirring, keep the dye so the stroke stays
    // legible; once it stops, re-seed the pattern so the original flow
    // returns within a couple of seconds.
    fluid.idle += dt;
    const blend = fluid.idle > 0.15 ? 0.035 : 0.0015;
    gl.uniform1f(fluid.dye.uniforms["uBlend"], blend);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(
      gl.TEXTURE_2D,
      fluid.velocity[fluid.velocityCurrent].texture,
    );
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, fluid.pattern.texture);
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination.framebuffer);
    gl.viewport(0, 0, DYE_SIZE, DYE_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    fluid.dyeCurrent = 1 - fluid.dyeCurrent;
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, orb.canvas.width, orb.canvas.height);
};
