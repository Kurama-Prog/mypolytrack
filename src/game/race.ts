import type { BuiltTrack } from '../track/builder';
import type { HazardKind } from '../track/types';
import { applyKnock, createCar, resetCar, stepCar, type CarState } from '../physics/car';
import type { TuningStore } from '../physics/tuning';
import type { DriveInput } from '../engine/input';
import { GhostRecorder } from './ghost';
import type { GhostRecord } from '../storage/storage';

export type RacePhase = 'countdown' | 'racing' | 'finished';

/** What the car hit when it left the circuit. */
export type CrashKind = 'ground' | 'water';

export interface RaceResult {
  time: number;
  splits: number[];
  respawns: number;
  ghost: GhostRecord | null;
}

export interface RaceCallbacks {
  onCountdown?: (value: number | 'go') => void;
  onCheckpoint?: (index: number, total: number, split: number) => void;
  onRespawn?: () => void;
  onHazard?: (kind: HazardKind) => void;
  /** The car left the circuit and hit the terrain or the sea. */
  onCrash?: (kind: CrashKind) => void;
  onFinish?: (result: RaceResult) => void;
}

const START_S = 48;
const COUNTDOWN_SECONDS = 3;
/** Grace period after a knock so one obstacle cannot hit twice. */
const HAZARD_GRACE = 0.9;

export class RaceSession {
  readonly car: CarState;
  phase: RacePhase = 'countdown';
  time = 0;
  splits: number[] = [];
  nextCheckpoint = 0;
  respawns = 0;

  private countdown = COUNTDOWN_SECONDS;
  private countdownMark = COUNTDOWN_SECONDS;
  private recorder = new GhostRecorder();
  private hazardGrace = 0;
  /** Hardest touchdown since the last render frame; see `takeImpact`. */
  private impact = 0;

  constructor(
    readonly track: BuiltTrack,
    private readonly tuning: TuningStore,
    private readonly callbacks: RaceCallbacks
  ) {
    this.car = createCar(track, START_S);
    this.reset();
  }

  reset() {
    this.phase = 'countdown';
    this.time = 0;
    this.splits = [];
    this.nextCheckpoint = 0;
    this.respawns = 0;
    this.countdown = COUNTDOWN_SECONDS;
    this.countdownMark = COUNTDOWN_SECONDS;
    this.recorder = new GhostRecorder();
    this.hazardGrace = 0;
    this.impact = 0;
    this.track.hazards?.reset();
    resetCar(this.car, this.track, START_S);
    this.callbacks.onCountdown?.(COUNTDOWN_SECONDS);
  }

  update(dt: number, input: DriveInput) {
    if (this.phase === 'countdown') {
      this.tickCountdown(dt);
      return;
    }
    if (this.phase !== 'racing') return;

    this.time += dt * 1000;
    this.track.hazards?.advance(dt);
    stepCar(this.car, input, this.track, this.tuning.value, dt);
    this.recorder.record(this.time, this.car.pos, this.car.quat);
    // A render frame can run several physics steps, so the one-shot flags have
    // to be latched here instead of being read straight off the car.
    if (this.car.landed) this.impact = Math.max(this.impact, this.car.impact);

    if (this.hazardGrace > 0) this.hazardGrace -= dt;
    if (this.track.hazards && this.hazardGrace <= 0) {
      const hit = this.track.hazards.hitTest(this.car.s, this.car.n);
      if (hit) {
        applyKnock(this.car, this.track);
        this.hazardGrace = HAZARD_GRACE;
        this.callbacks.onHazard?.(hit);
      }
    }

    if (this.car.pos.y < this.track.killY) {
      this.respawn();
      return;
    }

    const checkpoints = this.track.checkpoints;
    if (this.nextCheckpoint < checkpoints.length && this.car.s >= checkpoints[this.nextCheckpoint]) {
      this.nextCheckpoint++;
      this.splits.push(this.time);
      this.callbacks.onCheckpoint?.(this.nextCheckpoint - 1, checkpoints.length, this.time);
    }

    if (this.nextCheckpoint >= checkpoints.length && this.car.s >= this.track.totalLength - 3) {
      this.finish();
    }
  }

  /** Hardest touchdown since the last call, 0 when the car stayed on the road. */
  takeImpact(): number {
    const value = this.impact;
    this.impact = 0;
    return value;
  }

  /**
   * The car left the circuit and hit the terrain or the sea: report it so the
   * effects can play, then recycle it at the last checkpoint.
   */
  crash(kind: CrashKind) {
    if (this.phase !== 'racing') return;
    this.callbacks.onCrash?.(kind);
    this.respawn();
  }

  private tickCountdown(dt: number) {
    this.countdown -= dt;
    const mark = Math.ceil(this.countdown);
    if (mark !== this.countdownMark && mark > 0) {
      this.countdownMark = mark;
      this.callbacks.onCountdown?.(mark);
    }
    if (this.countdown <= 0) {
      this.phase = 'racing';
      this.time = 0;
      this.recorder.start();
      this.callbacks.onCountdown?.('go');
    }
  }

  private respawn() {
    this.respawns++;
    const checkpointIndex = this.splits.length - 1;
    const respawnS = checkpointIndex >= 0 ? this.track.checkpoints[checkpointIndex] - 4 : START_S;
    resetCar(this.car, this.track, Math.max(2, respawnS));
    this.callbacks.onRespawn?.();
  }

  private finish() {
    this.phase = 'finished';
    const result: RaceResult = {
      time: this.time,
      splits: [...this.splits],
      respawns: this.respawns,
      ghost: this.recorder.finish()
    };
    this.callbacks.onFinish?.(result);
  }
}
