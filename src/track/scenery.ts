import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import type { CenterlineSample, TrackDef } from './types';
import type { TrackQuery } from './query';
import { glowVertexMaterial, propMaterial } from '../gfx/materials';

/** Deterministic rolling terrain shared by the ground mesh and prop placement. */
export function terrainHeight(x: number, z: number): number {
  return (
    Math.sin(x * 0.0075) * Math.cos(z * 0.0062) * 9 +
    Math.sin(x * 0.0021 + z * 0.0031) * 16 +
    Math.cos(z * 0.0121) * 3.5
  );
}

/** How far the carved shelf sits below the tarmac. */
const CARVE_DEPTH = 2.8;
/** Extra flat width beyond the road edge before the terrain starts climbing. */
const CARVE_FLAT = 8;
/** Distance over which the shelf blends back into the rolling terrain. */
const CARVE_BLEND = 44;

function smoothstep(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
}

/**
 * Ground height with a shallow cut carved along the circuit so the road never
 * gets swallowed by the rolling terrain.
 *
 * The shelf is wide enough to cover several ground-mesh cells on either side of
 * the centreline, which keeps the interpolated mesh below the tarmac even when
 * the plane vertices straddle the road.
 */
export function carvedGroundHeight(
  x: number,
  z: number,
  query: TrackQuery,
  groundY: number
): number {
  const base = terrainHeight(x, z);
  const hit = query.nearest(x, groundY + base, z);
  if (!hit) return base;

  // Road surface expressed in the same local space as `terrainHeight`.
  const shelf = hit.pos.y - groundY - CARVE_DEPTH;
  if (base <= shelf) return base;

  const distance = Math.abs(hit.n);
  const inner = hit.halfWidth + CARVE_FLAT;
  if (distance >= inner + CARVE_BLEND) return base;

  return shelf + (base - shelf) * smoothstep((distance - inner) / CARVE_BLEND);
}

/** Cheap analytic probe shared by the ground mesh, props and the camera rig. */
export function makeGroundProbe(def: TrackDef, query: TrackQuery) {
  if (def.scenery.style === 'ocean') {
    // The bridge floats 40 m above a flat sea; a constant probe keeps the rig
    // from diving under the water plane.
    return {
      heightAt(): number {
        return def.groundY;
      }
    };
  }
  return {
    heightAt(x: number, z: number): number {
      return def.groundY + carvedGroundHeight(x, z, query, def.groundY);
    }
  };
}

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

function paint(geo: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
  const count = geo.attributes.position.count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

/**
 * Vertical colour ramp: `low` at the base of the geometry, `high` at the top.
 * Used for tree tiers, snow caps and lighthouse banding.
 */
function paintRamp(
  geo: THREE.BufferGeometry,
  low: THREE.Color,
  high: THREE.Color,
  from = 0,
  to = 1
): THREE.BufferGeometry {
  geo.computeBoundingBox();
  const box = geo.boundingBox!;
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(pos.count * 3);
  const span = Math.max(1e-4, box.max.y - box.min.y);
  const tint = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const t = (pos.getY(i) - box.min.y) / span;
    const k = Math.min(1, Math.max(0, (t - from) / Math.max(1e-4, to - from)));
    tint.copy(low).lerp(high, k);
    colors[i * 3] = tint.r;
    colors[i * 3 + 1] = tint.g;
    colors[i * 3 + 2] = tint.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

/** Smooth pseudo-noise from a position; cheap and good enough for silhouettes. */
function bump(v: THREE.Vector3, seed: number): number {
  return (
    Math.sin(v.x * 3.1 + seed) * Math.cos(v.y * 2.7 + seed * 1.7) * Math.sin(v.z * 3.7 + seed * 0.6) * 0.6 +
    Math.sin(v.x * 7.3 + seed * 2.1) * Math.cos(v.z * 6.1 + seed) * 0.4
  );
}

const scratch = new THREE.Vector3();

/**
 * Weathered boulder: an icosphere pushed around by noise and re-smoothed, so it
 * shades like a rock instead of a faceted gem.
 */
function boulderGeometry(seed: number, detail: number, amount: number): THREE.BufferGeometry {
  const raw = new THREE.IcosahedronGeometry(1, detail);
  raw.deleteAttribute('uv');
  raw.deleteAttribute('normal');
  const geo = mergeVertices(raw, 1e-4);
  raw.dispose();
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    scratch.fromBufferAttribute(pos, i);
    scratch.multiplyScalar(1 + bump(scratch, seed) * amount);
    pos.setXYZ(i, scratch.x, scratch.y, scratch.z);
  }
  geo.computeVertexNormals();
  // Planar UVs keep the attribute set identical to the three.js primitives so
  // everything can be merged into one draw call.
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = pos.getX(i) * 0.5 + 0.5;
    uv[i * 2 + 1] = pos.getZ(i) * 0.5 + 0.5;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return geo;
}

/** Conifer tier: a cone with a slightly ragged skirt. */
function tierGeometry(radius: number, height: number, segments: number, seed: number): THREE.BufferGeometry {
  // A CylinderGeometry with a tiny top radius, not a ConeGeometry: three r169
  // only emits one triangle per quad when radiusTop is 0, which leaves a hole in
  // every row of a multi-segment cone.
  const geo = new THREE.CylinderGeometry(radius * 0.02, radius, height, segments, 2, true);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    scratch.fromBufferAttribute(pos, i);
    const skirt = 1 - (scratch.y + height / 2) / height;
    const wobble = 1 + bump(scratch, seed) * 0.22 * skirt;
    pos.setXYZ(i, scratch.x * wobble, scratch.y, scratch.z * wobble);
  }
  geo.computeVertexNormals();
  return geo;
}

interface StyleColors {
  trunk: number;
  leaf: number[];
  rock: number;
  peak: number;
  /** Colour of the summit cap (snow, pale rock, or the peak colour itself). */
  cap: number;
}

const STYLES: Record<TrackDef['scenery']['style'], StyleColors> = {
  valley: {
    trunk: 0x5b4530,
    leaf: [0x69a94a, 0x55963c, 0x7cbb57, 0x477f34],
    rock: 0x8b9099,
    peak: 0x7e9a7d,
    cap: 0xeef4f8
  },
  canyon: {
    trunk: 0x4a3327,
    leaf: [0x9d7b45, 0x86603a, 0x6f4c31],
    rock: 0xb2613d,
    peak: 0x6b4b52,
    cap: 0xd98a5c
  },
  ice: {
    trunk: 0x4a5a75,
    leaf: [0xdbe8f7, 0xc4dcf2, 0xa9cbe8],
    rock: 0x9fb6cc,
    peak: 0xdfeaf8,
    cap: 0xffffff
  },
  ocean: {
    trunk: 0x3d5d78,
    leaf: [0x4fb3d9, 0x3f9cc4, 0x6fcbe8],
    rock: 0x8d9aa8,
    peak: 0x26475f,
    cap: 0x4f7f95
  }
};

export interface TrackBounds {
  center: THREE.Vector3;
  radius: number;
}

/** Minimum gap kept between the circuit bounds and the base of every peak. */
const PEAK_CLEARANCE = 260;

interface PeakMeta {
  x: number;
  z: number;
  radius: number;
  height: number;
}

/** Smallest horizontal gap between any peak surface and the centreline. */
function measurePeakClearance(peaks: PeakMeta[], samples: CenterlineSample[]): number {
  let clearance = Infinity;
  for (const peak of peaks) {
    for (const sample of samples) {
      const dx = sample.pos.x - peak.x;
      const dz = sample.pos.z - peak.z;
      const gap = Math.sqrt(dx * dx + dz * dz) - peak.radius;
      if (gap < clearance) clearance = gap;
    }
  }
  return clearance;
}

export function createScenery(
  def: TrackDef,
  samples: CenterlineSample[],
  query: TrackQuery,
  bounds: TrackBounds
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'scenery';

  const rng = mulberry32(def.scenery.seed);
  const style = STYLES[def.scenery.style];
  const ocean = def.scenery.style === 'ocean';
  const near: THREE.BufferGeometry[] = [];
  const far: THREE.BufferGeometry[] = [];
  const lamps: THREE.BufferGeometry[] = [];

  const trunkColor = new THREE.Color(style.trunk);
  const trunkBase = new THREE.CylinderGeometry(0.32, 0.62, 2.6, 8, 1, true);
  trunkBase.translate(0, 1.3, 0);

  const rockBases = [0, 1, 2].map((i) => boulderGeometry(11 + i * 7, 2, 0.32));
  const shardBase = boulderGeometry(91, 1, 0.18);

  // Query at the height of the road sample that spawned the prop so elevated
  // sections (loops, ice bridges) are avoided just like ground-level road.
  const place = (x: number, z: number, y: number) => {
    const hit = query.nearest(x, y, z);
    if (hit && Math.abs(hit.n) < hit.halfWidth + 9) return false;
    return true;
  };

  /** Transform a prop geometry into world space and register it for merging. */
  const add = (
    list: THREE.BufferGeometry[],
    geo: THREE.BufferGeometry,
    x: number,
    y: number,
    z: number,
    scale: number,
    scaleY: number,
    yaw: number,
    tilt = 0
  ) => {
    geo.scale(scale, scaleY, scale);
    if (tilt !== 0) geo.rotateZ(tilt);
    geo.rotateY(yaw);
    geo.translate(x, y, z);
    list.push(geo.index ? geo.toNonIndexed() : geo);
  };

  const count = Math.round(def.scenery.density);
  for (let i = 0; i < count; i++) {
    const sample = samples[Math.floor(rng() * samples.length)];
    const side = rng() < 0.5 ? -1 : 1;
    const distance = 16 + rng() * 62;
    const jitter = (rng() - 0.5) * 34;
    const x = sample.pos.x + sample.right.x * distance * side + sample.tangent.x * jitter;
    const z = sample.pos.z + sample.right.z * distance * side + sample.tangent.z * jitter;
    if (!place(x, z, sample.pos.y)) continue;

    const groundY = ocean ? def.groundY : def.groundY + carvedGroundHeight(x, z, query, def.groundY);
    const kind = rng();

    if (ocean) {
      // Sea furniture: buoys, reef islands and the odd lighthouse.
      if (kind < 0.55) {
        const scale = 0.85 + rng() * 0.7;
        const hull = new THREE.CylinderGeometry(0.95, 1.2, 1.5, 12);
        hull.translate(0, 0.75, 0);
        add(near, paint(hull, new THREE.Color(0xff5a3c)), x, groundY, z, scale, scale, 0);

        const mast = new THREE.CylinderGeometry(0.12, 0.16, 3.1, 8);
        mast.translate(0, 2.9, 0);
        add(near, paint(mast, new THREE.Color(0xdfeaf8)), x, groundY, z, scale, scale, 0);

        const lamp = new THREE.SphereGeometry(0.42, 12, 8);
        add(lamps, paint(lamp, new THREE.Color(0xffc93c)), x, groundY + 4.6 * scale, z, 1, 1, 0);
      } else if (kind < 0.93) {
        const scale = 3 + rng() * 8;
        const tint = new THREE.Color(style.rock);
        tint.offsetHSL(0, 0, (rng() - 0.5) * 0.1);
        add(
          near,
          paint(rockBases[i % rockBases.length].clone(), tint),
          x,
          groundY + scale * 0.08,
          z,
          scale,
          scale * (0.25 + rng() * 0.35),
          rng() * Math.PI
        );
      } else {
        const height = 14 + rng() * 10;
        const tower = new THREE.CylinderGeometry(1.2, 2.4, height, 14, 6);
        tower.translate(0, height / 2, 0);
        paintRamp(tower, new THREE.Color(0xf4f8fb), new THREE.Color(0xcfd8e2));
        add(near, tower, x, groundY, z, 1, 1, 0);

        const cap = new THREE.ConeGeometry(2.0, 3.4, 14);
        cap.translate(0, height + 1.7, 0);
        add(near, paint(cap, new THREE.Color(0xff5a3c)), x, groundY, z, 1, 1, 0);

        const beacon = new THREE.SphereGeometry(0.9, 14, 10);
        add(lamps, paint(beacon, new THREE.Color(0xfff0c0)), x, groundY + height + 3.6, z, 1, 1, 0);
      }
      continue;
    }

    if (kind < 0.62) {
      // Conifer: three ragged tiers over a bare trunk.
      const scale = 0.75 + rng() * 0.9;
      const leafColor = new THREE.Color(style.leaf[Math.floor(rng() * style.leaf.length)]);
      const shade = leafColor.clone().multiplyScalar(0.55);
      const tiers = 3;
      const stretch = 0.9 + rng() * 0.5;
      for (let t = 0; t < tiers; t++) {
        const radius = 2.5 - t * 0.62;
        const height = 4.2 - t * 0.5;
        const tier = tierGeometry(radius, height, 10, i * 3.1 + t);
        tier.translate(0, 2.2 + t * 2.5 + height / 2, 0);
        paintRamp(tier, shade, leafColor, 0.05, 0.85);
        add(near, tier, x, groundY - 0.4, z, scale, scale * stretch, rng() * Math.PI);
      }
      add(near, paint(trunkBase.clone(), trunkColor), x, groundY - 0.4, z, scale, scale * stretch, 0);
    } else if (kind < 0.9) {
      // Rock / spire
      const scale = 1.4 + rng() * 3.4;
      const rockColor = new THREE.Color(style.rock);
      rockColor.offsetHSL(0, 0, (rng() - 0.5) * 0.08);
      const dark = rockColor.clone().multiplyScalar(0.6);

      if (def.scenery.style === 'canyon' && rng() < 0.55) {
        const spire = new THREE.CylinderGeometry(0.5, 3.4, 22, 9, 5);
        spire.translate(0, 11, 0);
        const pos = spire.attributes.position as THREE.BufferAttribute;
        for (let v = 0; v < pos.count; v++) {
          scratch.fromBufferAttribute(pos, v);
          const wobble = 1 + bump(scratch, i) * 0.3;
          pos.setXYZ(v, scratch.x * wobble, scratch.y, scratch.z * wobble);
        }
        spire.computeVertexNormals();
        paintRamp(spire, dark, rockColor, 0, 0.7);
        add(near, spire, x, groundY - 1.5, z, scale * 0.8, 1 + rng() * 1.4, rng() * Math.PI);
      } else if (def.scenery.style === 'ice' && rng() < 0.6) {
        const shard = shardBase.clone();
        paintRamp(shard, new THREE.Color(0x8fc3e6), new THREE.Color(0xe6f6ff), 0.1, 0.9);
        add(
          near,
          shard,
          x,
          groundY + scale * 0.7,
          z,
          scale * 0.6,
          scale * 2.6,
          rng() * Math.PI,
          (rng() - 0.5) * 0.4
        );
      } else {
        const rock = rockBases[i % rockBases.length].clone();
        paintRamp(rock, dark, rockColor, 0, 0.75);
        add(
          near,
          rock,
          x,
          groundY + scale * 0.25,
          z,
          scale,
          scale * (0.55 + rng() * 0.7),
          rng() * Math.PI
        );
      }
    }
  }

  // Distant peaks framing the horizon. They orbit the *circuit* bounds — not
  // the world origin — so the far half of a circuit can never run through them.
  const peakColor = new THREE.Color(style.peak);
  const capColor = new THREE.Color(style.cap);
  const peaks = ocean ? 0 : 24;
  const peakMeta: PeakMeta[] = [];

  for (let i = 0; i < peaks; i++) {
    const angle = (i / peaks) * Math.PI * 2 + rng() * 0.14;
    const peakRadius = 110 + rng() * 130;
    // The inner edge of the cone always clears the circuit bounds by
    // PEAK_CLEARANCE metres, no matter how the track is laid out.
    const distance = bounds.radius + PEAK_CLEARANCE + peakRadius + rng() * 620;
    const height = 170 + rng() * 220;
    const x = bounds.center.x + Math.cos(angle) * distance;
    const z = bounds.center.z + Math.sin(angle) * distance;

    // CylinderGeometry with a needle-thin top rather than ConeGeometry — see
    // tierGeometry for why.
    const cone = new THREE.CylinderGeometry(peakRadius * 0.004, peakRadius, height, 28, 14, true);
    cone.translate(0, height / 2, 0);
    const pos = cone.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < pos.count; v++) {
      scratch.fromBufferAttribute(pos, v);
      const t = scratch.y / height;
      // Keep the summit where it is and roughen the flanks. The wavelength is
      // several vertices long so the mesh stays smooth instead of faceting.
      const wobble = 1 + bump(scratch.clone().multiplyScalar(0.005), i * 1.3) * 0.2 * (1 - t * 0.5);
      pos.setXYZ(v, scratch.x * wobble, scratch.y, scratch.z * wobble);
    }
    cone.computeVertexNormals();
    const tint = peakColor.clone();
    tint.offsetHSL(0, 0, (rng() - 0.5) * 0.1);
    paintRamp(cone, tint.clone().multiplyScalar(0.7), tint, 0, 0.45);
    // Snow / pale cap on the top third.
    const colors = cone.attributes.color as THREE.BufferAttribute;
    for (let v = 0; v < pos.count; v++) {
      const t = pos.getY(v) / height;
      const k = smoothstep((t - 0.55) / 0.3);
      colors.setXYZ(
        v,
        colors.getX(v) + (capColor.r - colors.getX(v)) * k,
        colors.getY(v) + (capColor.g - colors.getY(v)) * k,
        colors.getZ(v) + (capColor.b - colors.getZ(v)) * k
      );
    }
    add(far, cone, x, def.groundY - 55, z, 1, 1, rng() * Math.PI);
    peakMeta.push({ x, z, radius: peakRadius, height });
  }

  // Ocean horizon: low island silhouettes instead of mountain peaks.
  if (ocean) {
    const islands = 20;
    for (let i = 0; i < islands; i++) {
      const angle = (i / islands) * Math.PI * 2 + rng() * 0.18;
      const islandRadius = 130 + rng() * 220;
      const distance = bounds.radius + 620 + rng() * 900;
      const height = 34 + rng() * 96;
      const x = bounds.center.x + Math.cos(angle) * distance;
      const z = bounds.center.z + Math.sin(angle) * distance;
      const cone = boulderGeometry(300 + i, 2, 0.28);
      const tint = peakColor.clone();
      tint.offsetHSL(0, 0, (rng() - 0.5) * 0.12);
      paintRamp(cone, tint.clone().multiplyScalar(0.6), tint, 0, 0.8);
      add(far, cone, x, def.groundY - 6, z, islandRadius, height, rng() * Math.PI);
    }
  }

  const peakClearance = measurePeakClearance(peakMeta, samples);
  group.userData.peaks = peakMeta;
  group.userData.peakClearance = peakClearance;
  if (peakClearance < PEAK_CLEARANCE - 1) {
    console.warn(
      `[scenery] ${def.id}: horizon peak clearance ${peakClearance.toFixed(0)}m is below the ${PEAK_CLEARANCE}m target`
    );
  }

  const build = (list: THREE.BufferGeometry[], name: string, shadows: boolean) => {
    if (list.length === 0) return;
    const merged = mergeGeometries(list, false);
    for (const geometry of list) geometry.dispose();
    if (!merged) return;
    merged.computeBoundingSphere();
    const mesh = new THREE.Mesh(merged, propMaterial());
    mesh.name = name;
    mesh.castShadow = shadows;
    mesh.receiveShadow = shadows;
    group.add(mesh);
  };

  build(near, 'scenery-props', true);
  build(far, 'scenery-horizon', false);

  if (lamps.length > 0) {
    const merged = mergeGeometries(lamps, false);
    for (const geometry of lamps) geometry.dispose();
    if (merged) {
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, glowVertexMaterial(3.4));
      mesh.name = 'scenery-lamps';
      group.add(mesh);
    }
  }

  for (const geometry of [...rockBases, shardBase, trunkBase]) geometry.dispose();

  return group;
}
