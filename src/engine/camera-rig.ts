import * as THREE from 'three';

const WORLD_UP = new THREE.Vector3(0, 1, 0);

function smoothstep(t: number): number {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

/** Minimum height the camera keeps above the ground. */
const GROUND_CLEARANCE = 1.4;
/** How much air must exist between the sight line and the terrain. */
const SIGHT_CLEARANCE = 0.9;
/** Highest lift the rig will apply before it starts pulling in instead. */
const MAX_LIFT = 5.5;
const LIFT_STEP = 0.5;
const SIGHT_SAMPLES = 10;
const MIN_PULL = 0.7;
/** Seconds a lower camera position must stay clear before the rig drops to it. */
const LIFT_HOLD = 0.6;

export interface CameraTarget {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  speed: number;
  /** Signed speed along the heading; lets the rig cancel its own lag. */
  forwardSpeed?: number;
  /** Boost pad active — widens the lens and adds a little shake. */
  boosting?: boolean;
  /** Inside a vertical loop — the rig locks onto the car instead of smoothing. */
  looping?: boolean;
}

/** Analytic terrain sampler used to keep the chase camera out of the ground. */
export interface GroundProbe {
  heightAt(x: number, z: number): number;
}

export class CameraRig {
  private readonly desired = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly smoothLook = new THREE.Vector3();
  private readonly smoothUp = new THREE.Vector3(0, 1, 0);
  private readonly forward = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();
  private readonly probeEye = new THREE.Vector3();
  private readonly probePoint = new THREE.Vector3();
  private readonly menuPos = new THREE.Vector3();
  private initialised = false;
  private lift = 0;
  private pull = 1;
  private liftGoal = 0;
  private pullGoal = 1;
  private liftHold = 0;
  private time = 0;
  private boost = 0;
  private trauma = 0;
  private loopBlend = 0;

  /** True when nothing on the way from the look target to the eye blocks it. */
  private sightClear(ground: GroundProbe, lift: number, pull: number): boolean {
    const eye = this.probeEye.copy(this.desired).lerp(this.look, 1 - pull);
    eye.y += lift;

    const eyeGround = ground.heightAt(eye.x, eye.z);
    if (eye.y < eyeGround + GROUND_CLEARANCE) eye.y = eyeGround + GROUND_CLEARANCE;

    for (let i = 1; i <= SIGHT_SAMPLES; i++) {
      this.probePoint.copy(this.look).lerp(eye, i / SIGHT_SAMPLES);
      const height = ground.heightAt(this.probePoint.x, this.probePoint.z);
      if (height + SIGHT_CLEARANCE > this.probePoint.y) return false;
    }
    return true;
  }

  follow(
    camera: THREE.PerspectiveCamera,
    target: CameraTarget,
    dt: number,
    snap = false,
    ground?: GroundProbe | null
  ) {
    this.forward.set(0, 0, -1).applyQuaternion(target.quaternion);
    this.up.set(0, 1, 0).applyQuaternion(target.quaternion);

    const speedFactor = Math.min(1, Math.abs(target.speed) / 48);
    const distance = 7.5 + speedFactor * 2.1;
    const height = 2.85 + speedFactor * 0.3;

    this.desired
      .copy(target.position)
      .addScaledVector(this.forward, -distance)
      .addScaledVector(this.up, height);

    this.look
      .copy(target.position)
      .addScaledVector(this.forward, 7.5)
      .addScaledVector(this.up, 1.15);

    // Find the smallest lift (and, as a last resort, pull-in) that keeps the
    // road ahead visible instead of leaving terrain between eye and tarmac.
    // The goal is sticky: it climbs the moment the sight line is blocked, but
    // only drops again after a lower position has stayed clear for a while, so
    // rolling terrain cannot make the camera pump up and down.
    if (ground) {
      if (!this.sightClear(ground, this.liftGoal, 1)) {
        let found = false;
        for (let lift = this.liftGoal + LIFT_STEP; lift <= MAX_LIFT + 1e-4; lift += LIFT_STEP) {
          if (this.sightClear(ground, lift, 1)) {
            this.liftGoal = lift;
            found = true;
            break;
          }
        }
        if (!found) {
          this.liftGoal = MAX_LIFT;
          this.pullGoal = MIN_PULL;
          for (let pull = 0.92; pull >= MIN_PULL - 1e-4; pull -= 0.06) {
            if (this.sightClear(ground, MAX_LIFT, pull)) {
              this.pullGoal = pull;
              break;
            }
          }
        }
        this.liftHold = 0;
      } else {
        this.pullGoal = 1;
        const lower = this.liftGoal - LIFT_STEP;
        if (lower >= 0 && this.sightClear(ground, lower, 1)) {
          this.liftHold += dt;
          if (this.liftHold >= LIFT_HOLD) {
            this.liftGoal = lower;
            this.liftHold = 0;
          }
        } else {
          this.liftHold = 0;
        }
      }
    } else {
      this.liftGoal = 0;
      this.pullGoal = 1;
      this.liftHold = 0;
    }

    const ease = snap || !this.initialised ? 1 : 1 - Math.exp(-dt * 8);
    this.lift += (this.liftGoal - this.lift) * ease;
    this.pull += (this.pullGoal - this.pull) * ease;

    if (this.pull < 0.999) this.desired.lerp(this.look, 1 - this.pull);
    this.desired.y += this.lift;
    if (ground) {
      const floor = ground.heightAt(this.desired.x, this.desired.z) + GROUND_CLEARANCE;
      if (this.desired.y < floor) this.desired.y = floor;
    }

    // Roll handling. On a wall run (the surface is close to horizontal while the
    // car still drives level) the roll is pulled towards world up so the
    // horizon — and the steering — stay readable. Inside a vertical loop the
    // opposite is needed: the camera has to roll *with* the car, and any lag
    // between the two twists the whole picture. `lock` eases in over a few
    // frames from the track's own loop flag, so the entry and the exit are
    // smooth, and a car that ends up inverted some other way still locks.
    this.loopBlend += ((target.looping ? 1 : 0) - this.loopBlend) * (snap || !this.initialised ? 1 : 1 - Math.exp(-dt * 9));
    const upY = this.up.y;
    const lock = Math.max(this.loopBlend, smoothstep((0.36 - upY) / 0.5));
    const wallRun = smoothstep((0.62 - upY) / 0.26) * (1 - smoothstep((Math.abs(this.forward.y) - 0.35) / 0.3));
    const rollBlend = (0.32 + 0.4 * wallRun) * (1 - lock);
    this.tmp.copy(this.up).lerp(WORLD_UP, rollBlend);
    if (this.tmp.lengthSq() < 1e-6) this.tmp.copy(this.up);
    this.tmp.normalize();

    if (snap || !this.initialised) {
      camera.position.copy(this.desired);
      this.smoothLook.copy(this.look);
      this.smoothUp.copy(this.tmp);
      this.initialised = true;
    } else {
      // In a loop the rig locks onto the car: the exponential smoothing would
      // otherwise trail the fast rotation by metres and drag the eye through the
      // road.
      const posLerp = Math.max(1 - Math.exp(-dt * 9), lock);
      const lookLerp = Math.max(1 - Math.exp(-dt * 12), lock);
      const upLerp = Math.max(1 - Math.exp(-dt * 6), lock);
      // Carry the rig along with the car first, so the exponential smoothing
      // only has to absorb the residual instead of trailing by v / rate.
      camera.position.addScaledVector(this.forward, (target.forwardSpeed ?? 0) * dt);
      this.smoothLook.addScaledVector(this.forward, (target.forwardSpeed ?? 0) * dt);
      camera.position.lerp(this.desired, posLerp);
      this.smoothLook.lerp(this.look, lookLerp);
      this.smoothUp.lerp(this.tmp, upLerp);
      if (this.smoothUp.lengthSq() < 1e-6) this.smoothUp.copy(this.tmp);
      this.smoothUp.normalize();
    }

    camera.up.copy(this.smoothUp);
    camera.lookAt(this.smoothLook);

    // Speed shake: a slow, low-amplitude rumble that grows with speed and kicks
    // up while a boost pad is firing. Applied after the smoothing so it never
    // feeds back into the rig state. The frequencies stay in the 1.5-3.5 Hz
    // band — anything faster reads as vibration rather than as speed.
    this.time += dt;
    this.boost += ((target.boosting ? 1 : 0) - this.boost) * (snap ? 1 : 1 - Math.exp(-dt * 5));
    const rumble = snap ? 0 : speedFactor * speedFactor * 0.01 + this.boost * 0.016;
    if (rumble > 0.0005) {
      const t = this.time;
      camera.position.x += (Math.sin(t * 17.3) + Math.sin(t * 9.1 + 0.7) * 0.6) * rumble;
      camera.position.y += (Math.sin(t * 21.7 + 1.3) + Math.sin(t * 11.3 + 2.2) * 0.6) * rumble;
      camera.position.z += (Math.sin(t * 15.1 + 2.1) + Math.sin(t * 8.3 + 0.4) * 0.6) * rumble;
    }

    // Impact jolt from `kick()`: short, sharp and gone in about half a second.
    this.trauma = Math.max(0, this.trauma - dt * 2.1);
    const jolt = snap ? 0 : this.trauma * this.trauma;
    if (jolt > 0.0005) {
      const t = this.time;
      camera.position.x += Math.sin(t * 61.3) * jolt * 0.2;
      camera.position.y += Math.sin(t * 73.9 + 1.1) * jolt * 0.28;
      camera.position.z += Math.sin(t * 67.1 + 2.3) * jolt * 0.2;
      camera.rotateZ(Math.sin(t * 52.7 + 0.6) * jolt * 0.045);
    }

    const targetFov = 62 + speedFactor * 12 + this.boost * 7;
    camera.fov += (targetFov - camera.fov) * (snap ? 1 : 1 - Math.exp(-dt * 4));
    camera.updateProjectionMatrix();
  }

  orbit(
    camera: THREE.PerspectiveCamera,
    center: THREE.Vector3,
    radius: number,
    angle: number,
    dt: number,
    snap = false
  ) {
    const dist = radius * 0.95 + 18;
    this.menuPos.set(
      center.x + Math.cos(angle) * dist,
      center.y + radius * 0.32 + 9,
      center.z + Math.sin(angle) * dist
    );

    this.look.set(center.x, center.y + 3, center.z);

    if (snap || !this.initialised) {
      camera.position.copy(this.menuPos);
      this.smoothLook.copy(this.look);
      this.smoothUp.copy(WORLD_UP);
      this.initialised = true;
    } else {
      camera.position.lerp(this.menuPos, 1 - Math.exp(-dt * 2.2));
      this.smoothLook.lerp(this.look, 1 - Math.exp(-dt * 2.2));
      this.smoothUp.lerp(WORLD_UP, 1 - Math.exp(-dt * 3));
    }

    camera.up.copy(this.smoothUp);
    camera.lookAt(this.smoothLook);

    const targetFov = 56;
    camera.fov += (targetFov - camera.fov) * (snap ? 1 : 1 - Math.exp(-dt * 3));
    camera.updateProjectionMatrix();
  }

  /**
   * Adds a decaying jolt to the rig — touchdowns, obstacle hits and crashes.
   * `strength` is 0..1 and stacks up to 1.
   */
  kick(strength: number) {
    this.trauma = Math.min(1, this.trauma + Math.max(0, strength));
  }

  reset() {
    this.initialised = false;
    this.lift = 0;
    this.pull = 1;
    this.liftGoal = 0;
    this.pullGoal = 1;
    this.liftHold = 0;
    this.trauma = 0;
    this.loopBlend = 0;
  }
}
