import * as THREE from 'three';
import type { TrackEnvironment, TrackPalette } from '../track/types';
import { DEFAULT_ENVIRONMENT } from '../track/types';
import { ProceduralSky } from '../gfx/sky';
import { SunLighting, sunDirection } from '../gfx/lighting';
import { RenderPipeline } from '../gfx/pipeline';
import { gfx, setGfxQuality } from '../gfx/context';
import { QUALITY, type QualitySettings, type QualityTier } from '../gfx/quality';

/**
 * Owns the WebGL context and the whole frame pipeline:
 *
 *   procedural sky → PMREM environment → sun + follow shadow → HDR composer
 *
 * The public surface stays close to the old renderer (scene / camera /
 * applyPalette / resize / render) so the game code barely changes.
 */
export class SceneRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly sky: ProceduralSky;
  readonly sun: SunLighting;
  readonly pipeline: RenderPipeline;

  private time = 0;
  private readonly focus = new THREE.Vector3();
  private readonly tmpSize = new THREE.Vector2();
  private quality: QualitySettings;

  constructor(canvas: HTMLCanvasElement, quality: QualitySettings = QUALITY.high) {
    this.quality = quality;
    gfx.anisotropy = 8;
    setGfxQuality(quality);

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      // The composer renders into its own targets; SMAA does the anti-aliasing.
      antialias: false,
      powerPreference: 'high-performance'
    });
    gfx.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());

    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.setClearColor(0x0b1421, 1);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0xffffff, 0.0011);

    this.camera = new THREE.PerspectiveCamera(64, 1, 0.3, 5200);
    this.camera.position.set(0, 12, 26);

    this.sky = new ProceduralSky();
    this.scene.add(this.sky.mesh);

    this.sun = new SunLighting(this.scene);
    this.sun.configure(quality);

    this.pipeline = new RenderPipeline(this.renderer, this.scene, this.camera, quality);

    this.resize();
  }

  get settings(): QualitySettings {
    return this.quality;
  }

  /** Height of the buffer the scene is actually rendered into, in pixels. */
  get pixelHeight(): number {
    return this.renderer.getDrawingBufferSize(this.tmpSize).y * this.quality.renderScale;
  }

  setQuality(tier: QualityTier) {
    const quality = QUALITY[tier];
    if (quality === this.quality) return;
    this.quality = quality;
    setGfxQuality(quality);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, quality.pixelRatio));
    this.sun.configure(quality);
    this.pipeline.setQuality(quality);
    this.resize();
  }

  applyPalette(palette: TrackPalette, ambient: string, environment: TrackEnvironment = DEFAULT_ENVIRONMENT) {
    const direction = sunDirection(environment.sunElevation, environment.sunAzimuth);
    const night = environment.night === true;

    this.sky.setOptions({
      top: palette.skyTop,
      bottom: palette.skyBottom,
      ground: palette.ground,
      sun: palette.sun,
      sunDirection: direction,
      haze: environment.haze,
      clouds: environment.clouds,
      night
    });

    // Image based lighting straight from the sky we just configured.
    this.scene.environment = this.sky.bakeEnvironment(this.renderer);
    this.scene.environmentIntensity = night ? 0.55 : 1.0;

    const fog = this.scene.fog as THREE.FogExp2;
    fog.color.set(palette.fog);
    fog.density = environment.fogDensity;

    this.sun.setSun(direction, new THREE.Color(palette.sun), night ? 1.4 : 3.4);
    this.renderer.toneMappingExposure = environment.exposure;

    // `ambient` is kept for the low-poly fallback materials that still exist.
    this.scene.userData.ambient = ambient;
  }

  /** Per-frame inputs: where the shadow frustum should sit and how fast we go. */
  setFrame(focus: THREE.Vector3, speedNormalised: number, boosting: boolean) {
    this.focus.copy(focus);
    this.pipeline.setSpeed(speedNormalised, boosting);
  }

  resize() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.quality.pixelRatio));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    this.pipeline.resize(width, height);
  }

  render(dt = 0) {
    this.time += dt;
    this.sky.update(this.time);
    this.sun.follow(this.focus);
    this.pipeline.render();
  }
}
