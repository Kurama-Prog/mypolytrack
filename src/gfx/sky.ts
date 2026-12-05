import * as THREE from 'three';

/**
 * Procedural sky dome: gradient atmosphere, sun disc with bloom-friendly HDR
 * energy, drifting fbm clouds and (optionally) stars. The same shader is baked
 * into a PMREM environment map so every PBR surface reflects the actual sky.
 */

const SKY_VERTEX = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const SKY_FRAGMENT = /* glsl */ `
  precision highp float;

  uniform vec3 uTop;
  uniform vec3 uBottom;
  uniform vec3 uGround;
  uniform vec3 uSun;
  uniform vec3 uSunDir;
  uniform float uHaze;
  uniform float uClouds;
  uniform float uNight;
  uniform float uTime;

  varying vec3 vDir;

  float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
      mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 5; i++) {
      v += a * noise(p);
      p = p * 2.03 + vec2(17.1, 9.2);
      a *= 0.5;
    }
    return v;
  }

  void main() {
    vec3 dir = normalize(vDir);
    float h = dir.y;

    // Atmosphere gradient: ground bounce below the horizon, haze band at it,
    // zenith colour overhead.
    vec3 sky = mix(uBottom, uTop, smoothstep(0.0, 0.62, h));
    sky = mix(sky, uGround * 0.55, smoothstep(0.0, -0.25, h));

    float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);

    // Forward scattering: the sky warms up around the sun and at the horizon.
    sky += uSun * pow(sunDot, 5.0) * (0.25 + uHaze * 0.6);
    sky = mix(sky, uBottom * 1.15, (1.0 - smoothstep(0.0, 0.22, abs(h))) * uHaze);

    // Sun disc with a tight HDR core so the bloom pass has something to grab.
    float disc = smoothstep(0.99925, 0.99975, sunDot);
    sky += uSun * disc * mix(22.0, 9.0, uNight);

    // Clouds: projected onto a plane above the viewer, lit from the sun side.
    if (h > 0.01 && uClouds > 0.01) {
      vec2 uv = dir.xz / (h + 0.18) * 0.9 + vec2(uTime * 0.006, uTime * 0.0025);
      float density = fbm(uv * 1.6);
      float cover = smoothstep(1.0 - uClouds, 1.0 - uClouds + 0.32, density);
      float shade = fbm(uv * 3.1 + 4.0);
      vec3 cloudLit = mix(uBottom * 1.25, uSun * 1.5, pow(sunDot, 2.0) * 0.7 + 0.2);
      vec3 cloudDark = mix(uTop * 0.55, uBottom * 0.75, shade);
      vec3 cloud = mix(cloudDark, cloudLit, clamp(shade * 1.2, 0.0, 1.0));
      float fade = smoothstep(0.01, 0.2, h);
      sky = mix(sky, cloud, cover * fade * 0.88);
    }

    // Stars for night circuits.
    if (uNight > 0.01 && h > 0.0) {
      vec2 g = floor(dir.xz / (h + 0.35) * 190.0);
      float star = step(0.9965, hash(g));
      sky += vec3(0.9, 0.95, 1.0) * star * uNight * smoothstep(0.0, 0.3, h) * 1.4;
    }

    gl_FragColor = vec4(sky, 1.0);
    #include <colorspace_fragment>
  }
`;

export interface SkyOptions {
  top: string;
  bottom: string;
  ground: string;
  sun: string;
  sunDirection: THREE.Vector3;
  haze: number;
  clouds: number;
  night: boolean;
}

export class ProceduralSky {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geometry = new THREE.SphereGeometry(4200, 48, 24);
  private envTarget: THREE.WebGLRenderTarget | null = null;

  constructor() {
    this.material = new THREE.ShaderMaterial({
      vertexShader: SKY_VERTEX,
      fragmentShader: SKY_FRAGMENT,
      uniforms: {
        uTop: { value: new THREE.Color('#2a7fd0') },
        uBottom: { value: new THREE.Color('#ffd7a3') },
        uGround: { value: new THREE.Color('#4a5a3a') },
        uSun: { value: new THREE.Color('#fff1cf') },
        uSunDir: { value: new THREE.Vector3(-0.42, 0.34, 0.84).normalize() },
        uHaze: { value: 0.35 },
        uClouds: { value: 0.45 },
        uNight: { value: 0 },
        uTime: { value: 0 }
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'sky';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -1000;
  }

  setOptions(options: SkyOptions) {
    const u = this.material.uniforms;
    (u.uTop.value as THREE.Color).set(options.top);
    (u.uBottom.value as THREE.Color).set(options.bottom);
    (u.uGround.value as THREE.Color).set(options.ground);
    (u.uSun.value as THREE.Color).set(options.sun);
    (u.uSunDir.value as THREE.Vector3).copy(options.sunDirection).normalize();
    u.uHaze.value = options.haze;
    u.uClouds.value = options.clouds;
    u.uNight.value = options.night ? 1 : 0;
  }

  update(time: number) {
    this.material.uniforms.uTime.value = time;
  }

  /** Bake the current sky into a PMREM environment map for image based lighting. */
  bakeEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const scene = new THREE.Scene();
    const dome = new THREE.Mesh(this.geometry, this.material);
    dome.frustumCulled = false;
    scene.add(dome);

    const target = pmrem.fromScene(scene, 0, 1, 9000);
    pmrem.dispose();
    this.envTarget?.dispose();
    this.envTarget = target;
    return target.texture;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    this.envTarget?.dispose();
  }
}
