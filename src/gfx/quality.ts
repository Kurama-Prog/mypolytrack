/**
 * Quality tiers for the render pipeline. Desktop-first: `high` is the default
 * and assumes a discrete GPU; the lower tiers exist so integrated graphics can
 * still run the game.
 */
export type QualityTier = 'low' | 'medium' | 'high';

export interface QualitySettings {
  tier: QualityTier;
  /** Upper bound for the device pixel ratio. */
  pixelRatio: number;
  /** Internal resolution scale applied to the composer buffers. */
  renderScale: number;
  shadows: boolean;
  shadowMapSize: number;
  bloom: boolean;
  ambientOcclusion: boolean;
  motionBlur: boolean;
  antialias: boolean;
  /** Particle budget multiplier. */
  particles: number;
  anisotropy: number;
  /** Radius (m) covered by the sun shadow frustum. */
  shadowRange: number;
}

export const QUALITY: Record<QualityTier, QualitySettings> = {
  low: {
    tier: 'low',
    pixelRatio: 1,
    renderScale: 0.85,
    shadows: false,
    shadowMapSize: 1024,
    bloom: true,
    ambientOcclusion: false,
    motionBlur: false,
    antialias: false,
    particles: 0.5,
    anisotropy: 2,
    shadowRange: 60
  },
  medium: {
    tier: 'medium',
    pixelRatio: 1.25,
    renderScale: 1,
    shadows: true,
    shadowMapSize: 2048,
    bloom: true,
    ambientOcclusion: false,
    motionBlur: true,
    antialias: true,
    particles: 1,
    anisotropy: 4,
    shadowRange: 90
  },
  high: {
    tier: 'high',
    pixelRatio: 2,
    renderScale: 1,
    shadows: true,
    shadowMapSize: 4096,
    bloom: true,
    ambientOcclusion: true,
    motionBlur: true,
    antialias: true,
    particles: 1.5,
    anisotropy: 8,
    shadowRange: 130
  }
};

export const QUALITY_ORDER: QualityTier[] = ['low', 'medium', 'high'];

export function isQualityTier(value: unknown): value is QualityTier {
  return value === 'low' || value === 'medium' || value === 'high';
}
