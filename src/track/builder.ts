import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { CenterlineSample, TrackDef } from './types';
import { DEFAULT_ENVIRONMENT } from './types';
import { TrackQuery } from './query';
import { carvedGroundHeight, createScenery } from './scenery';
import { collapseRanges, createHazards, type HazardField } from './hazards';
import {
  concreteMaterial,
  glowMaterial,
  glowVertexMaterial,
  metalMaterial,
  paintMaterial,
  paintedMetalMaterial,
  roadMaterial,
  terrainMaterial
} from '../gfx/materials';
import { createWater, type WaterSurface } from '../gfx/water';
import { sunDirection } from '../gfx/lighting';

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const SAMPLE_STEP = 1;
const DEFAULT_WIDTH = 15;
/**
 * Metres over which curvature, slope, bank and width blend across the seam
 * between two pieces. Without it a straight→curve join, a ramp foot or a width
 * change is a hard step inside a single sample, which reads as a kink in the
 * tarmac and as a jolt in the car's heading.
 */
const SEAM_BLEND = 18;
const PYLON_STEP = 52;
const TOWER_STEP = 268;

/** Metres covered by one repeat of the tiling surface textures. */
const SURFACE_TILE = 5;

export interface BuiltTrack {
  def: TrackDef;
  group: THREE.Group;
  samples: CenterlineSample[];
  totalLength: number;
  query: TrackQuery;
  checkpoints: number[];
  start: CenterlineSample;
  finish: CenterlineSample;
  killY: number;
  center: THREE.Vector3;
  radius: number;
  hazards: HazardField | null;
  /** Sea level when the circuit floats above water, otherwise null. */
  waterY: number | null;
  /** False while a collapsible deck under `s` is folded open. */
  surfaceSolidAt(s: number): boolean;
  /** Per-frame animation for animated surfaces (sea swell, light strips). */
  update(dt: number): void;
}

interface SurfaceData {
  position: number[];
  color: number[];
  uv: number[];
  normal: number[];
}

type Uv = [number, number];

const UV0: Uv = [0, 0];

const faceNormal = new THREE.Vector3();
const edgeA = new THREE.Vector3();
const edgeB = new THREE.Vector3();

function pushTri(
  data: SurfaceData,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  color: THREE.Color,
  ua: Uv,
  ub: Uv,
  uc: Uv,
  na?: THREE.Vector3,
  nb?: THREE.Vector3,
  nc?: THREE.Vector3
) {
  data.position.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
  for (let i = 0; i < 3; i++) data.color.push(color.r, color.g, color.b);
  data.uv.push(ua[0], ua[1], ub[0], ub[1], uc[0], uc[1]);

  if (na && nb && nc) {
    data.normal.push(na.x, na.y, na.z, nb.x, nb.y, nb.z, nc.x, nc.y, nc.z);
    return;
  }
  // Flat fallback: the geometric normal of the triangle.
  edgeA.subVectors(b, a);
  edgeB.subVectors(c, a);
  faceNormal.crossVectors(edgeA, edgeB);
  if (faceNormal.lengthSq() < 1e-10) faceNormal.set(0, 1, 0);
  faceNormal.normalize();
  for (let i = 0; i < 3; i++) data.normal.push(faceNormal.x, faceNormal.y, faceNormal.z);
}

function addQuad(
  data: SurfaceData,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  d: THREE.Vector3,
  color: THREE.Color,
  ua: Uv = UV0,
  ub: Uv = UV0,
  uc: Uv = UV0,
  ud: Uv = UV0,
  na?: THREE.Vector3,
  nb?: THREE.Vector3,
  nc?: THREE.Vector3,
  nd?: THREE.Vector3
) {
  pushTri(data, a, b, c, color, ua, ub, uc, na, nb, nc);
  pushTri(data, a, c, d, color, ua, uc, ud, na, nc, nd);
}

function toMesh(data: SurfaceData, material: THREE.Material): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(data.position, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(data.color, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(data.uv, 2));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(data.normal, 3));
  geo.computeBoundingSphere();
  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  return mesh;
}

function heading(yaw: number, out: THREE.Vector3): THREE.Vector3 {
  return out.set(-Math.sin(yaw), 0, -Math.cos(yaw));
}

/** World heading of a tangent, positive = turning left. */
function tangentYaw(tangent: THREE.Vector3): number {
  return Math.atan2(-tangent.x, -tangent.z);
}

function wrapAngle(angle: number): number {
  let value = angle;
  while (value > Math.PI) value -= Math.PI * 2;
  while (value < -Math.PI) value += Math.PI * 2;
  return value;
}

function smoothstep(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
}

function hash2(x: number, z: number): number {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** Smooth 0..1 value noise, used to break up terrain colouring. */
function valueNoise(x: number, z: number): number {
  const xi = Math.floor(x);
  const zi = Math.floor(z);
  const xf = x - xi;
  const zf = z - zi;
  const u = xf * xf * (3 - 2 * xf);
  const v = zf * zf * (3 - 2 * zf);
  const a = hash2(xi, zi);
  const b = hash2(xi + 1, zi);
  const c = hash2(xi, zi + 1);
  const d = hash2(xi + 1, zi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/* --------------------------------------------------------------------------
   Centreline generation
   -------------------------------------------------------------------------- */

/** One integration step of the drivable path, before the seam smoothing. */
interface PathStep {
  ds: number;
  /** Yaw per metre in radians, positive = left. */
  yawRate: number;
  pitch: number;
  bank: number;
  halfWidth: number;
  solid: boolean;
  boost: boolean;
  rails: boolean;
}

type SmoothKey = 'yawRate' | 'pitch' | 'bank' | 'halfWidth';

/** Symmetric moving average with the ends clamped. */
function boxFilter(steps: PathStep[], key: SmoothKey, radius: number) {
  const n = steps.length;
  if (n < 3 || radius < 1) return;
  const src = new Array<number>(n);
  for (let i = 0; i < n; i++) src[i] = steps[i][key];
  const width = radius * 2 + 1;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = i - radius; k <= i + radius; k++) {
      sum += src[k < 0 ? 0 : k >= n ? n - 1 : k];
    }
    steps[i][key] = sum / width;
  }
}

/**
 * Blurs the per-step targets so every piece seam becomes a gradual transition.
 * Two box passes approximate a gaussian, which keeps the total turn, rise and
 * width of each piece while spreading the change over SEAM_BLEND metres.
 */
function smoothRun(steps: PathStep[]) {
  const radius = Math.max(1, Math.round(SEAM_BLEND / SAMPLE_STEP / 2));
  for (let pass = 0; pass < 2; pass++) {
    boxFilter(steps, 'yawRate', radius);
    boxFilter(steps, 'pitch', radius);
    boxFilter(steps, 'bank', radius);
    boxFilter(steps, 'halfWidth', radius);
  }
}

/** Width is the one profile that can also be blended across loops. */
function smoothHalfWidth(samples: CenterlineSample[]) {
  const n = samples.length;
  if (n < 3) return;
  const radius = Math.max(1, Math.round(SEAM_BLEND / SAMPLE_STEP / 2));
  const src = samples.map((sample) => sample.halfWidth);
  const width = radius * 2 + 1;
  for (let pass = 0; pass < 2; pass++) {
    const prev = pass === 0 ? src : samples.map((sample) => sample.halfWidth);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = i - radius; k <= i + radius; k++) {
        sum += prev[k < 0 ? 0 : k >= n ? n - 1 : k];
      }
      samples[i].halfWidth = sum / width;
    }
  }
}

type Segment =
  | { kind: 'path'; steps: PathStep[] }
  | { kind: 'loop'; radius: number; drift: number; halfWidth: number; rails: boolean };

export function buildCenterline(def: TrackDef): CenterlineSample[] {
  const samples: CenterlineSample[] = [];
  const pos = new THREE.Vector3(0, 0, 0);
  let yaw = 0;
  let s = 0;

  const tmpTan = new THREE.Vector3();
  const tmpMid = new THREE.Vector3();
  const tmpRight = new THREE.Vector3();
  const tmpUp = new THREE.Vector3();
  const tmpForward = new THREE.Vector3();

  let halfWidth = DEFAULT_WIDTH / 2;
  let solid = true;
  let boost = false;
  let rails = false;

  samples.push({
    pos: pos.clone(),
    tangent: new THREE.Vector3(0, 0, -1),
    right: new THREE.Vector3(1, 0, 0),
    up: new THREE.Vector3(0, 1, 0),
    halfWidth,
    s: 0,
    curvature: 0,
    solid: true,
    boost: false,
    rails: false,
    loop: false
  });

  const commit = (tangent: THREE.Vector3, right: THREE.Vector3, up: THREE.Vector3) => {
    const last = samples[samples.length - 1];
    const dist = pos.distanceTo(last.pos);
    if (dist < 1e-4) return;
    s += dist;
    const curvature = wrapAngle(tangentYaw(tangent) - tangentYaw(last.tangent)) / dist;
    samples.push({
      pos: pos.clone(),
      tangent: tangent.clone(),
      right: right.clone(),
      up: up.clone(),
      halfWidth,
      s,
      curvature,
      solid,
      boost,
      rails,
      loop: false
    });
  };

  // ---- pass 1: per-step targets, still piecewise constant ------------------
  const segments: Segment[] = [];
  let run: PathStep[] = [];
  const flush = () => {
    if (run.length > 0) {
      segments.push({ kind: 'path', steps: run });
      run = [];
    }
  };

  for (const piece of def.pieces) {
    const width = piece.width ?? DEFAULT_WIDTH;
    const pieceHalfWidth = width / 2;
    const pieceSolid = piece.kind !== 'gap';
    const pieceBoost = piece.boost === true;
    const pieceRails = piece.rails === true;

    switch (piece.kind) {
      case 'straight':
      case 'ramp': {
        const length = piece.length;
        const slope = piece.kind === 'straight' ? (piece.slope ?? 0) : piece.rise / Math.max(1, piece.length);
        const steps = Math.max(1, Math.round(length / SAMPLE_STEP));
        const ds = length / steps;
        const pitch = Math.atan(slope);

        for (let i = 0; i < steps; i++) {
          run.push({
            ds,
            yawRate: 0,
            pitch,
            bank: 0,
            halfWidth: pieceHalfWidth,
            solid: pieceSolid,
            boost: pieceBoost,
            rails: pieceRails
          });
        }
        break;
      }

      case 'curve': {
        const steps = Math.max(3, Math.round(piece.length / SAMPLE_STEP));
        const ds = piece.length / steps;
        const yawRate = piece.angle / piece.length;
        const pitch = Math.atan(piece.slope ?? 0);
        const bank = Math.sign(piece.angle) * (piece.bank ?? 0);
        // An authored bankRamp still shapes the target; the seam smoothing below
        // then widens it into a proper spiral.
        const ramp = Math.min(piece.bankRamp ?? 0, piece.length / 2);

        for (let i = 0; i < steps; i++) {
          const along = i * ds;
          const ease = ramp > 0 ? Math.min(smoothstep(along / ramp), smoothstep((piece.length - along) / ramp)) : 1;
          run.push({
            ds,
            yawRate,
            pitch,
            bank: bank * ease,
            halfWidth: pieceHalfWidth,
            solid: pieceSolid,
            boost: pieceBoost,
            rails: pieceRails
          });
        }
        break;
      }

      case 'gap': {
        const steps = Math.max(2, Math.round(piece.length / SAMPLE_STEP));
        const ds = piece.length / steps;
        for (let i = 0; i < steps; i++) {
          run.push({
            ds,
            yawRate: 0,
            pitch: 0,
            bank: 0,
            halfWidth: pieceHalfWidth,
            solid: false,
            boost: pieceBoost,
            rails: pieceRails
          });
        }
        break;
      }

      case 'loop': {
        flush();
        segments.push({
          kind: 'loop',
          radius: Math.max(6, piece.radius),
          drift: piece.drift ?? 7,
          halfWidth: pieceHalfWidth,
          rails: pieceRails
        });
        break;
      }
    }
  }
  flush();

  // ---- pass 2: smooth the seams, then integrate ----------------------------
  let seeded = false;
  for (const segment of segments) {
    if (segment.kind === 'loop') {
      const radius = segment.radius;
      const drift = segment.drift;
      const steps = Math.max(28, Math.round((Math.PI * 2 * radius) / SAMPLE_STEP));
      const dTheta = (Math.PI * 2) / steps;
      const e1 = heading(yaw, new THREE.Vector3());
      const origin = pos.clone();
      const spin = drift / (Math.PI * 2);

      halfWidth = segment.halfWidth;
      rails = segment.rails;
      solid = true;
      boost = false;

      for (let i = 1; i <= steps; i++) {
        const th = dTheta * i;
        const p = new THREE.Vector3()
          .copy(origin)
          .addScaledVector(e1, drift * (th / (Math.PI * 2)) + radius * Math.sin(th))
          .addScaledVector(WORLD_UP, radius * (1 - Math.cos(th)));

        const t = new THREE.Vector3()
          .copy(e1)
          .multiplyScalar(radius * Math.cos(th) + spin)
          .addScaledVector(WORLD_UP, radius * Math.sin(th))
          .normalize();
        const u = new THREE.Vector3()
          .copy(e1)
          .multiplyScalar(-Math.sin(th))
          .addScaledVector(WORLD_UP, Math.cos(th))
          .normalize();
        const r = new THREE.Vector3().crossVectors(t, u).normalize();

        const dist = p.distanceTo(pos);
        s += dist;
        pos.copy(p);
        samples.push({
          pos: pos.clone(),
          tangent: t,
          right: r,
          up: u,
          halfWidth,
          s,
          curvature: 0,
          solid: true,
          boost: false,
          rails,
          loop: true
        });
      }
      continue;
    }

    smoothRun(segment.steps);

    if (!seeded) {
      // The seed frame was pushed flat; give it the pitch the first step really
      // uses so the interpolated curve has no kink at s = 0.
      seeded = true;
      const pitch = segment.steps[0].pitch;
      const seed = samples[0];
      seed.tangent.copy(heading(0, tmpForward)).multiplyScalar(Math.cos(pitch)).addScaledVector(WORLD_UP, Math.sin(pitch)).normalize();
      seed.right.crossVectors(seed.tangent, WORLD_UP).normalize();
      seed.up.crossVectors(seed.right, seed.tangent).normalize();
    }

    let prevPitch = segment.steps[0].pitch;
    for (const step of segment.steps) {
      // The position advances along the heading at the middle of the step, so a
      // constant yaw rate traces an arc rather than a polygon. The pitch uses
      // the trapezoid rule for the same reason: the chord of a step then has the
      // mean slope of its two end tangents, which is exactly what a spline
      // through the samples expects. Advancing at the step's own pitch instead
      // leaves the chord steeper than both tangents and the interpolated curve
      // ripples once per sample.
      const pitchMid = (prevPitch + step.pitch) * 0.5;
      prevPitch = step.pitch;

      yaw += step.yawRate * step.ds * 0.5;
      heading(yaw, tmpForward);
      tmpMid.copy(tmpForward).multiplyScalar(Math.cos(pitchMid)).addScaledVector(WORLD_UP, Math.sin(pitchMid)).normalize();
      pos.addScaledVector(tmpMid, step.ds);
      yaw += step.yawRate * step.ds * 0.5;

      // The stored tangent has to be the one at the sample itself. Reusing the
      // mid-step heading would leave every tangent half a step ahead of its
      // position, which makes any spline through the samples ripple.
      heading(yaw, tmpForward);
      tmpTan.copy(tmpForward).multiplyScalar(Math.cos(step.pitch)).addScaledVector(WORLD_UP, Math.sin(step.pitch)).normalize();

      tmpRight.crossVectors(tmpTan, WORLD_UP).normalize();
      tmpUp.crossVectors(tmpRight, tmpTan).normalize();
      if (step.bank !== 0) {
        tmpRight.applyAxisAngle(tmpTan, -step.bank);
        tmpUp.crossVectors(tmpRight, tmpTan).normalize();
      }

      halfWidth = step.halfWidth;
      solid = step.solid;
      boost = step.boost;
      rails = step.rails;
      commit(tmpTan, tmpRight, tmpUp);
    }
  }

  smoothHalfWidth(samples);

  return samples;
}

/* --------------------------------------------------------------------------
   Gate helpers
   -------------------------------------------------------------------------- */

let labelCache: Map<string, THREE.CanvasTexture> | null = null;

function labelTexture(text: string, bg: string, fg: string): THREE.CanvasTexture {
  if (!labelCache) labelCache = new Map();
  const hit = labelCache.get(text);
  if (hit) return hit;

  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 160;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = fg;
  ctx.font = '800 86px Montserrat, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 4);
  ctx.globalAlpha = 0.25;
  ctx.fillStyle = fg;
  for (let i = 0; i < canvas.width; i += 64) {
    ctx.fillRect(i, 0, 26, 10);
    ctx.fillRect(i + 32, canvas.height - 10, 26, 10);
  }
  ctx.globalAlpha = 1;

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  labelCache.set(text, tex);
  return tex;
}

function frameQuaternion(sample: CenterlineSample): THREE.Quaternion {
  const m = new THREE.Matrix4().makeBasis(sample.right, sample.up, sample.tangent.clone().negate());
  return new THREE.Quaternion().setFromRotationMatrix(m);
}

function createGate(
  sample: CenterlineSample,
  label: string,
  color: number,
  height: number,
  bannerBg: string,
  bannerFg: string
): THREE.Group {
  const group = new THREE.Group();
  group.position.copy(sample.pos);
  group.quaternion.copy(frameQuaternion(sample));

  const postMat = paintedMetalMaterial(color);
  const half = sample.halfWidth + 1.4;
  const postGeo = new THREE.BoxGeometry(0.5, height, 0.5);

  const left = new THREE.Mesh(postGeo, postMat);
  left.position.set(-half, height / 2, 0);
  const right = new THREE.Mesh(postGeo, postMat);
  right.position.set(half, height / 2, 0);
  group.add(left, right);

  const beam = new THREE.Mesh(new THREE.BoxGeometry(half * 2 + 0.5, 0.45, 0.45), postMat);
  beam.position.set(0, height, 0);
  group.add(beam);

  // HDR light bar under the beam and on the post tops — the bloom pass turns
  // these into the glowing gantry you see from a distance.
  const stripMat = glowMaterial(color, 3.2);
  const strip = new THREE.Mesh(new THREE.BoxGeometry(half * 2 - 0.4, 0.09, 0.12), stripMat);
  strip.position.set(0, height - 0.3, 0);
  group.add(strip);

  for (const side of [-1, 1]) {
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.16, 0.56), stripMat);
    lamp.position.set(side * half, height + 0.31, 0);
    group.add(lamp);
  }

  const banner = new THREE.Mesh(
    new THREE.PlaneGeometry(half * 1.7, 2.3),
    new THREE.MeshBasicMaterial({
      map: labelTexture(label, bannerBg, bannerFg),
      transparent: true,
      side: THREE.DoubleSide
    })
  );
  banner.material.color.multiplyScalar(1.35);
  banner.position.set(0, height - 1.35, 0);
  group.add(banner);

  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh && mesh.material !== banner.material) mesh.castShadow = true;
  });

  return group;
}

function createCheckpointGate(sample: CenterlineSample, index: number): THREE.Group {
  const group = new THREE.Group();
  group.position.copy(sample.pos);
  group.quaternion.copy(frameQuaternion(sample));

  const color = 0x2ec4ff;
  const mat = new THREE.MeshStandardMaterial({
    color,
    emissive: new THREE.Color(color),
    emissiveIntensity: 1.1,
    roughness: 0.35,
    metalness: 0.6
  });
  const half = sample.halfWidth + 1.1;

  for (const sign of [-1, 1]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.28, 4.4, 0.28), mat);
    post.position.set(sign * half, 2.2, 0);
    post.castShadow = true;
    group.add(post);
  }

  const beam = new THREE.Mesh(new THREE.BoxGeometry(half * 2 + 0.28, 0.28, 0.28), mat);
  beam.position.set(0, 4.4, 0);
  beam.castShadow = true;
  group.add(beam);

  const curtain = new THREE.Mesh(
    new THREE.PlaneGeometry(half * 1.9, 3.6),
    new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.09,
      depthWrite: false,
      side: THREE.DoubleSide
    })
  );
  curtain.position.set(0, 2.2, 0);
  group.add(curtain);

  const numberMat = new THREE.MeshBasicMaterial({
    map: labelTexture(`CP ${index + 1}`, 'rgba(10,20,32,0.9)', '#7fe4ff'),
    transparent: true,
    side: THREE.DoubleSide
  });
  numberMat.color.multiplyScalar(1.3);
  const number = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 0.6), numberMat);
  number.position.set(0, 3.85, 0.02);
  group.add(number);

  return group;
}

/* --------------------------------------------------------------------------
   Track assembly
   -------------------------------------------------------------------------- */

function sampleIndexAtS(samples: CenterlineSample[], s: number): number {
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].s <= s) lo = mid;
    else hi = mid;
  }
  return Math.abs(samples[lo].s - s) <= Math.abs(samples[hi].s - s) ? lo : hi;
}

function paintGeo(geo: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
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

/** A box stretched between two points — used for beams and stay cables. */
function strut(a: THREE.Vector3, b: THREE.Vector3, width: number, color: THREE.Color): THREE.BufferGeometry {
  const dir = new THREE.Vector3().subVectors(b, a);
  const length = Math.max(0.02, dir.length());
  const geo = new THREE.BoxGeometry(width, length, width);
  geo.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(WORLD_UP, dir.normalize()));
  geo.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  return paintGeo(geo, color);
}

/** Box-project UVs from world space so merged props tile at a fixed density. */
function worldUv(geo: THREE.BufferGeometry, tile: number) {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const nor = geo.attributes.normal as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const nx = Math.abs(nor.getX(i));
    const ny = Math.abs(nor.getY(i));
    const nz = Math.abs(nor.getZ(i));
    if (ny >= nx && ny >= nz) uv.setXY(i, pos.getX(i) / tile, pos.getZ(i) / tile);
    else if (nx >= nz) uv.setXY(i, pos.getZ(i) / tile, pos.getY(i) / tile);
    else uv.setXY(i, pos.getX(i) / tile, pos.getY(i) / tile);
  }
  uv.needsUpdate = true;
}


function createBridge(samples: CenterlineSample[], def: TrackDef, accent: THREE.Color): THREE.Group {
  const group = new THREE.Group();
  group.name = 'bridge';
  const geometries: THREE.BufferGeometry[] = [];
  const beacons: THREE.BufferGeometry[] = [];
  const total = samples[samples.length - 1].s;
  const waterY = def.groundY;
  const concrete = new THREE.Color(def.palette.rail).multiplyScalar(0.55);
  const cable = new THREE.Color(0xdfe6ee);

  for (let s = PYLON_STEP * 0.5; s < total; s += PYLON_STEP) {
    const frame = samples[sampleIndexAtS(samples, s)];
    // Wall-style corners are cantilevered — a vertical column there would hang
    // in mid-air beside the tilted deck.
    if (frame.up.y < 0.62) continue;
    const columnHeight = frame.pos.y - 2.6 - waterY;
    if (columnHeight < 6) continue;

    const lateral = new THREE.Vector3(frame.right.x, 0, frame.right.z).normalize();
    const tops: THREE.Vector3[] = [];
    for (const side of [-1, 1]) {
      const x = frame.pos.x + lateral.x * side * (frame.halfWidth + 1.5);
      const z = frame.pos.z + lateral.z * side * (frame.halfWidth + 1.5);
      const column = new THREE.BoxGeometry(2.1, columnHeight, 2.1);
      column.translate(x, waterY + columnHeight / 2, z);
      geometries.push(paintGeo(column, concrete));
      tops.push(new THREE.Vector3(x, frame.pos.y - 2.9, z));
    }
    geometries.push(strut(tops[0], tops[1], 1.3, concrete));
  }

  for (let s = TOWER_STEP * 0.5; s < total; s += TOWER_STEP) {
    const frame = samples[sampleIndexAtS(samples, s)];
    if (frame.up.y < 0.62) continue;
    const towerHeight = 34;
    const lateral = new THREE.Vector3(frame.right.x, 0, frame.right.z).normalize();
    const tops: THREE.Vector3[] = [];

    for (const side of [-1, 1]) {
      const x = frame.pos.x + lateral.x * side * (frame.halfWidth + 2.4);
      const z = frame.pos.z + lateral.z * side * (frame.halfWidth + 2.4);
      const tower = new THREE.BoxGeometry(2.4, towerHeight, 2.4);
      tower.translate(x, frame.pos.y + towerHeight / 2 - 1, z);
      geometries.push(paintGeo(tower, concrete));
      tops.push(new THREE.Vector3(x, frame.pos.y + towerHeight - 1, z));

      const base = new THREE.Vector3(x, waterY + (frame.pos.y - 2.6 - waterY) * 0.5, z);
      geometries.push(strut(base, new THREE.Vector3(x, frame.pos.y, z), 1.1, concrete));

      // Aviation beacon on the mast head.
      const beacon = new THREE.BoxGeometry(0.9, 0.5, 0.9);
      beacon.translate(x, frame.pos.y + towerHeight - 0.2, z);
      beacons.push(beacon);
    }

    geometries.push(strut(tops[0], tops[1], 1.7, concrete));

    for (const side of [-1, 1]) {
      const top = tops[side === -1 ? 0 : 1];
      for (const offset of [-84, -46, 46, 84]) {
        const anchorS = Math.min(total - 1, Math.max(1, s + offset));
        const anchorFrame = samples[sampleIndexAtS(samples, anchorS)];
        const anchorLateral = new THREE.Vector3(anchorFrame.right.x, 0, anchorFrame.right.z).normalize();
        const anchor = anchorFrame.pos
          .clone()
          .addScaledVector(anchorLateral, side * (anchorFrame.halfWidth + 1.4))
          .addScaledVector(anchorFrame.up, 0.15);
        geometries.push(strut(top, anchor, 0.24, cable));
      }
    }
  }

  if (geometries.length === 0) return group;

  const merged = mergeGeometries(geometries, false);
  for (const geometry of geometries) geometry.dispose();
  if (!merged) return group;

  merged.computeVertexNormals();
  worldUv(merged, SURFACE_TILE);
  merged.computeBoundingSphere();
  const mesh = new THREE.Mesh(merged, concreteMaterial());
  mesh.name = 'bridge-merged';
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);

  if (beacons.length > 0) {
    const beaconMesh = new THREE.Mesh(mergeGeometries(beacons, false)!, glowMaterial(accent, 3.2));
    beaconMesh.name = 'bridge-beacons';
    group.add(beaconMesh);
    for (const geometry of beacons) geometry.dispose();
  }
  return group;
}

export function buildTrack(def: TrackDef): BuiltTrack {
  const samples = buildCenterline(def);
  const totalLength = samples[samples.length - 1].s;
  const query = new TrackQuery(samples);

  const group = new THREE.Group();
  group.name = `track:${def.id}`;

  const roadColor = new THREE.Color(def.palette.road);
  const roadDark = roadColor.clone().multiplyScalar(0.6);
  const curbA = new THREE.Color(def.palette.curbA);
  const curbB = new THREE.Color(def.palette.curbB);
  const railColor = new THREE.Color(def.palette.rail);
  const accent = new THREE.Color(def.palette.accent);
  const accentDim = accent.clone().multiplyScalar(0.32);
  const stripColor = accent.clone().multiplyScalar(0.55);
  const white = new THREE.Color(0xf2f4f7);
  const black = new THREE.Color(0x14181f);
  const lineWhite = new THREE.Color(0xe6eaef);

  const road: SurfaceData = { position: [], color: [], uv: [], normal: [] };
  const concrete: SurfaceData = { position: [], color: [], uv: [], normal: [] };
  const metal: SurfaceData = { position: [], color: [], uv: [], normal: [] };
  const glow: SurfaceData = { position: [], color: [], uv: [], normal: [] };
  const paint: SurfaceData = { position: [], color: [], uv: [], normal: [] };

  const CURB_W = 0.95;
  const SKIRT = 2.4;
  const BARRIER_H = 0.95;
  const BARRIER_W = 0.34;
  const LINE_W = 0.17;
  const EDGE_INSET = 0.5;
  const DASH_PERIOD = 9;
  const DASH_LENGTH = 3.4;

  const edge = (sample: CenterlineSample, offset: number, lift: number) =>
    sample.pos.clone().addScaledVector(sample.right, offset).addScaledVector(sample.up, lift);

  const uvAt = (offset: number, s: number): Uv => [offset / SURFACE_TILE, s / SURFACE_TILE];

  /** Linear blend of two neighbouring centreline samples. */
  const frameBetween = (a: CenterlineSample, b: CenterlineSample, t: number) => ({
    pos: a.pos.clone().lerp(b.pos, t),
    right: a.right.clone().lerp(b.right, t).normalize(),
    up: a.up.clone().lerp(b.up, t).normalize()
  });

  /** Flat ribbon between two frames, `offL`..`offR` across the road. */
  const ribbon = (
    data: SurfaceData,
    fa: { pos: THREE.Vector3; right: THREE.Vector3; up: THREE.Vector3 },
    fb: { pos: THREE.Vector3; right: THREE.Vector3; up: THREE.Vector3 },
    offL: number,
    offR: number,
    lift: number,
    color: THREE.Color
  ) => {
    const p0 = fa.pos.clone().addScaledVector(fa.right, offL).addScaledVector(fa.up, lift);
    const p1 = fa.pos.clone().addScaledVector(fa.right, offR).addScaledVector(fa.up, lift);
    const p2 = fb.pos.clone().addScaledVector(fb.right, offR).addScaledVector(fb.up, lift);
    const p3 = fb.pos.clone().addScaledVector(fb.right, offL).addScaledVector(fb.up, lift);
    addQuad(data, p0, p1, p2, p3, color, UV0, UV0, UV0, UV0, fa.up, fa.up, fb.up, fb.up);
  };

  // Collapsible decks are drawn by the hazard field instead, so the static
  // road strip must not leave a fixed floor underneath them.
  const deckRanges = collapseRanges(def.hazards);
  const onDeck = (s: number) => deckRanges.some((range) => s > range.from - 0.7 && s < range.to + 0.7);

  for (let i = 0; i < samples.length - 1; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    if (!a.solid || !b.solid) continue;
    if (onDeck(a.s) || onDeck(b.s)) continue;

    const aw = a.halfWidth;
    const bw = b.halfWidth;

    // Tarmac — smooth normals straight from the centreline frame so the
    // specular highlight flows through the corners instead of faceting.
    const aIL = edge(a, -aw, 0);
    const aIR = edge(a, aw, 0);
    const bIR = edge(b, bw, 0);
    const bIL = edge(b, -bw, 0);
    addQuad(
      road,
      aIL,
      aIR,
      bIR,
      bIL,
      white,
      uvAt(-aw, a.s),
      uvAt(aw, a.s),
      uvAt(bw, b.s),
      uvAt(-bw, b.s),
      a.up,
      a.up,
      b.up,
      b.up
    );

    // Kerbs (alternating every ~4.5 m)
    const curbColor = Math.floor(a.s / 4.5) % 2 === 0 ? curbA : curbB;
    const aOutL = edge(a, -(aw + CURB_W), 0.06);
    const aInL = edge(a, -aw, 0.06);
    const bOutL = edge(b, -(bw + CURB_W), 0.06);
    const bInL = edge(b, -bw, 0.06);
    addQuad(
      concrete,
      aOutL,
      aInL,
      bInL,
      bOutL,
      curbColor,
      uvAt(-(aw + CURB_W), a.s),
      uvAt(-aw, a.s),
      uvAt(-bw, b.s),
      uvAt(-(bw + CURB_W), b.s),
      a.up,
      a.up,
      b.up,
      b.up
    );

    const aInR = edge(a, aw, 0.06);
    const aOutR = edge(a, aw + CURB_W, 0.06);
    const bInR = edge(b, bw, 0.06);
    const bOutR = edge(b, bw + CURB_W, 0.06);
    addQuad(
      concrete,
      aInR,
      aOutR,
      bOutR,
      bInR,
      curbColor,
      uvAt(aw, a.s),
      uvAt(aw + CURB_W, a.s),
      uvAt(bw + CURB_W, b.s),
      uvAt(bw, b.s),
      a.up,
      a.up,
      b.up,
      b.up
    );

    // Side skirts so the road reads as a solid slab from below
    const aDownL = aOutL.clone().addScaledVector(a.up, -SKIRT);
    const bDownL = bOutL.clone().addScaledVector(b.up, -SKIRT);
    addQuad(
      concrete,
      aOutL,
      bOutL,
      bDownL,
      aDownL,
      roadDark,
      uvAt(-(aw + CURB_W), a.s),
      uvAt(-(bw + CURB_W), b.s),
      uvAt(-(bw + CURB_W), b.s - SKIRT),
      uvAt(-(aw + CURB_W), a.s - SKIRT)
    );

    const aDownR = aOutR.clone().addScaledVector(a.up, -SKIRT);
    const bDownR = bOutR.clone().addScaledVector(b.up, -SKIRT);
    addQuad(
      concrete,
      aOutR,
      bOutR,
      bDownR,
      aDownR,
      roadDark,
      uvAt(aw + CURB_W, a.s),
      uvAt(bw + CURB_W, b.s),
      uvAt(bw + CURB_W, b.s - SKIRT),
      uvAt(aw + CURB_W, a.s - SKIRT)
    );

    // Solid barrier with a steel cap and an HDR light strip
    if (a.rails) {
      for (const side of [-1, 1]) {
        const aIn = edge(a, side * (aw + CURB_W), 0.06);
        const bIn = edge(b, side * (bw + CURB_W), 0.06);
        const aTop = edge(a, side * (aw + CURB_W), BARRIER_H);
        const bTop = edge(b, side * (bw + CURB_W), BARRIER_H);
        const aCap = edge(a, side * (aw + CURB_W + BARRIER_W), BARRIER_H);
        const bCap = edge(b, side * (bw + CURB_W + BARRIER_W), BARRIER_H);
        const aBack = edge(a, side * (aw + CURB_W + BARRIER_W), -SKIRT);
        const bBack = edge(b, side * (bw + CURB_W + BARRIER_W), -SKIRT);

        addQuad(
          concrete,
          aIn,
          bIn,
          bTop,
          aTop,
          railColor,
          uvAt(aw, a.s),
          uvAt(bw, b.s),
          uvAt(bw, b.s + BARRIER_H),
          uvAt(aw, a.s + BARRIER_H)
        );
        addQuad(metal, aTop, bTop, bCap, aCap, railColor);
        addQuad(
          concrete,
          aCap,
          bCap,
          bBack,
          aBack,
          roadDark,
          uvAt(aw + BARRIER_W, a.s),
          uvAt(bw + BARRIER_W, b.s),
          uvAt(bw + BARRIER_W, b.s - SKIRT),
          uvAt(aw + BARRIER_W, a.s - SKIRT)
        );

        const aS0 = edge(a, side * (aw + CURB_W - 0.03), BARRIER_H - 0.24);
        const aS1 = edge(a, side * (aw + CURB_W - 0.03), BARRIER_H - 0.12);
        const bS0 = edge(b, side * (bw + CURB_W - 0.03), BARRIER_H - 0.24);
        const bS1 = edge(b, side * (bw + CURB_W - 0.03), BARRIER_H - 0.12);
        addQuad(glow, aS0, bS0, bS1, aS1, stripColor);
      }
    }

    // Boost pads (striped so they read as a speed surface)
    if (a.boost) {
      const lift = 0.05;
      const aBL = a.pos.clone().addScaledVector(a.right, -aw * 0.84).addScaledVector(a.up, lift);
      const aBR = a.pos.clone().addScaledVector(a.right, aw * 0.84).addScaledVector(a.up, lift);
      const bBR = b.pos.clone().addScaledVector(b.right, bw * 0.84).addScaledVector(b.up, lift);
      const bBL = b.pos.clone().addScaledVector(b.right, -bw * 0.84).addScaledVector(b.up, lift);
      const stripe = Math.floor(a.s / 3.2) % 2 === 0 ? accent : accentDim;
      addQuad(glow, aBL, aBR, bBR, bBL, stripe, UV0, UV0, UV0, UV0, a.up, a.up, b.up, b.up);
    }

    // Painted edge lines
    for (const side of [-1, 1]) {
      const aOff = side * (aw - EDGE_INSET);
      const bOff = side * (bw - EDGE_INSET);
      addQuad(
        paint,
        edge(a, aOff - LINE_W / 2, 0.025),
        edge(a, aOff + LINE_W / 2, 0.025),
        edge(b, bOff + LINE_W / 2, 0.025),
        edge(b, bOff - LINE_W / 2, 0.025),
        lineWhite,
        UV0,
        UV0,
        UV0,
        UV0,
        a.up,
        a.up,
        b.up,
        b.up
      );
    }

    // Dashed centre line
    if (!a.boost) {
      const span = b.s - a.s;
      for (let k = Math.ceil(a.s / DASH_PERIOD); k * DASH_PERIOD < b.s; k++) {
        const from = Math.max(a.s, k * DASH_PERIOD);
        const to = Math.min(b.s, k * DASH_PERIOD + DASH_LENGTH);
        if (to - from < 0.08 || span < 1e-4) continue;
        const fa = frameBetween(a, b, (from - a.s) / span);
        const fb = frameBetween(a, b, (to - a.s) / span);
        ribbon(paint, fa, fb, -LINE_W * 0.6, LINE_W * 0.6, 0.025, lineWhite);
      }
    }
  }

  const roadMesh = toMesh(road, roadMaterial(def.palette.road));
  roadMesh.name = 'track-road';
  group.add(roadMesh);

  const concreteMesh = toMesh(concrete, concreteMaterial());
  concreteMesh.name = 'track-concrete';
  concreteMesh.castShadow = true;
  group.add(concreteMesh);

  if (metal.position.length > 0) {
    const metalMesh = toMesh(metal, metalMaterial(def.palette.rail, 0.32, 0.9));
    metalMesh.name = 'track-rail-cap';
    metalMesh.castShadow = true;
    group.add(metalMesh);
  }

  if (glow.position.length > 0) {
    const glowMesh = toMesh(glow, glowVertexMaterial(2.3));
    glowMesh.name = 'track-glow';
    glowMesh.receiveShadow = false;
    group.add(glowMesh);
  }

  // Start / finish line paint
  const paintLine = (sample: CenterlineSample) => {
    const cols = 12;
    const step = (sample.halfWidth * 2) / cols;
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < cols; col++) {
        const c = (row + col) % 2 === 0 ? white : black;
        const x0 = -sample.halfWidth + col * step;
        const x1 = x0 + step;
        const z0 = row * 0.7;
        const z1 = z0 + 0.7;
        const v0 = sample.pos.clone().addScaledVector(sample.right, x0).addScaledVector(sample.tangent, z0).addScaledVector(sample.up, 0.05);
        const v1 = sample.pos.clone().addScaledVector(sample.right, x1).addScaledVector(sample.tangent, z0).addScaledVector(sample.up, 0.05);
        const v2 = sample.pos.clone().addScaledVector(sample.right, x1).addScaledVector(sample.tangent, z1).addScaledVector(sample.up, 0.05);
        const v3 = sample.pos.clone().addScaledVector(sample.right, x0).addScaledVector(sample.tangent, z1).addScaledVector(sample.up, 0.05);
        addQuad(paint, v0, v1, v2, v3, c, UV0, UV0, UV0, UV0, sample.up, sample.up, sample.up, sample.up);
      }
    }
  };
  const startIndex = sampleIndexAtS(samples, 58);
  paintLine(samples[startIndex]);
  paintLine(samples[samples.length - 2]);
  const paintMesh = toMesh(paint, paintMaterial());
  paintMesh.name = 'track-paint';
  group.add(paintMesh);

  // Gates
  group.add(createGate(samples[startIndex], 'START', 0xff5a3c, 6.4, '#ff5a3c', '#1b0603'));
  group.add(
    createGate(samples[samples.length - 2], 'FINISH', 0xffc93c, 6.6, '#ffc93c', '#241404')
  );

  // Checkpoints
  const checkpoints = def.checkpoints
    .map((f) => Math.max(12, Math.min(totalLength - 12, f * totalLength)))
    .sort((x, y) => x - y);

  checkpoints.forEach((cpS, index) => {
    group.add(createCheckpointGate(samples[sampleIndexAtS(samples, cpS)], index));
  });

  // Bounds — computed before the scenery so distant peaks can be pushed
  // outside the circuit instead of being spread around the world origin.
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  for (const sample of samples) {
    min.min(sample.pos);
    max.max(sample.pos);
  }
  const center = min.clone().add(max).multiplyScalar(0.5);
  let radius = 0;
  for (const sample of samples) {
    radius = Math.max(radius, sample.pos.distanceTo(center));
  }
  const bounds = { center, radius };

  // Ground
  const ocean = def.scenery.style === 'ocean';
  let water: WaterSurface | null = null;
  if (ocean) {
    // The circuit floats above the sea on pylons; the swell itself is shaded
    // by the water shader.
    const environment = def.environment ?? DEFAULT_ENVIRONMENT;
    water = createWater(5400, {
      deep: new THREE.Color(def.palette.ground).multiplyScalar(0.22),
      shallow: new THREE.Color(def.palette.ground).multiplyScalar(0.85),
      skyTop: def.palette.skyTop,
      skyBottom: def.palette.skyBottom,
      sun: def.palette.sun,
      sunDirection: sunDirection(environment.sunElevation, environment.sunAzimuth)
    });
    water.mesh.position.y = def.groundY;
    group.add(water.mesh);

    group.add(createBridge(samples, def, accent));
  } else {
    // 220 segments ≈ 24.5 m cells, small enough that the carved road shelf is
    // actually sampled and never spans a whole terrain triangle.
    const groundGeo = new THREE.PlaneGeometry(5400, 5400, 220, 220);
    groundGeo.rotateX(-Math.PI / 2);
    const positions = groundGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < positions.count; i++) {
      const x = positions.getX(i);
      const z = positions.getZ(i);
      positions.setY(i, carvedGroundHeight(x, z, query, def.groundY));
    }
    groundGeo.computeVertexNormals();

    // Biome colouring: the palette colour is the base, altitude lightens it,
    // steep faces turn to rock and a low-frequency noise breaks up the rest.
    const normals = groundGeo.attributes.normal as THREE.BufferAttribute;
    const uvs = groundGeo.attributes.uv as THREE.BufferAttribute;
    const colors = new Float32Array(positions.count * 3);
    const base = new THREE.Color(def.palette.ground);
    const low = base.clone().multiplyScalar(0.68);
    const high = base.clone().lerp(new THREE.Color(0xffffff), 0.42);
    const rock = new THREE.Color(def.palette.rail).lerp(new THREE.Color(0x4a4d52), 0.6);
    const tint = new THREE.Color();
    for (let i = 0; i < positions.count; i++) {
      const x = positions.getX(i);
      const z = positions.getZ(i);
      const h = positions.getY(i);
      const slope = 1 - normals.getY(i);
      const noise = valueNoise(x * 0.021, z * 0.021) * 0.6 + valueNoise(x * 0.083, z * 0.083) * 0.4;

      tint.copy(base);
      tint.lerp(low, Math.min(0.6, Math.max(0, -h / 26)));
      tint.lerp(high, Math.min(0.55, Math.max(0, (h - 14) / 46)));
      tint.lerp(rock, smoothstep((slope - 0.15) / 0.28));
      tint.multiplyScalar(0.84 + noise * 0.3);

      colors[i * 3] = tint.r;
      colors[i * 3 + 1] = tint.g;
      colors[i * 3 + 2] = tint.b;
      uvs.setXY(i, x / 7, z / 7);
    }
    groundGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    groundGeo.computeBoundingSphere();

    const ground = new THREE.Mesh(groundGeo, terrainMaterial());
    ground.position.y = def.groundY;
    ground.name = 'ground';
    ground.receiveShadow = true;
    group.add(ground);
  }

  // Scenery
  group.add(createScenery(def, samples, query, bounds));

  // Timed obstacles
  const hazards = def.hazards && def.hazards.length > 0 ? createHazards(def.hazards, query, def.palette) : null;
  if (hazards) group.add(hazards.group);

  // A fall into the sea is caught by the water crash at the surface, so the
  // safety net only has to sit below it.
  const killY = ocean ? def.groundY - 12 : min.y - 55;

  return {
    def,
    group,
    samples,
    totalLength,
    query,
    checkpoints,
    start: samples[0],
    finish: samples[samples.length - 1],
    killY,
    center,
    radius: radius + 30,
    hazards,
    waterY: ocean ? def.groundY : null,
    surfaceSolidAt: (s: number) => (hazards ? hazards.solidAt(s) : true),
    update: (dt: number) => {
      water?.update(dt);
    }
  };
}

export function disposeTrack(track: BuiltTrack) {
  track.group.traverse((obj: THREE.Object3D) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) {
      mesh.geometry.dispose();
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) material.dispose();
    }
  });
}
