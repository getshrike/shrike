export const createPatternTexture = (
  gl: WebGLRenderingContext,
  variant: number,
): WebGLTexture | null => {
  const size = 1024;
  const source = document.createElement("canvas");
  source.width = size;
  source.height = size;
  const context = source.getContext("2d");
  if (!context) return null;

  context.fillStyle = "#9a9a9a";
  context.fillRect(0, 0, size, size);

  const linear = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    stops: [number, string][],
  ) => {
    const gradient = context.createLinearGradient(x0, y0, x1, y1);
    for (const [offset, color] of stops) gradient.addColorStop(offset, color);
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);
  };

  const ellipse = (
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    stops: [number, string][],
  ) => {
    context.save();
    context.translate(x * size, y * size);
    context.rotate(rotation);
    context.scale(radiusX * size, radiusY * size);
    const gradient = context.createRadialGradient(0, 0, 0, 0, 0, 1);
    for (const [offset, color] of stops) gradient.addColorStop(offset, color);
    context.fillStyle = gradient;
    context.fillRect(-1, -1, 2, 2);
    context.restore();
  };

  if (variant === 0) {
    // Square: diagonal chrome bands with elongated highlights.
    linear(0, 0, size, size, [
      [0, "#f7f7f7"],
      [0.22, "#d2d2d2"],
      [0.46, "#9a9a9a"],
      [0.64, "#e2e2e2"],
      [0.82, "#8b8b8b"],
      [1, "#5f5f5f"],
    ]);
    ellipse(
      0.28,
      0.24,
      0.55,
      0.22,
      -0.7,
      [
        [0, "rgba(255,255,255,0.85)"],
        [0.45, "rgba(255,255,255,0.25)"],
        [1, "rgba(255,255,255,0)"],
      ],
    );
    ellipse(
      0.74,
      0.7,
      0.48,
      0.2,
      -0.7,
      [
        [0, "rgba(20,20,20,0.55)"],
        [0.5, "rgba(40,40,40,0.18)"],
        [1, "rgba(40,40,40,0)"],
      ],
    );
    ellipse(
      0.52,
      0.92,
      0.4,
      0.14,
      0,
      [
        [0, "rgba(255,255,255,0.5)"],
        [1, "rgba(255,255,255,0)"],
      ],
    );
  } else if (variant === 1) {
    // Circle: the original radial composition.
    linear(0, 0, size, size, [
      [0, "#ececec"],
      [0.45, "#b4b4b4"],
      [1, "#5c5c5c"],
    ]);
    ellipse(
      0.3,
      0.24,
      0.55,
      0.55,
      0,
      [
        [0, "rgba(252,252,252,0.98)"],
        [0.55, "rgba(224,224,224,0.45)"],
        [1, "rgba(224,224,224,0)"],
      ],
    );
    ellipse(
      0.74,
      0.68,
      0.5,
      0.5,
      0,
      [
        [0, "rgba(34,34,34,0.92)"],
        [0.55, "rgba(82,82,82,0.42)"],
        [1, "rgba(82,82,82,0)"],
      ],
    );
    ellipse(
      0.46,
      0.88,
      0.48,
      0.48,
      0,
      [
        [0, "rgba(240,240,240,0.9)"],
        [0.55, "rgba(158,158,158,0.38)"],
        [1, "rgba(158,158,158,0)"],
      ],
    );
    ellipse(
      0.22,
      0.16,
      0.12,
      0.08,
      -0.6,
      [
        [0, "rgba(255,255,255,0.9)"],
        [1, "rgba(255,255,255,0)"],
      ],
    );
  } else {
    // Triangle: vertical bands that fan into rays from the apex.
    linear(0, 0, size, 0, [
      [0, "#f2f2f2"],
      [0.18, "#c9c9c9"],
      [0.36, "#8f8f8f"],
      [0.52, "#e6e6e6"],
      [0.68, "#a3a3a3"],
      [0.84, "#d4d4d4"],
      [1, "#707070"],
    ]);
    linear(0, size, 0, 0, [
      [0, "rgba(255,255,255,0.28)"],
      [0.45, "rgba(255,255,255,0)"],
      [0.78, "rgba(0,0,0,0.12)"],
      [1, "rgba(0,0,0,0.3)"],
    ]);
    ellipse(
      0.5,
      0.9,
      0.16,
      0.5,
      0,
      [
        [0, "rgba(255,255,255,0.45)"],
        [0.5, "rgba(255,255,255,0.12)"],
        [1, "rgba(255,255,255,0)"],
      ],
    );
    ellipse(
      0.3,
      0.55,
      0.4,
      0.1,
      -0.9,
      [
        [0, "rgba(255,255,255,0.25)"],
        [1, "rgba(255,255,255,0)"],
      ],
    );
    ellipse(
      0.7,
      0.4,
      0.4,
      0.1,
      -0.9,
      [
        [0, "rgba(0,0,0,0.2)"],
        [1, "rgba(0,0,0,0)"],
      ],
    );
  }

  const texture = gl.createTexture();
  if (!texture) return null;
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    source,
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(
    gl.TEXTURE_2D,
    gl.TEXTURE_MIN_FILTER,
    gl.LINEAR_MIPMAP_LINEAR,
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.generateMipmap(gl.TEXTURE_2D);
  return texture;
};
