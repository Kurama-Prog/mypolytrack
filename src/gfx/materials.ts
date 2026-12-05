import * as THREE from 'three';
import { gfx } from './context';
import {
  asphaltTextures,
  concreteTextures,
  groundDetailTextures,
  type PbrTextureSet
} from './textures';

/**
 * Shared PBR material factory. Textures are generated once and reused by every
 * circuit, so switching tracks only swaps colours, never GPU memory.
 */

let asphalt: PbrTextureSet | null = null;
let concrete: PbrTextureSet | null = null;
let ground: PbrTextureSet | null = null;

export function asphaltSet(): PbrTextureSet {
  return (asphalt ??= asphaltTextures(gfx.anisotropy));
}

export function concreteSet(): PbrTextureSet {
  return (concrete ??= concreteTextures(gfx.anisotropy));
}

export function groundSet(): PbrTextureSet {
  return (ground ??= groundDetailTextures(gfx.anisotropy));
}

export function disposeMaterialTextures() {
  for (const set of [asphalt, concrete, ground]) {
    if (!set) continue;
    set.map.dispose();
    set.normalMap.dispose();
    set.roughnessMap.dispose();
  }
  asphalt = null;
  concrete = null;
  ground = null;
}

/** Tarmac: the map carries the grain, the colour tints it to the circuit theme. */
export function roadMaterial(color: THREE.ColorRepresentation): THREE.MeshStandardMaterial {
  const set = asphaltSet();
  const tint = new THREE.Color(color).multiplyScalar(1.3);
  // Tarmac is neutral: pull the palette colour most of the way to grey so the
  // sky reflection, not the paint, decides the hue.
  const luma = 0.2126 * tint.r + 0.7152 * tint.g + 0.0722 * tint.b;
  tint.lerp(new THREE.Color(luma, luma, luma), 0.7);
  // Very dark palettes (wet night tarmac) still need enough albedo for the
  // image based lighting to read as a surface rather than a black hole.
  if (luma < 0.085) tint.multiplyScalar(0.085 / Math.max(luma, 1e-4));
  return new THREE.MeshStandardMaterial({
    color: tint,
    map: set.map,
    normalMap: set.normalMap,
    normalScale: new THREE.Vector2(0.34, 0.34),
    roughnessMap: set.roughnessMap,
    roughness: 1,
    metalness: 0,
    side: THREE.DoubleSide
  });
}

/** Kerbs, skirts and bridge decks: vertex colours over a concrete base. */
export function concreteMaterial(): THREE.MeshStandardMaterial {
  const set = concreteSet();
  return new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: set.map,
    normalMap: set.normalMap,
    normalScale: new THREE.Vector2(0.7, 0.7),
    roughnessMap: set.roughnessMap,
    roughness: 0.95,
    metalness: 0,
    side: THREE.DoubleSide
  });
}

/** Terrain: vertex colours carry the biome, the texture adds micro detail. */
export function terrainMaterial(): THREE.MeshStandardMaterial {
  const set = groundSet();
  return new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: set.map,
    normalMap: set.normalMap,
    normalScale: new THREE.Vector2(1.1, 1.1),
    roughnessMap: set.roughnessMap,
    roughness: 1,
    metalness: 0
  });
}

export function metalMaterial(
  color: THREE.ColorRepresentation,
  roughness = 0.34,
  metalness = 0.85
): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

export function paintedMetalMaterial(color: THREE.ColorRepresentation): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.42, metalness: 0.35 });
}

/** Vegetation, rocks and far peaks: vertex colours, no textures, matte. */
export function propMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0
  });
}

/** Unlit, HDR-bright surface — feeds the bloom pass (boost pads, lamps). */
export function glowMaterial(color: THREE.ColorRepresentation, intensity = 2.6): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide });
  material.color.multiplyScalar(intensity);
  return material;
}

/** Same as `glowMaterial`, but the emissive colour comes from vertex colours. */
export function glowVertexMaterial(intensity = 2.4): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
  material.color.multiplyScalar(intensity);
  return material;
}

/**
 * Road paint (lane lines, start grid, kerb markings). Slightly glossy so it
 * catches the low sun, and depth-offset so it never z-fights the tarmac.
 */
export function paintMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.52,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.DoubleSide
  });
}
