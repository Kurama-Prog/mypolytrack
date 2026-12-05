import * as THREE from 'three';
import { glowMaterial } from '../gfx/materials';

/**
 * Procedural race car.
 *
 * The body is lofted from cross-section stations (a super-ellipse per station
 * with a different roundness above and below the belt line), which gives a
 * continuous, smooth shell that a stack of boxes can never produce. Everything
 * else — canopy, aero, wheels, lights — is bolted on as separate PBR parts so
 * the paint, carbon, glass and rubber each catch the sky differently.
 */

export interface CarModel {
  group: THREE.Group;
  update(speed: number, steer: number, dt: number): void;
  /** Exhaust afterburner, driven by the boost pad state. */
  setBoost(active: boolean): void;
}

interface ModelOptions {
  ghost?: boolean;
  bodyColor?: number;
  accentColor?: number;
}

interface Station {
  z: number;
  /** Half width at the belt line. */
  w: number;
  /** Underside height. */
  yb: number;
  /** Deck height. */
  yt: number;
  /** Super-ellipse exponent above / below the belt line. */
  nTop: number;
  nBot: number;
}

const SEGMENTS = 28;

function sectionPoint(station: Station, index: number, out: THREE.Vector3): THREE.Vector3 {
  const theta = (index / SEGMENTS) * Math.PI * 2;
  const cx = Math.cos(theta);
  const sy = Math.sin(theta);
  const n = sy >= 0 ? station.nTop : station.nBot;
  const yc = (station.yb + station.yt) / 2;
  const hh = (station.yt - station.yb) / 2;
  const ex = 2 / n;
  return out.set(
    station.w * Math.sign(cx) * Math.pow(Math.abs(cx), ex),
    yc + hh * Math.sign(sy) * Math.pow(Math.abs(sy), ex),
    station.z
  );
}

/** Skin a list of stations into a closed, smooth-shaded shell. */
function loft(stations: Station[]): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  const p = new THREE.Vector3();

  for (const station of stations) {
    for (let j = 0; j < SEGMENTS; j++) {
      sectionPoint(station, j, p);
      positions.push(p.x, p.y, p.z);
    }
  }

  for (let i = 0; i < stations.length - 1; i++) {
    for (let j = 0; j < SEGMENTS; j++) {
      const a = i * SEGMENTS + j;
      const b = i * SEGMENTS + ((j + 1) % SEGMENTS);
      const c = (i + 1) * SEGMENTS + ((j + 1) % SEGMENTS);
      const d = (i + 1) * SEGMENTS + j;
      indices.push(a, b, c, a, c, d);
    }
  }

  // End caps get their own vertices so the shell keeps a crisp edge.
  const cap = (station: Station, front: boolean) => {
    const base = positions.length / 3;
    const yc = (station.yb + station.yt) / 2;
    positions.push(0, yc, station.z);
    for (let j = 0; j < SEGMENTS; j++) {
      sectionPoint(station, j, p);
      positions.push(p.x, p.y, p.z);
    }
    for (let j = 0; j < SEGMENTS; j++) {
      const a = base + 1 + j;
      const b = base + 1 + ((j + 1) % SEGMENTS);
      if (front) indices.push(base, b, a);
      else indices.push(base, a, b);
    }
  };
  cap(stations[0], true);
  cap(stations[stations.length - 1], false);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Rounded tyre carcass, lathe-turned around the wheel axis. */
function tyreGeometry(radius: number, width: number): THREE.BufferGeometry {
  const half = width / 2;
  const profile = [
    new THREE.Vector2(radius * 0.62, -half * 0.92),
    new THREE.Vector2(radius * 0.86, -half),
    new THREE.Vector2(radius * 0.97, -half * 0.86),
    new THREE.Vector2(radius, -half * 0.5),
    new THREE.Vector2(radius, half * 0.5),
    new THREE.Vector2(radius * 0.97, half * 0.86),
    new THREE.Vector2(radius * 0.86, half),
    new THREE.Vector2(radius * 0.62, half * 0.92)
  ];
  const geo = new THREE.LatheGeometry(profile, 32);
  geo.rotateZ(Math.PI / 2);
  return geo;
}

export function createCarModel(options: ModelOptions = {}): CarModel {
  const ghost = options.ghost === true;
  const bodyColor = options.bodyColor ?? 0xff5a3c;
  const accentColor = options.accentColor ?? 0xffc93c;

  const group = new THREE.Group();
  group.name = ghost ? 'ghost-car' : 'player-car';

  // ---------------------------------------------------------------- materials
  const standard = (params: THREE.MeshStandardMaterialParameters) => {
    if (!ghost) return new THREE.MeshStandardMaterial(params);
    return new THREE.MeshStandardMaterial({
      color: 0x9fe8ff,
      emissive: 0x2ec4ff,
      emissiveIntensity: 0.9,
      roughness: 0.4,
      metalness: 0,
      transparent: true,
      opacity: 0.26,
      depthWrite: false
    });
  };

  const paint = ghost
    ? standard({})
    : new THREE.MeshPhysicalMaterial({
        color: bodyColor,
        metalness: 0.45,
        roughness: 0.34,
        clearcoat: 1,
        clearcoatRoughness: 0.06
      });
  const carbon = standard({ color: 0x14171c, roughness: 0.42, metalness: 0.45 });
  const glass = standard({ color: 0x0a1118, roughness: 0.06, metalness: 1 });
  const rubber = standard({ color: 0x101114, roughness: 0.92, metalness: 0 });
  const alloy = standard({ color: 0xcfd6de, roughness: 0.24, metalness: 1 });
  const disc = standard({ color: 0x70757c, roughness: 0.4, metalness: 0.9 });
  const accent = standard({
    color: accentColor,
    roughness: 0.38,
    metalness: 0.3,
    emissive: new THREE.Color(accentColor),
    emissiveIntensity: 0.12
  });
  const headlight = ghost ? standard({}) : glowMaterial(0xfff2d2, 2.6);
  const taillight = ghost ? standard({}) : glowMaterial(0xff2a22, 2.8);
  const flame = ghost ? standard({}) : glowMaterial(0x6fd0ff, 5);

  const part = (geo: THREE.BufferGeometry, material: THREE.Material, x = 0, y = 0, z = 0) => {
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = !ghost;
    mesh.receiveShadow = !ghost;
    group.add(mesh);
    return mesh;
  };

  // -------------------------------------------------------------------- body
  const body = loft([
    { z: -2.22, w: 0.62, yb: 0.24, yt: 0.5, nTop: 3.2, nBot: 4 },
    { z: -2.08, w: 0.82, yb: 0.2, yt: 0.56, nTop: 3.4, nBot: 4.5 },
    { z: -1.7, w: 0.92, yb: 0.18, yt: 0.62, nTop: 3.6, nBot: 5 },
    { z: -1.1, w: 0.95, yb: 0.17, yt: 0.69, nTop: 3.8, nBot: 5.5 },
    { z: -0.4, w: 0.96, yb: 0.17, yt: 0.74, nTop: 4, nBot: 5.5 },
    { z: 0.5, w: 0.97, yb: 0.17, yt: 0.79, nTop: 4, nBot: 5.5 },
    { z: 1.25, w: 0.98, yb: 0.19, yt: 0.85, nTop: 3.8, nBot: 5.5 },
    { z: 1.78, w: 0.96, yb: 0.23, yt: 0.88, nTop: 3.6, nBot: 5 },
    { z: 2.08, w: 0.9, yb: 0.29, yt: 0.84, nTop: 3.4, nBot: 4.5 },
    { z: 2.2, w: 0.78, yb: 0.34, yt: 0.76, nTop: 3.2, nBot: 4 }
  ]);
  part(body, paint);

  // Canopy: a single glass teardrop over the cockpit.
  const canopy = loft([
    { z: -0.92, w: 0.4, yb: 0.66, yt: 0.7, nTop: 2.4, nBot: 2.4 },
    { z: -0.5, w: 0.62, yb: 0.7, yt: 0.98, nTop: 2.6, nBot: 2.4 },
    { z: 0.05, w: 0.69, yb: 0.74, yt: 1.13, nTop: 2.8, nBot: 2.4 },
    { z: 0.6, w: 0.69, yb: 0.77, yt: 1.15, nTop: 2.8, nBot: 2.4 },
    { z: 1.15, w: 0.62, yb: 0.8, yt: 1.06, nTop: 2.6, nBot: 2.4 },
    { z: 1.62, w: 0.46, yb: 0.83, yt: 0.92, nTop: 2.4, nBot: 2.4 }
  ]);
  part(canopy, glass);

  // Roof spine / shark fin in body colour.
  part(new THREE.BoxGeometry(0.07, 0.16, 1.25), paint, 0, 1.14, 1.0);

  // Front splitter, side skirts and rear diffuser in carbon.
  part(new THREE.BoxGeometry(1.86, 0.05, 0.62), carbon, 0, 0.19, -2.08);
  part(new THREE.BoxGeometry(1.9, 0.04, 0.1), accent, 0, 0.2, -2.37);
  for (const side of [-1, 1]) {
    part(new THREE.BoxGeometry(0.12, 0.09, 2.3), carbon, side * 0.98, 0.2, 0.05);
    // Mirrors
    part(new THREE.BoxGeometry(0.2, 0.08, 0.12), carbon, side * 0.86, 0.9, -0.42);
  }
  part(new THREE.BoxGeometry(1.7, 0.14, 0.5), carbon, 0, 0.3, 2.02);
  for (const x of [-0.55, -0.18, 0.18, 0.55]) {
    part(new THREE.BoxGeometry(0.03, 0.2, 0.46), carbon, x, 0.26, 2.06);
  }

  // Rear wing: main plane, gurney flap, end plates and two swan-neck pylons.
  part(new THREE.BoxGeometry(1.94, 0.05, 0.5), accent, 0, 1.38, 1.98);
  part(new THREE.BoxGeometry(1.94, 0.03, 0.14), carbon, 0, 1.43, 2.2);
  for (const side of [-1, 1]) {
    part(new THREE.BoxGeometry(0.04, 0.36, 0.62), carbon, side * 0.97, 1.28, 1.98);
    part(new THREE.BoxGeometry(0.06, 0.52, 0.2), carbon, side * 0.52, 1.12, 1.9);
  }

  // Lights: a wide LED tail bar and two slim headlights.
  part(new THREE.BoxGeometry(1.5, 0.07, 0.06), taillight, 0, 0.74, 2.19);
  for (const side of [-1, 1]) {
    part(new THREE.BoxGeometry(0.44, 0.07, 0.1), headlight, side * 0.56, 0.52, -2.14);
    part(new THREE.BoxGeometry(0.1, 0.05, 0.3), headlight, side * 0.84, 0.56, -1.9);
  }

  // Exhausts with afterburner cones that light up on boost.
  const flames: THREE.Mesh[] = [];
  for (const side of [-1, 1]) {
    const pipe = new THREE.CylinderGeometry(0.075, 0.075, 0.22, 14);
    pipe.rotateX(Math.PI / 2);
    part(pipe, alloy, side * 0.32, 0.42, 2.16);

    const cone = new THREE.ConeGeometry(0.11, 1.1, 14, 1, true);
    cone.rotateX(Math.PI / 2);
    cone.translate(0, 0, 0.55);
    const mesh = part(cone, flame, side * 0.32, 0.42, 2.24);
    mesh.castShadow = false;
    mesh.visible = false;
    flames.push(mesh);
  }

  // ------------------------------------------------------------------ wheels
  const wheelRadius = 0.42;
  const tyreGeo = tyreGeometry(wheelRadius, 0.34);
  const rimGeo = new THREE.CylinderGeometry(wheelRadius * 0.64, wheelRadius * 0.64, 0.26, 24);
  rimGeo.rotateZ(Math.PI / 2);
  const barrel = standard({ color: 0x23272e, roughness: 0.45, metalness: 0.85 });
  const discGeo = new THREE.CylinderGeometry(wheelRadius * 0.52, wheelRadius * 0.52, 0.06, 20);
  discGeo.rotateZ(Math.PI / 2);
  const spokeGeo = new THREE.BoxGeometry(0.05, wheelRadius * 0.6, 0.07);
  const caliperGeo = new THREE.BoxGeometry(0.1, 0.16, 0.24);

  const steerGroups: THREE.Group[] = [];
  const spinGroups: THREE.Group[] = [];

  for (const z of [-1.32, 1.34]) {
    for (const x of [-0.98, 0.98]) {
      const steerGroup = new THREE.Group();
      steerGroup.position.set(x, wheelRadius, z);
      const spinGroup = new THREE.Group();

      const tyre = new THREE.Mesh(tyreGeo, rubber);
      tyre.castShadow = !ghost;
      spinGroup.add(tyre);

      const rim = new THREE.Mesh(rimGeo, barrel);
      spinGroup.add(rim);

      const outer = Math.sign(x);
      const brake = new THREE.Mesh(discGeo, disc);
      brake.position.x = outer * 0.06;
      spinGroup.add(brake);

      for (let s = 0; s < 5; s++) {
        const spoke = new THREE.Mesh(spokeGeo, alloy);
        const angle = (s / 5) * Math.PI * 2;
        spoke.position.set(outer * 0.155, Math.cos(angle) * wheelRadius * 0.3, Math.sin(angle) * wheelRadius * 0.3);
        spoke.rotation.x = angle;
        spinGroup.add(spoke);
      }

      const caliper = new THREE.Mesh(caliperGeo, accent);
      caliper.position.set(outer * 0.1, 0.06, -wheelRadius * 0.38);
      steerGroup.add(caliper);

      steerGroup.add(spinGroup);
      group.add(steerGroup);
      steerGroups.push(steerGroup);
      spinGroups.push(spinGroup);
    }
  }

  // Wheel-arch flares so the tyres sit under bodywork instead of floating.
  const archGeo = new THREE.CylinderGeometry(0.53, 0.53, 0.42, 20, 1, true, 0, Math.PI);
  archGeo.rotateZ(Math.PI / 2);
  for (const z of [-1.32, 1.34]) {
    for (const x of [-0.98, 0.98]) {
      part(archGeo, paint, x, wheelRadius, z);
    }
  }

  // Soft contact shadow keeps the car grounded when shadows are disabled.
  if (!ghost) {
    const shadow = new THREE.Mesh(
      new THREE.CircleGeometry(1.35, 24),
      new THREE.MeshBasicMaterial({
        color: 0x05080d,
        transparent: true,
        opacity: 0.28,
        depthWrite: false
      })
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.scale.set(1, 1.55, 1);
    shadow.position.y = 0.02;
    group.add(shadow);
  }

  let spin = 0;
  let boost = 0;

  return {
    group,

    update(speed: number, steer: number, dt: number) {
      spin -= (speed * dt) / wheelRadius;
      for (let i = 0; i < spinGroups.length; i++) {
        spinGroups[i].rotation.x = spin;
      }
      const steerAngle = Math.max(-0.5, Math.min(0.5, steer * 0.42));
      // Only the front pair steers.
      steerGroups[0].rotation.y = steerAngle;
      steerGroups[1].rotation.y = steerAngle;

      boost += ((flames[0].visible ? 1 : 0) - boost) * Math.min(1, dt * 10);
      const flicker = 0.85 + Math.random() * 0.3;
      for (const mesh of flames) {
        mesh.scale.set(1, 1, Math.max(0.05, boost * flicker));
      }
    },

    setBoost(active: boolean) {
      for (const mesh of flames) mesh.visible = active;
    }
  };
}
