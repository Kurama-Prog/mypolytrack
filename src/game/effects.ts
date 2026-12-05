import * as THREE from 'three';
import { ParticleSystem } from '../gfx/particles';
import type { CarState } from '../physics/car';
import type { DriveInput } from '../engine/input';

/**
 * Emitters tied to the car: tyre smoke when the rear steps out or the brakes
 * bite, a dust burst on touchdown and afterburner embers while a boost pad is
 * lighting the exhausts.
 */
export class CarEffects {
  private readonly smoke: ParticleSystem;
  private readonly sparks: ParticleSystem;

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpVel = new THREE.Vector3();
  private readonly tmpBack = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();

  private smokeDebt = 0;
  private sparkDebt = 0;
  private readonly smokeColor = new THREE.Color(0.78, 0.8, 0.84);
  private readonly dustColor = new THREE.Color(0.62, 0.58, 0.52);
  private readonly emberColor = new THREE.Color(0.35, 0.78, 1.0).multiplyScalar(2.4);
  private readonly emberHot = new THREE.Color(1.0, 0.62, 0.25).multiplyScalar(2.2);

  /** `budget` is the particle count for each of the two pools. */
  constructor(scene: THREE.Scene, budget: number) {
    this.smoke = new ParticleSystem(budget, false);
    this.sparks = new ParticleSystem(Math.max(60, Math.round(budget * 0.6)), true);
    scene.add(this.smoke.points);
    scene.add(this.sparks.points);
  }

  private local(car: CarState, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyQuaternion(car.quat).add(car.pos);
  }

  private puff(car: CarState, x: number, z: number, color: THREE.Color, alpha: number, size: number) {
    this.local(car, x, 0.16, z, this.tmpPos);
    this.tmpVel
      .copy(this.tmpBack)
      .multiplyScalar(-car.v * 0.18)
      .addScaledVector(this.tmpUp, 0.9 + Math.random() * 0.9)
      .addScaledVector(this.tmpRight, (Math.random() - 0.5) * 1.6);
    this.smoke.spawn({
      position: this.tmpPos,
      velocity: this.tmpVel,
      life: 0.55 + Math.random() * 0.45,
      size,
      growth: 2.4 + Math.random() * 1.4,
      color,
      alpha,
      drag: 1.6,
      gravity: -0.5
    });
  }

  private ember(car: CarState, x: number) {
    this.local(car, x, 0.42, 2.34, this.tmpPos);
    this.tmpVel
      .copy(this.tmpBack)
      .multiplyScalar(7 + Math.random() * 7)
      .addScaledVector(this.tmpRight, (Math.random() - 0.5) * 2.2)
      .addScaledVector(this.tmpUp, (Math.random() - 0.3) * 1.8);
    this.sparks.spawn({
      position: this.tmpPos,
      velocity: this.tmpVel,
      life: 0.18 + Math.random() * 0.22,
      size: 0.16 + Math.random() * 0.14,
      growth: -0.3,
      color: Math.random() < 0.7 ? this.emberColor : this.emberHot,
      alpha: 0.9,
      drag: 2.2,
      gravity: 0
    });
  }

  update(
    dt: number,
    car: CarState,
    input: DriveInput,
    camera: THREE.PerspectiveCamera,
    viewportHeight: number
  ) {
    this.tmpBack.set(0, 0, 1).applyQuaternion(car.quat);
    this.tmpUp.set(0, 1, 0).applyQuaternion(car.quat);
    this.tmpRight.set(1, 0, 0).applyQuaternion(car.quat);

    if (car.grounded) {
      const slip = Math.abs(car.psi);
      const drifting = slip > 0.09 && car.speed > 8;
      const braking = input.brake > 0 && car.v > 12;
      if (drifting || braking) {
        const rate = drifting ? 46 * Math.min(1, slip / 0.5) : 24;
        this.smokeDebt += rate * dt;
        while (this.smokeDebt >= 1) {
          this.smokeDebt -= 1;
          const side = Math.random() < 0.5 ? -0.98 : 0.98;
          this.puff(car, side, 1.34, this.smokeColor, 0.2, 0.7);
        }
      } else {
        this.smokeDebt = 0;
      }
    }

    if (car.landed) {
      for (let i = 0; i < 16; i++) {
        this.puff(car, (Math.random() - 0.5) * 2.2, (Math.random() - 0.5) * 3.4, this.dustColor, 0.26, 0.9);
      }
    }

    if (car.boosting) {
      this.sparkDebt += 90 * dt;
      while (this.sparkDebt >= 1) {
        this.sparkDebt -= 1;
        this.ember(car, Math.random() < 0.5 ? -0.32 : 0.32);
      }
    } else {
      this.sparkDebt = 0;
    }

    this.smoke.update(dt, camera, viewportHeight);
    this.sparks.update(dt, camera, viewportHeight);
  }

  clear() {
    this.smoke.clear();
    this.sparks.clear();
  }
}
