import * as THREE from 'three';

/**
 * Procedural texture toolkit. Every surface in the game is generated here at
 * boot — no image files are shipped.
 *
 * The generators are deterministic (seeded) so a rebuild produces the same
 * look, and they are cheap enough to run during the loading screen.
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Tileable value noise on a power-of-two lattice. */
function tileableNoise(size: number, cells: number, seed: number): Float32Array {
  const rng = mulberry32(seed);
  const lattice = new Float32Array(cells * cells);
  for (let i = 0; i < lattice.length; i++) lattice[i] = rng();

  const out = new Float32Array(size * size);
  const scale = cells / size;
  for (let y = 0; y < size; y++) {
    const fy = y * scale;
    const y0 = Math.floor(fy);
    const ty = fy - y0;
    const sy = ty * ty * (3 - 2 * ty);
    const ya = (y0 % cells) * cells;
    const yb = ((y0 + 1) % cells) * cells;
    for (let x = 0; x < size; x++) {
      const fx = x * scale;
      const x0 = Math.floor(fx);
      const tx = fx - x0;
      const sx = tx * tx * (3 - 2 * tx);
      const xa = x0 % cells;
      const xb = (x0 + 1) % cells;
      const top = lattice[ya + xa] + (lattice[ya + xb] - lattice[ya + xa]) * sx;
      const bottom = lattice[yb + xa] + (lattice[yb + xb] - lattice[yb + xa]) * sx;
      out[y * size + x] = top + (bottom - top) * sy;
    }
  }
  return out;
}

/** Fractal sum of tileable noise, normalised to 0..1. */
function fbm(size: number, seed: number, octaves = 4, baseCells = 4): Float32Array {
  const out = new Float32Array(size * size);
  let amplitude = 1;
  let total = 0;
  for (let o = 0; o < octaves; o++) {
    const cells = Math.min(size, baseCells * 2 ** o);
    const layer = tileableNoise(size, cells, seed + o * 977);
    for (let i = 0; i < out.length; i++) out[i] += layer[i] * amplitude;
    total += amplitude;
    amplitude *= 0.5;
  }
  for (let i = 0; i < out.length; i++) out[i] /= total;
  return out;
}

function makeTexture(
  data: Uint8Array,
  size: number,
  srgb: boolean,
  anisotropy: number,
  repeat = true
): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    data as unknown as BufferSource,
    size,
    size,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

/** Tangent-space normal map from a height field (wraps at the borders). */
function normalFromHeight(height: Float32Array, size: number, strength: number, anisotropy: number) {
  const data = new Uint8Array(size * size * 4);
  const at = (x: number, y: number) => height[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const i = (y * size + x) * 4;
      data[i] = Math.round((-dx * inv * 0.5 + 0.5) * 255);
      data[i + 1] = Math.round((-dy * inv * 0.5 + 0.5) * 255);
      data[i + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      data[i + 3] = 255;
    }
  }
  return makeTexture(data, size, false, anisotropy);
}

export interface PbrTextureSet {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  roughnessMap: THREE.Texture;
}

/**
 * Asphalt: fine aggregate grain over a coarse binder pattern, with tyre-worn
 * lanes baked into the roughness so the road reads as driven-on tarmac.
 */
export function asphaltTextures(anisotropy: number): PbrTextureSet {
  const size = 512;
  const grain = tileableNoise(size, 128, 11);
  const blotch = fbm(size, 23, 4, 6);
  const pits = tileableNoise(size, 64, 37);

  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let i = 0; i < size * size; i++) {
    const g = grain[i];
    const b = blotch[i];
    const p = pits[i];
    const stone = p > 0.82 ? 1 : 0;
    // The albedo stays close to white so the material colour sets the tone.
    const shade = 0.76 + g * 0.12 + b * 0.1 + stone * 0.06;
    albedo[i * 4] = Math.round(Math.min(255, shade * 235));
    albedo[i * 4 + 1] = Math.round(Math.min(255, shade * 238));
    albedo[i * 4 + 2] = Math.round(Math.min(255, shade * 245));
    albedo[i * 4 + 3] = 255;

    // Rougher where the aggregate shows, glossier on the binder.
    const r = 0.8 + g * 0.14 - stone * 0.12 + b * 0.06;
    const rv = Math.round(Math.min(1, Math.max(0.25, r)) * 255);
    rough[i * 4] = 0;
    rough[i * 4 + 1] = rv;
    rough[i * 4 + 2] = 0;
    rough[i * 4 + 3] = 255;

    height[i] = g * 0.62 + b * 0.1 - stone * 0.42;
  }

  return {
    map: makeTexture(albedo, size, true, anisotropy),
    normalMap: normalFromHeight(height, size, 2.1, anisotropy),
    roughnessMap: makeTexture(rough, size, false, anisotropy)
  };
}

/** Poured concrete for barriers, pylons and bridge decks. */
export function concreteTextures(anisotropy: number): PbrTextureSet {
  const size = 512;
  const grain = tileableNoise(size, 96, 71);
  const stain = fbm(size, 91, 4, 4);

  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let i = 0; i < size * size; i++) {
    const shade = 0.62 + grain[i] * 0.1 + stain[i] * 0.22;
    albedo[i * 4] = Math.round(Math.min(255, shade * 228));
    albedo[i * 4 + 1] = Math.round(Math.min(255, shade * 226));
    albedo[i * 4 + 2] = Math.round(Math.min(255, shade * 220));
    albedo[i * 4 + 3] = 255;

    const rv = Math.round((0.55 + grain[i] * 0.25 + stain[i] * 0.15) * 255);
    rough[i * 4] = 0;
    rough[i * 4 + 1] = rv;
    rough[i * 4 + 2] = 0;
    rough[i * 4 + 3] = 255;

    height[i] = grain[i] * 0.6 + stain[i] * 0.4;
  }

  return {
    map: makeTexture(albedo, size, true, anisotropy),
    normalMap: normalFromHeight(height, size, 1.8, anisotropy),
    roughnessMap: makeTexture(rough, size, false, anisotropy)
  };
}

/**
 * Ground detail: a neutral grey-scale grain multiplied over the terrain vertex
 * colours, so one texture serves grass, rock, sand and snow alike.
 */
export function groundDetailTextures(anisotropy: number): PbrTextureSet {
  const size = 512;
  const fine = tileableNoise(size, 128, 131);
  const coarse = fbm(size, 151, 4, 8);

  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let i = 0; i < size * size; i++) {
    const shade = 0.78 + fine[i] * 0.18 + coarse[i] * 0.16;
    const v = Math.round(Math.min(255, shade * 220));
    albedo[i * 4] = v;
    albedo[i * 4 + 1] = v;
    albedo[i * 4 + 2] = v;
    albedo[i * 4 + 3] = 255;

    const rv = Math.round((0.7 + fine[i] * 0.2 + coarse[i] * 0.1) * 255);
    rough[i * 4] = 0;
    rough[i * 4 + 1] = rv;
    rough[i * 4 + 2] = 0;
    rough[i * 4 + 3] = 255;

    height[i] = fine[i] * 0.5 + coarse[i] * 0.5;
  }

  return {
    map: makeTexture(albedo, size, true, anisotropy),
    normalMap: normalFromHeight(height, size, 2.4, anisotropy),
    roughnessMap: makeTexture(rough, size, false, anisotropy)
  };
}

/** Soft round sprite used by the particle system. */
export function particleSprite(): THREE.Texture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5) / size - 0.5;
      const dy = (y + 0.5) / size - 0.5;
      const d = Math.sqrt(dx * dx + dy * dy) * 2;
      const a = Math.max(0, 1 - d);
      const i = (y * size + x) * 4;
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = Math.round(a * a * 255);
    }
  }
  const tex = new THREE.DataTexture(
    data as unknown as BufferSource,
    size,
    size,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** Small tiling noise used by shaders that need a cheap random lookup. */
export function noiseTexture(size = 128): THREE.Texture {
  const rng = mulberry32(9001);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = Math.round(rng() * 255);
    data[i * 4 + 1] = Math.round(rng() * 255);
    data[i * 4 + 2] = Math.round(rng() * 255);
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(
    data as unknown as BufferSource,
    size,
    size,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}
