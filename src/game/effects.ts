import * as THREE from 'three';
import { ParticleSystem } from '../gfx/particles';
import type { CarState } from '../physics/car';
import type { DriveInput } from '../engine/input';

/**
 * Emitters tied to the car: tyre smoke when the rear steps out or the brakes
 * bite, afterburner embers while a boost pad is lighting the exhausts, and the
 * one-shot bursts — touchdown dust, obstacle sparks, a ground impact and a
 * splash when the car drops into the sea.
 *
 * The bursts live in world space, so they keep playing after the car has been
 * recycled at a checkpoint.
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
  private readonly sparkColor = new THREE.Color(1.0, 0.78, 0.42).multiplyScalar(2.6);
  private readonly sparkWhite = new THREE.Color(1.0, 0.95, 0.85).multiplyScalar(3);
  private readonly debrisColor = new THREE.Color(0.16, 0.17, 0.19);
  private readonly sprayColor = new THREE.Color(0.8, 0.9, 1.0);
  private readonly foamColor = new THREE.Color(0.94, 0.97, 1.0);
  private readonly dropletColor = new THREE.Color(0.62, 0.86, 1.0).multiplyScalar(1.5);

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

  /** A spark thrown from `at` in a random direction around `dir`. */
  private spark(at: THREE.Vector3, dir: THREE.Vector3, speed: number, color: THREE.Color) {
    this.tmpVel
      .copy(dir)
      .multiplyScalar(speed * (0.4 + Math.random() * 0.8))
      .add(
        this.tmpRight
          .set(Math.random() - 0.5, Math.random() - 0.2, Math.random() - 0.5)
          .multiplyScalar(speed * 0.9)
      );
    this.sparks.spawn({
      position: at,
      velocity: this.tmpVel,
      life: 0.28 + Math.random() * 0.42,
      size: 0.13 + Math.random() * 0.14,
      growth: -0.2,
      color,
      alpha: 1,
      drag: 1.1,
      gravity: 17
    });
  }

  /** A tumbling chunk of bodywork or tarmac. */
  private debris(at: THREE.Vector3, dir: THREE.Vector3, speed: number) {
    this.tmpVel
      .copy(dir)
      .multiplyScalar(speed * (0.3 + Math.random() * 0.7))
      .add(this.tmpRight.set(Math.random() - 0.5, Math.random() * 0.8, Math.random() - 0.5).multiplyScalar(speed * 0.7));
    this.smoke.spawn({
      position: at,
      velocity: this.tmpVel,
      life: 0.7 + Math.random() * 0.6,
      size: 0.2 + Math.random() * 0.22,
      growth: -0.05,
      color: this.debrisColor,
      alpha: 0.95,
      drag: 0.4,
      gravity: 20
    });
  }

  /**
   * The car came back down on the road. `strength` is 0..1 and scales both the
   * amount of dust and the sparks off the floor pan.
   */
  landing(car: CarState, strength: number) {
    this.tmpBack.set(0, 0, 1).applyQuaternion(car.quat);
    this.tmpUp.set(0, 1, 0).applyQuaternion(car.quat);
    this.tmpRight.set(1, 0, 0).applyQuaternion(car.quat);

    const puffs = Math.round(10 + strength * 26);
    for (let i = 0; i < puffs; i++) {
      this.puff(
        car,
        (Math.random() - 0.5) * 2.4,
        (Math.random() - 0.5) * 3.6,
        this.dustColor,
        0.2 + strength * 0.2,
        0.75 + strength * 0.7
      );
    }

    if (strength > 0.35) {
      const count = Math.round(6 + strength * 14);
      for (let i = 0; i < count; i++) {
        this.local(car, (Math.random() - 0.5) * 1.6, 0.1, (Math.random() - 0.5) * 3.4, this.tmpPos);
        this.spark(this.tmpPos, this.tmpUp, 4 + strength * 7, this.sparkColor);
      }
    }
  }

  /** A timed obstacle swatted the car: sparks off the contact side and debris. */
  obstacleHit(car: CarState) {
    this.tmpBack.set(0, 0, 1).applyQuaternion(car.quat);
    this.tmpUp.set(0, 1, 0).applyQuaternion(car.quat);
    this.tmpRight.set(1, 0, 0).applyQuaternion(car.quat);

    const side = car.n === 0 ? 1 : Math.sign(car.n);
    const contact = this.tmpPos.copy(car.pos).addScaledVector(this.tmpRight, side * 0.9).addScaledVector(this.tmpUp, 0.6);
    const away = this.tmpUp.clone().addScaledVector(this.tmpRight, -side * 0.6).normalize();

    for (let i = 0; i < 34; i++) {
      this.spark(contact, away, 9 + Math.random() * 9, Math.random() < 0.6 ? this.sparkColor : this.sparkWhite);
    }
    for (let i = 0; i < 12; i++) {
      this.debris(contact, away, 6 + Math.random() * 6);
    }
  }

  /** The car left the circuit and hit the terrain. */
  groundHit(at: THREE.Vector3, velocity: THREE.Vector3) {
    const speed = Math.min(18, velocity.length());
    for (let i = 0; i < 34; i++) {
      const angle = Math.random() * Math.PI * 2;
      const spread = 2 + Math.random() * (3 + speed * 0.4);
      this.tmpPos.set(at.x + Math.cos(angle) * 0.9, at.y + 0.2, at.z + Math.sin(angle) * 0.9);
      this.tmpVel.set(
        Math.cos(angle) * spread + velocity.x * 0.2,
        1.5 + Math.random() * (2.5 + speed * 0.25),
        Math.sin(angle) * spread + velocity.z * 0.2
      );
      this.smoke.spawn({
        position: this.tmpPos,
        velocity: this.tmpVel,
        life: 0.9 + Math.random() * 0.8,
        size: 1.0 + Math.random() * 1.0,
        growth: 3.2,
        color: this.dustColor,
        alpha: 0.4,
        drag: 1.4,
        gravity: 1.5
      });
    }
    for (let i = 0; i < 18; i++) {
      this.spark(at, this.tmpUp.set(0, 1, 0), 6 + speed * 0.5, this.sparkColor);
    }
    for (let i = 0; i < 12; i++) {
      this.debris(at, this.tmpUp.set(0, 1, 0), 5 + speed * 0.4);
    }
  }

  /** The car dropped into the sea: a column of spray, a foam ring and droplets. */
  splash(at: THREE.Vector3, velocity: THREE.Vector3) {
    const fall = Math.min(20, Math.abs(velocity.y));
    const lift = 9.5 + fall * 0.7;

    // Column of spray thrown up and outwards.
    for (let i = 0; i < 56; i++) {
      const angle = Math.random() * Math.PI * 2;
      const spread = 1.0 + Math.random() * (3.0 + fall * 0.2);
      this.tmpPos.set(at.x + Math.cos(angle) * Math.random() * 1.1, at.y + 0.2, at.z + Math.sin(angle) * Math.random() * 1.1);
      this.tmpVel.set(
        Math.cos(angle) * spread + velocity.x * 0.12,
        lift * (0.5 + Math.random() * 0.9),
        Math.sin(angle) * spread + velocity.z * 0.12
      );
      this.smoke.spawn({
        position: this.tmpPos,
        velocity: this.tmpVel,
        life: 0.95 + Math.random() * 0.75,
        size: 0.45 + Math.random() * 0.6,
        growth: 1.7,
        color: this.sprayColor,
        alpha: 0.62,
        drag: 0.7,
        gravity: 14
      });
    }

    // Foam ring racing outwards across the surface.
    for (let i = 0; i < 28; i++) {
      const angle = (i / 28) * Math.PI * 2 + Math.random() * 0.2;
      const speed = 4.5 + Math.random() * 5.5;
      this.tmpPos.set(at.x + Math.cos(angle) * 1.3, at.y + 0.15, at.z + Math.sin(angle) * 1.3);
      this.tmpVel.set(Math.cos(angle) * speed, 0.5 + Math.random() * 1.2, Math.sin(angle) * speed);
      this.smoke.spawn({
        position: this.tmpPos,
        velocity: this.tmpVel,
        life: 1.3 + Math.random() * 0.7,
        size: 0.85 + Math.random() * 0.7,
        growth: 2.1,
        color: this.foamColor,
        alpha: 0.42,
        drag: 1.5,
        gravity: 1.2
      });
    }

    // Bright droplets that catch the sun.
    for (let i = 0; i < 18; i++) {
      this.spark(at, this.tmpUp.set(0, 1, 0), 7 + fall * 0.5, this.dropletColor);
    }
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
