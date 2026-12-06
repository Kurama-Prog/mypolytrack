import * as THREE from 'three';
import type { CenterlineSample, LocalFrame, SurfaceHit } from './types';

/** Uniform Catmull-Rom through four points, used to blend the bank smoothly. */
function catmullRom(
  p0: THREE.Vector3,
  p1: THREE.Vector3,
  p2: THREE.Vector3,
  p3: THREE.Vector3,
  t: number,
  out: THREE.Vector3
): THREE.Vector3 {
  const t2 = t * t;
  const t3 = t2 * t;
  const w0 = -0.5 * t3 + t2 - 0.5 * t;
  const w1 = 1.5 * t3 - 2.5 * t2 + 1;
  const w2 = -1.5 * t3 + 2 * t2 + 0.5 * t;
  const w3 = 0.5 * t3 - 0.5 * t2;
  return out.set(
    p0.x * w0 + p1.x * w1 + p2.x * w2 + p3.x * w3,
    p0.y * w0 + p1.y * w1 + p2.y * w2 + p3.y * w3,
    p0.z * w0 + p1.z * w1 + p2.z * w2 + p3.z * w3
  );
}

/**
 * Spatial hash over the track centreline. Every query is O(1) in practice
 * because the bucket size is larger than the sample spacing.
 *
 * Both `frameAtS` and `nearest` interpolate *along* the centreline with a cubic
 * Hermite curve. Snapping to the nearest sample — or blending two samples
 * linearly — makes the car follow a polyline, so its heading and its height
 * above the road change in steps at every sample, which reads as vibration.
 */
export class TrackQuery {
  readonly samples: CenterlineSample[];
  private readonly cell = 18;
  private readonly buckets = new Map<number, number[]>();

  constructor(samples: CenterlineSample[]) {
    this.samples = samples;
    for (let i = 0; i < samples.length; i++) {
      const p = samples[i].pos;
      const key = this.key(Math.floor(p.x / this.cell), Math.floor(p.z / this.cell));
      const bucket = this.buckets.get(key);
      if (bucket) bucket.push(i);
      else this.buckets.set(key, [i]);
    }
  }

  private key(ix: number, iz: number): number {
    return ix * 73856093 + iz * 19349663;
  }

  private nearestIndex(x: number, y: number, z: number): number {
    const gx = Math.floor(x / this.cell);
    const gz = Math.floor(z / this.cell);
    let best = -1;
    let bestDist = Infinity;

    for (let radius = 0; radius <= 3; radius++) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (radius > 0 && Math.abs(dx) !== radius && Math.abs(dz) !== radius) continue;
          const bucket = this.buckets.get(this.key(gx + dx, gz + dz));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const i = bucket[k];
            const p = this.samples[i].pos;
            const ddx = p.x - x;
            const ddy = p.y - y;
            const ddz = p.z - z;
            // Height aware so stacked sections (loops) resolve correctly.
            const d2 = ddx * ddx + ddy * ddy * 1.6 + ddz * ddz;
            if (d2 < bestDist) {
              bestDist = d2;
              best = i;
            }
          }
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  /**
   * Finds the track surface below / around a world position.
   * Returns null when the position is far away from any track segment.
   */
  nearest(x: number, y: number, z: number): SurfaceHit | null {
    const samples = this.samples;
    const start = this.nearestIndex(x, y, z);
    if (start < 0) return null;

    // Project onto the two segments that touch the closest sample and keep the
    // nearer one, so the answer slides continuously along the road instead of
    // jumping from sample to sample.
    let bestLo = -1;
    let bestT = 0;
    let bestDist = Infinity;
    for (let lo = start - 1; lo <= start; lo++) {
      const hi = lo + 1;
      if (lo < 0 || hi >= samples.length) continue;
      const a = samples[lo].pos;
      const b = samples[hi].pos;
      const abx = b.x - a.x;
      const aby = b.y - a.y;
      const abz = b.z - a.z;
      const len2 = abx * abx + aby * aby + abz * abz;
      let t = len2 > 1e-9 ? ((x - a.x) * abx + (y - a.y) * aby + (z - a.z) * abz) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = a.x + abx * t - x;
      const py = a.y + aby * t - y;
      const pz = a.z + abz * t - z;
      const d2 = px * px + py * py + pz * pz;
      if (d2 < bestDist) {
        bestDist = d2;
        bestLo = lo;
        bestT = t;
      }
    }

    if (bestLo < 0) {
      const sample = samples[start];
      const rel = new THREE.Vector3(x - sample.pos.x, y - sample.pos.y, z - sample.pos.z);
      return { ...this.copyFrame(sample), n: rel.dot(sample.right), height: rel.dot(sample.up) };
    }

    const a = samples[bestLo];
    const b = samples[bestLo + 1];
    const frame = this.interpolate(bestLo, bestLo + 1, bestT, a.s + (b.s - a.s) * bestT);
    const rel = new THREE.Vector3(x - frame.pos.x, y - frame.pos.y, z - frame.pos.z);

    return {
      ...frame,
      // Signed distance along the road normal: works for ramps and loops.
      n: rel.dot(frame.right),
      height: rel.dot(frame.up)
    };
  }

  /** Interpolated local frame at an arc-length position. */
  frameAtS(s: number): LocalFrame {
    const samples = this.samples;
    let lo = 0;
    let hi = samples.length - 1;

    if (s <= samples[0].s) return this.copyFrame(samples[0]);
    if (s >= samples[hi].s) return this.copyFrame(samples[hi]);

    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].s <= s) lo = mid;
      else hi = mid;
    }

    const a = samples[lo];
    const b = samples[hi];
    const span = b.s - a.s;
    const t = span > 1e-5 ? (s - a.s) / span : 0;

    return this.interpolate(lo, hi, t, s);
  }

  /**
   * Cubic Hermite frame between two neighbouring samples.
   *
   * The position is interpolated with the samples' own unit tangents as the
   * Hermite slopes, which keeps the curve C1 *and* makes its heading at every
   * sample exactly the stored tangent. Deriving the slopes from neighbouring
   * positions instead (plain Catmull-Rom) lags the true tangent by half a
   * sample of turn, which shows up as ripples in the curvature of tight
   * sections such as the vertical loops. The bank is blended with a
   * Catmull-Rom through the neighbouring up vectors, and the frame is
   * re-orthonormalised so it can never drift.
   */
  private interpolate(lo: number, hi: number, t: number, s: number): LocalFrame {
    const samples = this.samples;
    const a = samples[lo];
    const b = samples[hi];
    const span = Math.max(1e-5, b.s - a.s);

    const prev = samples[lo > 0 ? lo - 1 : lo];
    const next = samples[hi < samples.length - 1 ? hi + 1 : hi];

    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;

    const m0x = a.tangent.x * span;
    const m0y = a.tangent.y * span;
    const m0z = a.tangent.z * span;
    const m1x = b.tangent.x * span;
    const m1y = b.tangent.y * span;
    const m1z = b.tangent.z * span;

    const pos = new THREE.Vector3(
      h00 * a.pos.x + h10 * m0x + h01 * b.pos.x + h11 * m1x,
      h00 * a.pos.y + h10 * m0y + h01 * b.pos.y + h11 * m1y,
      h00 * a.pos.z + h10 * m0z + h01 * b.pos.z + h11 * m1z
    );

    // Derivative of the same curve, so the heading never kinks.
    const dh00 = 6 * t2 - 6 * t;
    const dh10 = 3 * t2 - 4 * t + 1;
    const dh01 = -6 * t2 + 6 * t;
    const dh11 = 3 * t2 - 2 * t;
    const tangent = new THREE.Vector3(
      dh00 * a.pos.x + dh10 * m0x + dh01 * b.pos.x + dh11 * m1x,
      dh00 * a.pos.y + dh10 * m0y + dh01 * b.pos.y + dh11 * m1y,
      dh00 * a.pos.z + dh10 * m0z + dh01 * b.pos.z + dh11 * m1z
    );
    if (tangent.lengthSq() < 1e-10) tangent.copy(a.tangent);
    tangent.normalize();

    const up = catmullRom(prev.up, a.up, b.up, next.up, t, new THREE.Vector3());
    if (up.lengthSq() < 1e-10) up.copy(a.up);
    up.normalize();
    const right = new THREE.Vector3().crossVectors(tangent, up);
    if (right.lengthSq() < 1e-10) right.copy(a.right);
    right.normalize();
    up.crossVectors(right, tangent).normalize();

    return {
      pos,
      tangent,
      right,
      up,
      halfWidth: a.halfWidth + (b.halfWidth - a.halfWidth) * t,
      s,
      curvature: a.curvature + (b.curvature - a.curvature) * t,
      solid: a.solid && b.solid,
      boost: a.boost || b.boost,
      rails: a.rails || b.rails,
      loop: a.loop || b.loop
    };
  }

  private copyFrame(sample: CenterlineSample): LocalFrame {
    return {
      pos: sample.pos.clone(),
      tangent: sample.tangent.clone(),
      right: sample.right.clone(),
      up: sample.up.clone(),
      halfWidth: sample.halfWidth,
      s: sample.s,
      curvature: sample.curvature,
      solid: sample.solid,
      boost: sample.boost,
      rails: sample.rails,
      loop: sample.loop
    };
  }
}
