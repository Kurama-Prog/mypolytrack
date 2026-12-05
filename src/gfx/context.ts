import { QUALITY, type QualitySettings } from './quality';

/**
 * Shared render settings. Created once by the renderer and read by the
 * procedural texture and material factories so they can pick the right
 * filtering without threading the quality object through every call site.
 */
export const gfx = {
  anisotropy: 4,
  quality: QUALITY.high as QualitySettings
};

export function setGfxQuality(quality: QualitySettings) {
  gfx.quality = quality;
}
