import * as THREE from 'three';

/**
 * Ocean surface shader.
 *
 * The sea is a flat plane with a few long swells in the geometry; all of the
 * visible detail comes from an analytic normal field (sum of directional waves
 * plus two scrolling noise ripples). Shading is a Fresnel blend between the
 * water body colour and the same sky gradient the sky dome uses, with an HDR
 * sun glint so the bloom pass picks up the specular path.
 */

const VERTEX = /* glsl */ `
  varying vec3 vWorld;
  #include <fog_pars_vertex>
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    vec4 mvPosition = viewMatrix * world;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;

const FRAGMENT = /* glsl */ `
  precision highp float;

  uniform float uTime;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uDeep;
  uniform vec3 uShallow;
  uniform vec3 uSkyTop;
  uniform vec3 uSkyBottom;

  varying vec3 vWorld;
  #include <fog_pars_fragment>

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

  // Gradient of a single directional swell.
  vec2 swell(vec2 p, vec2 dir, float freq, float amp, float speed) {
    float phase = dot(p, dir) * freq + uTime * speed;
    return dir * (amp * freq * cos(phase));
  }

  float ripple(vec2 p) {
    return noise(p * 0.22 + vec2(uTime * 0.3, uTime * 0.18)) * 0.6
         + noise(p * 0.61 - vec2(uTime * 0.42, uTime * 0.27)) * 0.4;
  }

  void main() {
    vec2 p = vWorld.xz;
    vec3 toCamera = cameraPosition - vWorld;
    float dist = length(toCamera);

    vec2 grad = vec2(0.0);
    grad += swell(p, normalize(vec2(1.0, 0.35)), 0.045, 0.55, 0.9);
    grad += swell(p, normalize(vec2(-0.4, 1.0)), 0.075, 0.32, 1.15);
    grad += swell(p, normalize(vec2(0.7, -0.8)), 0.19, 0.12, 1.9);
    grad += swell(p, normalize(vec2(-0.9, -0.2)), 0.41, 0.05, 2.6);

    // Fine ripples from a finite-difference noise lookup.
    float e = 0.6;
    float h0 = ripple(p);
    float hx = ripple(p + vec2(e, 0.0));
    float hz = ripple(p + vec2(0.0, e));
    grad += vec2(hx - h0, hz - h0) / e * 0.5;

    // Flatten the surface with distance: the waves are smaller than a pixel out
    // there, and keeping them would only alias into noise.
    float detail = 1.0 / (1.0 + dist * 0.012);
    vec3 normal = normalize(mix(vec3(0.0, 1.0, 0.0), vec3(-grad.x, 1.0, -grad.y), detail));
    vec3 view = normalize(toCamera);

    float facing = max(dot(normal, view), 0.0);
    float fresnel = 0.025 + 0.975 * pow(1.0 - facing, 5.0);

    vec3 reflect = reflect(-view, normal);
    reflect.y = abs(reflect.y);
    vec3 sky = mix(uSkyBottom, uSkyTop, smoothstep(0.0, 0.55, reflect.y));

    vec3 sunDir = normalize(uSunDir);
    float sunDot = max(dot(reflect, sunDir), 0.0);
    vec3 glint = uSunColor * (pow(sunDot, 420.0) * 26.0 + pow(sunDot, 36.0) * 0.55);

    // Body colour: deep water looking straight down, lighter at grazing angles
    // where the swell scatters light back out.
    vec3 body = mix(uShallow, uDeep, pow(facing, 0.55));
    body += uShallow * 0.12 * smoothstep(0.55, 1.0, h0) * detail;

    vec3 color = mix(body, sky, fresnel) + glint;

    gl_FragColor = vec4(color, 1.0);
    #include <fog_fragment>
  }
`;

export interface WaterOptions {
  deep: THREE.ColorRepresentation;
  shallow: THREE.ColorRepresentation;
  skyTop: THREE.ColorRepresentation;
  skyBottom: THREE.ColorRepresentation;
  sun: THREE.ColorRepresentation;
  sunDirection: THREE.Vector3;
}

export interface WaterSurface {
  mesh: THREE.Mesh;
  update(dt: number): void;
  dispose(): void;
}

export function createWater(size: number, options: WaterOptions): WaterSurface {
  const geometry = new THREE.PlaneGeometry(size, size, 132, 132);
  geometry.rotateX(-Math.PI / 2);
  const pos = geometry.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    pos.setY(i, Math.sin(x * 0.011) * 0.55 + Math.cos(z * 0.013) * 0.45);
  }
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();

  const material = new THREE.ShaderMaterial({
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uTime: { value: 0 },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Color(1, 1, 1) },
        uDeep: { value: new THREE.Color(0x04202f) },
        uShallow: { value: new THREE.Color(0x1f7ba8) },
        uSkyTop: { value: new THREE.Color(0x2a7fd0) },
        uSkyBottom: { value: new THREE.Color(0xffd7a3) }
      }
    ]),
    fog: true
  });

  const u = material.uniforms;
  (u.uDeep.value as THREE.Color).set(options.deep);
  (u.uShallow.value as THREE.Color).set(options.shallow);
  (u.uSkyTop.value as THREE.Color).set(options.skyTop);
  (u.uSkyBottom.value as THREE.Color).set(options.skyBottom);
  (u.uSunColor.value as THREE.Color).set(options.sun);
  (u.uSunDir.value as THREE.Vector3).copy(options.sunDirection).normalize();

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'sea';

  return {
    mesh,
    update(dt: number) {
      u.uTime.value += dt;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    }
  };
}
