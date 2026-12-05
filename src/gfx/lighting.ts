import * as THREE from 'three';
import type { QualitySettings } from './quality';

/**
 * Sun light with a shadow frustum that follows the car. One high resolution
 * cascade is enough for a racing game: the player only ever reads shadows in
 * the 100 m around the vehicle, and a single cascade keeps the material setup
 * (and the frame cost) simple.
 */
export class SunLighting {
  readonly light: THREE.DirectionalLight;
  private readonly direction = new THREE.Vector3(0, 1, 0);
  private range = 120;
  private mapSize = 2048;

  constructor(scene: THREE.Scene) {
    this.light = new THREE.DirectionalLight(0xffffff, 3);
    this.light.name = 'sun';
    this.light.castShadow = true;
    scene.add(this.light);
    scene.add(this.light.target);
  }

  configure(quality: QualitySettings) {
    this.range = quality.shadowRange;
    this.mapSize = quality.shadowMapSize;
    this.light.castShadow = quality.shadows;

    const shadow = this.light.shadow;
    if (shadow.mapSize.x !== this.mapSize) {
      shadow.mapSize.set(this.mapSize, this.mapSize);
      shadow.map?.dispose();
      shadow.map = null;
    }
    const cam = shadow.camera;
    cam.left = -this.range;
    cam.right = this.range;
    cam.top = this.range;
    cam.bottom = -this.range;
    cam.near = 10;
    cam.far = 900;
    cam.updateProjectionMatrix();

    shadow.bias = -0.0004;
    shadow.normalBias = 0.06;
    shadow.radius = 2.2;
  }

  /** Point the sun and colour it; `elevation`/`azimuth` are in degrees. */
  setSun(direction: THREE.Vector3, color: THREE.Color, intensity: number) {
    this.direction.copy(direction).normalize();
    this.light.color.copy(color);
    this.light.intensity = intensity;
  }

  get sunDirection(): THREE.Vector3 {
    return this.direction;
  }

  /** Keep the shadow frustum centred on the car, snapped to whole texels. */
  follow(focus: THREE.Vector3) {
    const texel = (this.range * 2) / this.mapSize;
    const fx = Math.round(focus.x / texel) * texel;
    const fz = Math.round(focus.z / texel) * texel;
    const fy = Math.round(focus.y / 4) * 4;

    this.light.target.position.set(fx, fy, fz);
    this.light.position.set(fx, fy, fz).addScaledVector(this.direction, 420);
    this.light.target.updateMatrixWorld();
  }
}

/** Direction for a sun given elevation/azimuth in degrees. */
export function sunDirection(elevationDeg: number, azimuthDeg: number, out = new THREE.Vector3()): THREE.Vector3 {
  const el = THREE.MathUtils.degToRad(elevationDeg);
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  return out.set(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az));
}
