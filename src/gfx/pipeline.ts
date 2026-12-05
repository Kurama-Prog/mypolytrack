import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import type { QualitySettings } from './quality';

/**
 * HDR post-processing chain:
 *
 *   RenderPass (linear, half float) → GTAO → Bloom → grade + speed blur
 *   → OutputPass (tone mapping + sRGB) → SMAA
 *
 * Everything is driven by the quality tier, so integrated GPUs can drop the
 * expensive passes and still get a correct image.
 */

const GradeShader = {
  name: 'GradeShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uBlur: { value: 0 },
    uCenter: { value: new THREE.Vector2(0.5, 0.52) },
    uVignette: { value: 0.42 },
    uSaturation: { value: 1.08 },
    uContrast: { value: 1.06 },
    uTint: { value: new THREE.Color(1, 1, 1) }
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    precision highp float;
    uniform sampler2D tDiffuse;
    uniform float uBlur;
    uniform vec2 uCenter;
    uniform float uVignette;
    uniform float uSaturation;
    uniform float uContrast;
    uniform vec3 uTint;
    varying vec2 vUv;

    void main() {
      vec2 dir = vUv - uCenter;
      vec3 col = texture2D(tDiffuse, vUv).rgb;

      // Radial speed blur: the frame edges smear towards the vanishing point
      // while the middle of the frame (the car) stays sharp.
      float edge = smoothstep(0.1, 0.62, length(dir));
      if (uBlur * edge > 0.0005) {
        vec3 acc = col;
        for (int i = 1; i <= 8; i++) {
          float t = float(i) / 8.0;
          acc += texture2D(tDiffuse, vUv - dir * uBlur * edge * t).rgb;
        }
        col = acc / 9.0;
      }

      float d = length(dir);
      col *= 1.0 - uVignette * smoothstep(0.34, 0.98, d);

      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(luma), col, uSaturation);
      col = max(vec3(0.0), (col - 0.18) * uContrast + 0.18) * uTint;

      gl_FragColor = vec4(col, 1.0);
    }
  `
};

export class RenderPipeline {
  private composer!: EffectComposer;
  private bloom: UnrealBloomPass | null = null;
  private ao: GTAOPass | null = null;
  private grade: ShaderPass | null = null;
  private smaa: SMAAPass | null = null;
  private quality: QualitySettings;
  private speedBlur = 0;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    quality: QualitySettings
  ) {
    this.quality = quality;
    this.build();
  }

  get settings(): QualitySettings {
    return this.quality;
  }

  setQuality(quality: QualitySettings) {
    if (quality === this.quality) return;
    this.quality = quality;
    this.disposePasses();
    this.build();
  }

  private build() {
    const size = this.renderer.getSize(new THREE.Vector2());
    this.composer = new EffectComposer(this.renderer);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());

    this.composer.addPass(new RenderPass(this.scene, this.camera));

    if (this.quality.ambientOcclusion) {
      this.ao = new GTAOPass(this.scene, this.camera, size.x, size.y);
      this.ao.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1.4, thickness: 1.2, scale: 1.1 });
      this.ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 8 });
      this.composer.addPass(this.ao);
    }

    if (this.quality.bloom) {
      this.bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.5, 0.72, 0.92);
      this.composer.addPass(this.bloom);
    }

    this.grade = new ShaderPass(GradeShader);
    this.composer.addPass(this.grade);

    this.composer.addPass(new OutputPass());

    if (this.quality.antialias) {
      this.smaa = new SMAAPass(size.x, size.y);
      this.composer.addPass(this.smaa);
    }
  }

  private disposePasses() {
    for (const pass of [this.ao, this.bloom, this.grade, this.smaa]) {
      if (pass && typeof (pass as { dispose?: () => void }).dispose === 'function') {
        (pass as { dispose: () => void }).dispose();
      }
    }
    this.ao = null;
    this.bloom = null;
    this.grade = null;
    this.smaa = null;
    this.composer.dispose();
  }

  /** 0..1 normalised speed; drives the radial blur amount. */
  setSpeed(normalised: number, boosting: boolean) {
    const target = this.quality.motionBlur ? Math.min(1, normalised) * (boosting ? 0.05 : 0.03) : 0;
    this.speedBlur += (target - this.speedBlur) * 0.12;
  }

  resize(width: number, height: number) {
    const scale = this.quality.renderScale;
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(width, height);
    if (scale !== 1) this.composer.setSize(Math.round(width * scale), Math.round(height * scale));
    this.bloom?.resolution.set(width * scale, height * scale);
    this.ao?.setSize(Math.round(width * scale), Math.round(height * scale));
  }

  render() {
    if (this.grade) {
      this.grade.uniforms.uBlur.value = this.speedBlur;
    }
    this.composer.render();
  }

  dispose() {
    this.disposePasses();
  }
}
