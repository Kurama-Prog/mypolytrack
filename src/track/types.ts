import type { Vector3 } from 'three';

export type Difficulty = 'Easy' | 'Medium' | 'Hard' | 'Very Hard';

/** Per-piece behaviour flags. */
export interface PieceFlags {
  /** Solid barriers on both sides instead of falling off. */
  rails?: boolean;
  /** Accelerator pad surface. */
  boost?: boolean;
  /** Full road width in metres (default 14). */
  width?: number;
}

export type TrackPiece =
  | { kind: 'straight'; length: number; slope?: number }
  | {
      kind: 'curve';
      length: number;
      angle: number;
      bank?: number;
      slope?: number;
      /** Metres over which the bank angle eases in and out (default 0). */
      bankRamp?: number;
    }
  | { kind: 'ramp'; length: number; rise: number }
  | { kind: 'loop'; radius: number; drift?: number }
  | { kind: 'gap'; length: number };

export type Piece = TrackPiece & PieceFlags;

export interface TrackPalette {
  skyTop: string;
  skyBottom: string;
  fog: string;
  ground: string;
  road: string;
  curbA: string;
  curbB: string;
  accent: string;
  rail: string;
  sun: string;
}

export interface SceneryConfig {
  seed: number;
  style: 'valley' | 'canyon' | 'ice' | 'ocean';
  density: number;
}

/** Per-circuit atmosphere used by the render pipeline. */
export interface TrackEnvironment {
  /** Sun elevation above the horizon in degrees. */
  sunElevation: number;
  /** Sun azimuth in degrees, measured from +X towards +Z. */
  sunAzimuth: number;
  /** 0..1 — how much the horizon hazes over. */
  haze: number;
  /** 0..1 cloud cover. */
  clouds: number;
  /** Exponential fog density. */
  fogDensity: number;
  /** Tone-mapping exposure multiplier. */
  exposure: number;
  /** Moonlit night sky with stars. */
  night?: boolean;
}

export const DEFAULT_ENVIRONMENT: TrackEnvironment = {
  sunElevation: 32,
  sunAzimuth: 205,
  haze: 0.35,
  clouds: 0.45,
  fogDensity: 0.0011,
  exposure: 1
};

export type HazardKind = 'gate' | 'collapse';

interface HazardBase {
  /** Arc-length position in metres along the centreline. */
  at: number;
  /** Full cycle length in seconds. */
  period: number;
  /** Phase offset in cycles (0..1). */
  phase?: number;
}

/** Two half-width panels that trade places, leaving one lane open. */
export interface GateHazard extends HazardBase {
  kind: 'gate';
  /** Fraction of the cycle a panel stays down (default 0.5). */
  duty?: number;
}

/** Grilled deck that folds open on a timer. */
export interface CollapseHazard extends HazardBase {
  kind: 'collapse';
  /** Deck length in metres. */
  length: number;
  /** Fraction of the cycle the deck stays closed (default 0.55). */
  duty?: number;
}

export type HazardSpec = GateHazard | CollapseHazard;

export interface TrackDef {
  id: string;
  name: string;
  tagline: string;
  difficulty: Difficulty;
  pieces: Piece[];
  /** Normalised checkpoint positions (0..1 of total length). */
  checkpoints: number[];
  /** Optional timed obstacles, positioned by arc length in metres. */
  hazards?: HazardSpec[];
  palette: TrackPalette;
  scenery: SceneryConfig;
  groundY: number;
  ambient: string;
  /** Optional atmosphere overrides for the render pipeline. */
  environment?: TrackEnvironment;
}

export interface CenterlineSample {
  pos: Vector3;
  tangent: Vector3;
  right: Vector3;
  up: Vector3;
  halfWidth: number;
  s: number;
  /** Signed horizontal curvature (rad per metre, positive = left turn). */
  curvature: number;
  solid: boolean;
  boost: boolean;
  rails: boolean;
  /** Part of a vertical loop — the camera has to roll with the car here. */
  loop: boolean;
}

export interface LocalFrame {
  pos: Vector3;
  tangent: Vector3;
  right: Vector3;
  up: Vector3;
  halfWidth: number;
  s: number;
  curvature: number;
  solid: boolean;
  boost: boolean;
  rails: boolean;
  loop: boolean;
}

export interface SurfaceHit extends LocalFrame {
  /** Lateral offset from the centreline in metres. */
  n: number;
  /** Signed height above the road surface along the local up axis. */
  height: number;
}
