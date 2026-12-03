export const VERTEX_SHADER = `
  attribute vec2 aPos;
  varying vec2 vUv;

  void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`;

export const PATTERN_FRAGMENT_SHADER = `
  precision highp float;

  varying vec2 vUv;
  uniform sampler2D uTexture;
  uniform float uTime;
  uniform float uSeed;
  uniform float uVariant;
  uniform float uHover;
  uniform float uGrain;
  uniform vec2 uTilt;

  float random(vec2 point) {
    return fract(sin(dot(point, vec2(12.9898, 78.233))) * 43758.5453123);
  }

  float noise(vec2 point) {
    vec2 cell = floor(point);
    vec2 local = fract(point);
    float a = random(cell);
    float b = random(cell + vec2(1.0, 0.0));
    float c = random(cell + vec2(0.0, 1.0));
    float d = random(cell + vec2(1.0, 1.0));
    vec2 weight = local * local * (3.0 - 2.0 * local);
    return mix(a, b, weight.x) +
      (c - a) * weight.y * (1.0 - weight.x) +
      (d - b) * weight.x * weight.y;
  }

  float fbm(vec2 point) {
    float value = 0.0;
    float amplitude = 0.5;
    vec2 shift = vec2(100.0);
    mat2 rotate = mat2(cos(0.5), sin(0.5), -sin(0.5), cos(0.5));

    for (int i = 0; i < 4; i++) {
      value += amplitude * noise(point);
      point = rotate * point * 2.0 + shift;
      amplitude *= 0.5;
    }

    return value;
  }

  void main() {
    float seconds = uTime;
    vec2 uv = vec2(1.0 - vUv.x, vUv.y);
    vec2 base = uv;
    float scale = 3.25;
    float flow = seconds * 2.25;
    float amplitude = 0.65;
    float detailAmount = 0.045;

    if (uVariant < 0.5) {
      // Square: planar chrome with a slow in-place shear.
      base.x += 0.035 * sin(uv.y * 3.14159265 + seconds * 0.35);
      base.y += 0.022 * cos(uv.x * 3.14159265 - seconds * 0.28);
      scale = 2.55;
      detailAmount = 0.05;
      flow = seconds * 1.65;
      amplitude = 0.58;
    } else if (uVariant < 1.5) {
      // Circle: spherical projection.
      vec2 centered = (uv - 0.5) * 2.0;
      float depth = sqrt(1.0 - clamp(dot(centered, centered), 0.0, 1.0));
      depth = pow(depth, 1.1);
      centered /= (vec2(depth) + 1.0) * (1.0 / 0.9);
      base = (centered + 1.0) * 0.5;
      detailAmount = 0.07;
    } else {
      // Triangle: fan the texture out of the apex like a prism.
      float spread = max(1.0 - uv.y, 0.12);
      float fanX = (uv.x - 0.5) / spread + 0.5;
      base = vec2(mix(fanX, uv.x, 0.12), uv.y);
      scale = 3.8;
      flow = seconds * 2.0;
      amplitude = 0.76;
      detailAmount = 0.05;
    }

    // FBM settings: scale 3.25, power 2.75, amplitude 0.65.
    vec2 field = base * scale + uSeed;
    vec2 q = vec2(fbm(field), fbm(field + vec2(1.0)));
    vec2 r = vec2(
      fbm(field + q + vec2(91.3, 0.55) + 0.15 * flow),
      fbm(field + q - vec2(45.33, 1.2) + 0.126 * flow)
    );
    float f = fbm(field + r);
    float displacement = mix(
      0.8,
      0.66,
      clamp(f * f * f * 2.75, 0.0, 1.0)
    );
    displacement = mix(displacement, 0.0, clamp(length(q), 0.0, 1.0));
    displacement = mix(displacement, 1.0, clamp(length(r.x), 0.0, 1.0));

    // Fine-scale wobble adds subtle distortion.
    vec2 wobble = vec2(
      noise(uv * 1.6 + vec2(0.12 * seconds, 0.0)),
      noise(uv * 1.6 + vec2(31.0, 0.18 * seconds))
    ) - 0.5;

    // Two finer noise layers fold the chrome bands into marble veins. The
    // fluid then carries those veins; a perfectly smooth gradient would
    // shift under the pointer without showing the stir.
    vec2 detail = vec2(
      noise(uv * 9.0 + vec2(seconds * 0.22, 0.0)),
      noise(uv * 9.0 + vec2(23.0, -seconds * 0.18))
    ) - 0.5;
    vec2 fine = vec2(
      noise(uv * 19.0 + vec2(0.0, seconds * 0.14)),
      noise(uv * 19.0 + vec2(41.0, seconds * 0.11))
    ) - 0.5;

    vec2 warped =
      base +
      vec2(displacement - 0.5) * amplitude * (1.0 + uHover * 0.2) +
      wobble * 0.06 +
      detail * detailAmount +
      fine * 0.012;
    if (uVariant > 1.5) {
      warped.y += (displacement - 0.5) * 0.18;
    }

    // This shader only paints the liquid source. The pointer never warps
    // these UVs; it moves the dye that carries this pattern. The tilt is
    // kept for the no-WebGL2 fallback, which has no fluid to move instead.
    vec2 tilted = clamp(warped + uTilt * 0.012, 0.002, 0.998);
    // The FBM displacement makes the UV derivative large, which would pick
    // a blurry mip. Bias toward the base level so the chrome bands stay
    // crisp; the dye is downsampled to the orb anyway.
    vec3 color = texture2D(uTexture, tilted, -1.5).rgb;

    // The circle samples the smoothest part of the chrome texture, so give
    // its dye a little more contrast; otherwise a stir reads as a haze.
    if (uVariant > 0.5 && uVariant < 1.5) {
      color = clamp((color - 0.5) * 1.2 + 0.5, 0.0, 1.0);
    }

    color += (random(gl_FragCoord.xy) - 0.5) * uGrain;
    color = clamp(color * (1.03 + uHover * 0.05), 0.0, 1.0);
    gl_FragColor = vec4(color, 1.0);
  }
`;

export const DISPLAY_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uDye;
  uniform vec2 uTexel;
  uniform vec2 uTilt;
  uniform float uHover;
  uniform float uTime;
  out vec4 fragColor;

  float random(vec2 point) {
    return fract(sin(dot(point, vec2(12.9898, 78.233))) * 43758.5453123);
  }

  float luminance(vec3 color) {
    return dot(color, vec3(0.299, 0.587, 0.114));
  }

  void main() {
    vec3 color = texture(uDye, vUv).rgb;
    color = clamp((color - 0.5) * 1.08 + 0.5, 0.0, 1.0);
    float center = luminance(color);
    float left = luminance(
      texture(uDye, vUv - vec2(uTexel.x, 0.0)).rgb
    );
    float right = luminance(
      texture(uDye, vUv + vec2(uTexel.x, 0.0)).rgb
    );
    float bottom = luminance(
      texture(uDye, vUv - vec2(0.0, uTexel.y)).rgb
    );
    float top = luminance(
      texture(uDye, vUv + vec2(0.0, uTexel.y)).rgb
    );
    vec2 slope = clamp(
      vec2(right - left, top - bottom) * 4.0,
      -0.6,
      0.6
    );

    // The dye's own folds become the surface normal. This is lighting on
    // the liquid that actually moved, not a separate refraction layer.
    vec3 normal = normalize(vec3(-slope - uTilt * 0.12, 1.0));
    vec3 light = normalize(
      vec3(-0.35 + uTilt.x * 0.45, 0.45 + uTilt.y * 0.45, 0.82)
    );
    vec3 viewDir = vec3(0.0, 0.0, 1.0);
    vec3 halfDir = normalize(light + viewDir);
    float specular = pow(max(dot(normal, halfDir), 0.0), 24.0);
    float diffuse = max(dot(normal, light), 0.0);
    float fresnel = pow(1.0 - max(normal.z, 0.0), 3.0);

    color *= 0.96 + diffuse * 0.07;
    color += specular * (0.07 + fresnel * 0.05);
    color += (center - 0.5) * 0.04;
    color += (random(gl_FragCoord.xy + uTime) - 0.5) * 0.014;
    color = clamp(color * (1.02 + uHover * 0.05), 0.0, 1.0);
    fragColor = vec4(color, 1.0);
  }
`;

export const SIM_SIZE = 128;
export const DYE_SIZE = 512;
export const PRESSURE_ITERATIONS = 30;
export const FLUID_STEP = 1 / 60;

export const SIM_VERTEX_SHADER = `#version 300 es
  in vec2 aPos;
  out vec2 vUv;

  void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`;

export const ADVECT_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uVelocity;
  uniform sampler2D uSource;
  uniform float uDt;
  uniform float uDissipation;
  out vec4 fragColor;

  void main() {
    vec2 velocity = texture(uVelocity, vUv).xy;
    vec2 coord = clamp(vUv - uDt * velocity, 0.001, 0.999);
    fragColor = texture(uSource, coord) * uDissipation;
  }
`;

export const FORCE_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uVelocity;
  uniform vec4 uPointer;
  uniform vec4 uSplat;
  uniform float uRadius;
  uniform float uTime;
  uniform float uDt;
  out vec4 fragColor;

  void main() {
    vec2 velocity = texture(uVelocity, vUv).xy;

    // The pointer's drag is a velocity, not a UV offset. It is applied to
    // the field itself, so the dye is carried by the moving liquid.
    vec2 delta = vUv - uPointer.zw;
    float falloff = exp(-dot(delta, delta) / (uRadius * uRadius));
    velocity += uPointer.xy * falloff;

    // A click pushes the liquid outward from the contact point.
    vec2 offset = vUv - uSplat.xy;
    float distance = length(offset);
    float splat = uSplat.z * exp(
      -distance * distance / (uSplat.w * uSplat.w)
    );
    if (distance > 1e-4) {
      velocity += (offset / distance) * splat;
    }

    // A slow drift keeps the liquid alive while the pointer is still. The
    // pressure projection removes the divergence this adds.
    vec2 ambient = vec2(
      sin(vUv.y * 6.5 + uTime * 0.32) +
        0.55 * sin(vUv.y * 12.0 - uTime * 0.5),
      cos(vUv.x * 6.0 - uTime * 0.28) +
        0.55 * cos(vUv.x * 10.5 + uTime * 0.45)
    ) * 0.08;
    velocity += (ambient - velocity) * min(uDt * 0.6, 0.08);

    // Contain the liquid inside the tile instead of letting it pile up on
    // the clamped border.
    float edge = smoothstep(
      0.0,
      0.04,
      min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y))
    );
    velocity *= mix(0.5, 1.0, edge);

    float speed = length(velocity);
    if (speed > 5.0) velocity *= 5.0 / speed;
    fragColor = vec4(velocity, 0.0, 1.0);
  }
`;

export const DIVERGENCE_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uVelocity;
  uniform vec2 uTexel;
  out vec4 fragColor;

  void main() {
    float left = texture(uVelocity, vUv - vec2(uTexel.x, 0.0)).x;
    float right = texture(uVelocity, vUv + vec2(uTexel.x, 0.0)).x;
    float bottom = texture(uVelocity, vUv - vec2(0.0, uTexel.y)).y;
    float top = texture(uVelocity, vUv + vec2(0.0, uTexel.y)).y;
    fragColor = vec4(
      0.5 * (right - left + top - bottom),
      0.0,
      0.0,
      1.0
    );
  }
`;

export const PRESSURE_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uPressure;
  uniform sampler2D uDivergence;
  uniform vec2 uTexel;
  out vec4 fragColor;

  void main() {
    float left = texture(uPressure, vUv - vec2(uTexel.x, 0.0)).x;
    float right = texture(uPressure, vUv + vec2(uTexel.x, 0.0)).x;
    float bottom = texture(uPressure, vUv - vec2(0.0, uTexel.y)).x;
    float top = texture(uPressure, vUv + vec2(0.0, uTexel.y)).x;
    float divergence = texture(uDivergence, vUv).x;
    fragColor = vec4(
      (left + right + bottom + top - divergence) * 0.25,
      0.0,
      0.0,
      1.0
    );
  }
`;

export const GRADIENT_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uPressure;
  uniform sampler2D uVelocity;
  uniform vec2 uTexel;
  out vec4 fragColor;

  void main() {
    float left = texture(uPressure, vUv - vec2(uTexel.x, 0.0)).x;
    float right = texture(uPressure, vUv + vec2(uTexel.x, 0.0)).x;
    float bottom = texture(uPressure, vUv - vec2(0.0, uTexel.y)).x;
    float top = texture(uPressure, vUv + vec2(0.0, uTexel.y)).x;
    vec2 velocity = texture(uVelocity, vUv).xy;
    velocity -= vec2(right - left, top - bottom) * 0.5;
    fragColor = vec4(velocity, 0.0, 1.0);
  }
`;

export const CURL_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uVelocity;
  uniform vec2 uTexel;
  out vec4 fragColor;

  void main() {
    float left = texture(uVelocity, vUv - vec2(uTexel.x, 0.0)).y;
    float right = texture(uVelocity, vUv + vec2(uTexel.x, 0.0)).y;
    float bottom = texture(uVelocity, vUv - vec2(0.0, uTexel.y)).x;
    float top = texture(uVelocity, vUv + vec2(0.0, uTexel.y)).x;
    fragColor = vec4(
      0.5 * (right - left - top + bottom),
      0.0,
      0.0,
      1.0
    );
  }
`;

export const VORTICITY_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uVelocity;
  uniform sampler2D uCurl;
  uniform vec2 uTexel;
  uniform float uStrength;
  uniform float uDt;
  out vec4 fragColor;

  void main() {
    float left = abs(texture(uCurl, vUv - vec2(uTexel.x, 0.0)).x);
    float right = abs(texture(uCurl, vUv + vec2(uTexel.x, 0.0)).x);
    float bottom = abs(texture(uCurl, vUv - vec2(0.0, uTexel.y)).x);
    float top = abs(texture(uCurl, vUv + vec2(0.0, uTexel.y)).x);
    float center = texture(uCurl, vUv).x;

    // Confine the vorticity by pushing along the gradient of |curl|. This
    // turns the pointer's shear into a coherent eddy instead of a brief
    // local dent that the pressure solve immediately smooths away.
    vec2 force = 0.5 * vec2(right - left, top - bottom);
    force /= length(force) + 1e-4;
    force *= uStrength * center;
    force.y *= -1.0;

    vec2 velocity = texture(uVelocity, vUv).xy;
    velocity += force * uDt;
    fragColor = vec4(velocity, 0.0, 1.0);
  }
`;

export const DYE_FRAGMENT_SHADER = `#version 300 es
  precision highp float;

  in vec2 vUv;
  uniform sampler2D uVelocity;
  uniform sampler2D uDye;
  uniform sampler2D uPattern;
  uniform float uDt;
  uniform float uDissipation;
  uniform float uBlend;
  out vec4 fragColor;

  void main() {
    vec2 velocity = texture(uVelocity, vUv).xy;
    vec2 coord = clamp(vUv - uDt * velocity, 0.001, 0.999);
    vec3 advected = texture(uDye, coord).rgb * uDissipation;
    vec3 pattern = texture(uPattern, vUv).rgb;
    // Re-seed the marbling from the pattern. The step is tiny while the
    // pointer is moving and larger once it stops, so a stroke stays local
    // and then heals back into the original flow.
    fragColor = vec4(mix(advected, pattern, uBlend), 1.0);
  }
`;
