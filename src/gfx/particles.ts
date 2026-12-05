import * as THREE from 'three';

/**
 * CPU-simulated, GPU-drawn particle pool.
 *
 * One `ParticleSystem` is one draw call: all particles live in typed arrays,
 * the shader only needs a position, a size and a colour per point. Two systems
 * are used in the game — an alpha-blended one for smoke and dust, and an
 * additive one for sparks and afterburner embers.
 */

export interface ParticleSpawn {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  /** Seconds the particle lives. */
  life: number;
  size: number;
  /** Metres the sprite grows per second. */
  growth?: number;
  color: THREE.Color;
  alpha?: number;
  /** Fraction of velocity lost per second (0 = none, 1 = full stop in 1 s). */
  drag?: number;
  /** Downward acceleration in m/s². */
  gravity?: number;
}

const VERTEX = /* glsl */ `
  attribute float aSize;
  attribute vec4 aColor;
  uniform float uScale;
  varying vec4 vColor;
  void main() {
    vColor = aColor;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = aSize * uScale / max(0.2, -mvPosition.z);
  }
`;

const FRAGMENT = /* glsl */ `
  precision highp float;
  varying vec4 vColor;
  void main() {
    vec2 d = gl_PointCoord - 0.5;
    float falloff = smoothstep(0.5, 0.08, length(d));
    gl_FragColor = vec4(vColor.rgb, vColor.a * falloff);
  }
`;

export class ParticleSystem {
  readonly points: THREE.Points;
  private readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BufferGeometry;

  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private readonly sizes: Float32Array;
  private readonly velocities: Float32Array;
  private readonly life: Float32Array;
  private readonly maxLife: Float32Array;
  private readonly growth: Float32Array;
  private readonly alpha: Float32Array;
  private readonly drag: Float32Array;
  private readonly gravity: Float32Array;

  private cursor = 0;
  private alive = 0;

  constructor(private readonly budget: number, additive: boolean) {
    this.positions = new Float32Array(budget * 3);
    this.colors = new Float32Array(budget * 4);
    this.sizes = new Float32Array(budget);
    this.velocities = new Float32Array(budget * 3);
    this.life = new Float32Array(budget);
    this.maxLife = new Float32Array(budget);
    this.growth = new Float32Array(budget);
    this.alpha = new Float32Array(budget);
    this.drag = new Float32Array(budget);
    this.gravity = new Float32Array(budget);

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    this.geometry.setAttribute('aColor', new THREE.BufferAttribute(this.colors, 4));
    this.geometry.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1));

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      uniforms: { uScale: { value: 600 } },
      transparent: true,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending
    });

    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 10;
  }

  spawn(p: ParticleSpawn) {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.budget;

    this.positions[i * 3] = p.position.x;
    this.positions[i * 3 + 1] = p.position.y;
    this.positions[i * 3 + 2] = p.position.z;
    this.velocities[i * 3] = p.velocity.x;
    this.velocities[i * 3 + 1] = p.velocity.y;
    this.velocities[i * 3 + 2] = p.velocity.z;
    this.colors[i * 4] = p.color.r;
    this.colors[i * 4 + 1] = p.color.g;
    this.colors[i * 4 + 2] = p.color.b;
    this.colors[i * 4 + 3] = p.alpha ?? 1;
    this.alpha[i] = p.alpha ?? 1;
    this.sizes[i] = p.size;
    this.growth[i] = p.growth ?? 0;
    this.life[i] = p.life;
    this.maxLife[i] = p.life;
    this.drag[i] = p.drag ?? 0;
    this.gravity[i] = p.gravity ?? 0;
  }

  /** `viewportHeight` is the drawing-buffer height in pixels. */
  update(dt: number, camera: THREE.PerspectiveCamera, viewportHeight: number) {
    const scale = viewportHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    this.material.uniforms.uScale.value = scale;

    let alive = 0;
    for (let i = 0; i < this.budget; i++) {
      if (this.life[i] <= 0) continue;
      this.life[i] -= dt;
      if (this.life[i] <= 0) {
        this.colors[i * 4 + 3] = 0;
        this.sizes[i] = 0;
        continue;
      }
      alive++;

      const damping = Math.max(0, 1 - this.drag[i] * dt);
      this.velocities[i * 3] *= damping;
      this.velocities[i * 3 + 1] = this.velocities[i * 3 + 1] * damping - this.gravity[i] * dt;
      this.velocities[i * 3 + 2] *= damping;

      this.positions[i * 3] += this.velocities[i * 3] * dt;
      this.positions[i * 3 + 1] += this.velocities[i * 3 + 1] * dt;
      this.positions[i * 3 + 2] += this.velocities[i * 3 + 2] * dt;

      this.sizes[i] += this.growth[i] * dt;
      // Fade in over the first 15% of the life and out over the rest.
      const t = this.life[i] / this.maxLife[i];
      this.colors[i * 4 + 3] = this.alpha[i] * Math.min(1, (1 - t) / 0.15) * t;
    }

    if (alive > 0 || this.alive > 0) {
      this.geometry.attributes.position.needsUpdate = true;
      this.geometry.attributes.aColor.needsUpdate = true;
      this.geometry.attributes.aSize.needsUpdate = true;
    }
    this.alive = alive;
    this.points.visible = alive > 0;
  }

  clear() {
    this.life.fill(0);
    this.sizes.fill(0);
    this.alive = 0;
    this.points.visible = false;
    this.geometry.attributes.aSize.needsUpdate = true;
    this.geometry.attributes.aColor.needsUpdate = true;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
  }
}
