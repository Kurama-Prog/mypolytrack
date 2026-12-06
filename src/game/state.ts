import * as THREE from 'three';
import { SceneRenderer } from '../engine/renderer';
import { CameraRig, type GroundProbe } from '../engine/camera-rig';
import { InputManager, type GameAction } from '../engine/input';
import { GameLoop } from '../engine/loop';
import { TuningStore } from '../physics/tuning';
import { TRACKS } from '../track';
import { buildTrack, type BuiltTrack } from '../track/builder';
import { makeGroundProbe } from '../track/scenery';
import { createCarModel } from './car-model';
import { CarEffects } from './effects';
import { RaceSession, type RaceResult } from './race';
import type { CarState } from '../physics/car';
import { GhostPlayer } from './ghost';
import {
  bestTime,
  clearAllProgress,
  loadGhost,
  loadQuality,
  loadSettings,
  saveGhost,
  saveQuality,
  saveSettings,
  submitScore,
  type GhostRecord
} from '../storage/storage';
import { QUALITY, type QualityTier } from '../gfx/quality';
import { Menu } from '../ui/menu';
import { Hud } from '../ui/hud';
import { PauseScreen, ResultsScreen, SettingsScreen } from '../ui/screens';
import { TouchControls } from '../ui/touch-controls';
import { AudioStore, AudioSystem, loadAudioSettings, saveAudioSettings } from '../audio';

type GameState = 'boot' | 'menu' | 'loading' | 'race' | 'paused' | 'results';

/**
 * A step longer than this means the car was teleported (respawn, reset), so the
 * render interpolation must snap instead of blending across the jump. The
 * fastest legitimate step is about 0.6 m at 120 Hz.
 */
const TELEPORT_STEP = 2.5;

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

export class Game {
  private readonly renderer: SceneRenderer;
  private readonly cameraRig = new CameraRig();
  private readonly input = new InputManager();
  private readonly loop: GameLoop;
  private readonly tuning: TuningStore;
  private readonly audioStore: AudioStore;
  private readonly audio: AudioSystem;

  private readonly menu: Menu;
  private readonly hud: Hud;
  private readonly settings: SettingsScreen;
  private readonly pause: PauseScreen;
  private readonly results: ResultsScreen;
  private readonly touch: TouchControls;

  private readonly carModel = createCarModel({ bodyColor: 0xff5a3c, accentColor: 0xffc93c });
  private readonly ghostModel = createCarModel({ ghost: true });
  private readonly effects: CarEffects;
  private readonly tracks = new Map<number, BuiltTrack>();

  private state: GameState = 'boot';
  private session: RaceSession | null = null;
  private ghost: GhostPlayer | null = null;
  private ghostRecord: GhostRecord | null = null;
  private trackIndex = 0;
  private orbitAngle = 0.9;
  private groundProbe: GroundProbe | null = null;
  private sceneTrack: THREE.Group | null = null;
  private transitioning = false;
  private saveTimer = 0;
  private audioSaveTimer = 0;
  /** Set by a crash so the respawn toast can say what actually happened. */
  private crashToast: 'CRASH' | 'SPLASH' | null = null;

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();

  /** Physics state at the start of the last step, for render interpolation. */
  private readonly prevPos = new THREE.Vector3();
  private readonly prevQuat = new THREE.Quaternion();
  /** Physics state blended to the display time — everything visual reads this. */
  private readonly viewCar: CarState = {
    grounded: true,
    s: 0,
    n: 0,
    psi: 0,
    v: 0,
    pos: new THREE.Vector3(),
    vel: new THREE.Vector3(),
    quat: new THREE.Quaternion(),
    speed: 0,
    airTime: 0,
    boosting: false,
    landed: false,
    impact: 0
  };

  constructor(canvas: HTMLCanvasElement, uiHost: HTMLElement) {
    this.renderer = new SceneRenderer(canvas, QUALITY[loadQuality()]);
    this.tuning = new TuningStore(loadSettings());
    this.audioStore = new AudioStore(loadAudioSettings());
    this.audio = new AudioSystem(this.audioStore);

    this.renderer.scene.add(this.carModel.group);
    this.renderer.scene.add(this.ghostModel.group);
    this.carModel.group.visible = false;
    this.ghostModel.group.visible = false;
    this.effects = new CarEffects(
      this.renderer.scene,
      Math.round(520 * this.renderer.settings.particles)
    );

    this.menu = new Menu({
      host: uiHost,
      tuning: this.tuning,
      bestTime,
      onStart: (index) => void this.startRace(index),
      onPreview: (index) => this.previewTrack(index),
      onSettings: () => this.settings.open()
    });

    this.hud = new Hud(uiHost, this.tuning, this.audioStore, TRACKS[0].name);

    this.settings = new SettingsScreen(uiHost, this.tuning, this.audioStore, {
      onClose: () => this.settings.close(),
      onClear: () => this.clearProgress(),
      onQuality: (tier) => this.setQuality(tier),
      quality: this.quality
    });

    this.pause = new PauseScreen(uiHost, this.tuning, this.audioStore, {
      onResume: () => this.resumeRace(),
      onRestart: () => void this.startRace(this.trackIndex),
      onQuit: () => this.quitToMenu()
    });

    this.results = new ResultsScreen(uiHost, {
      onRetry: () => void this.startRace(this.trackIndex),
      onNext: () => void this.startRace((this.trackIndex + 1) % TRACKS.length),
      onMenu: () => this.quitToMenu()
    });

    this.input.attach();
    this.input.onAction((action) => this.handleAction(action));
    this.touch = new TouchControls(this.input, uiHost);
    window.addEventListener('resize', () => this.renderer.resize());
    this.audio.attachUi(uiHost);

    this.tuning.subscribe((params) => {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = window.setTimeout(() => saveSettings(params), 220);
    });

    this.audioStore.subscribe((params) => {
      window.clearTimeout(this.audioSaveTimer);
      this.audioSaveTimer = window.setTimeout(() => saveAudioSettings(params), 220);
    });

    this.loop = new GameLoop(
      (dt) => this.update(dt),
      (dt, alpha) => this.render(dt, alpha)
    );
    this.loop.start();

    (window as unknown as { __game: Game }).__game = this;

    void this.boot();
  }

  /* ------------------------------------------------------------------ boot */

  private async boot() {
    const bootEl = document.getElementById('boot');
    const fill = document.getElementById('boot-fill');
    const note = document.getElementById('boot-note');

    for (let i = 0; i < TRACKS.length; i++) {
      if (note) note.textContent = `BUILDING ${TRACKS[i].name}`;
      if (fill) fill.style.width = `${((i + 0.35) / TRACKS.length) * 100}%`;
      await nextFrame();
      this.ensureTrack(i);
      await nextFrame();
    }

    this.trackIndex = 0;
    this.mountTrack(this.ensureTrack(0), true);
    this.menu.setSelected(0);
    this.menu.refreshBests();

    if (fill) fill.style.width = '100%';
    if (note) note.textContent = 'READY';

    this.state = 'menu';
    this.audio.setScene('menu');
    this.audio.setTrack(TRACKS[0].id);
    this.menu.show();
    await wait(280);
    bootEl?.classList.add('is-done');
  }

  /* ----------------------------------------------------------------- state */

  private ensureTrack(index: number): BuiltTrack {
    const cached = this.tracks.get(index);
    if (cached) return cached;
    const built = buildTrack(TRACKS[index]);
    this.tracks.set(index, built);
    return built;
  }

  private mountTrack(track: BuiltTrack, snapCamera: boolean) {
    if (this.sceneTrack) this.renderer.scene.remove(this.sceneTrack);
    this.sceneTrack = track.group;
    this.renderer.scene.add(track.group);
    this.renderer.applyPalette(track.def.palette, track.def.ambient, track.def.environment);
    if (snapCamera) {
      this.orbitAngle = 0.9;
      this.cameraRig.reset();
    }
  }

  private previewTrack(index: number) {
    if (this.state !== 'menu') return;
    if (index === this.trackIndex) return;
    this.trackIndex = index;
    this.mountTrack(this.ensureTrack(index), false);
    this.audio.setTrack(TRACKS[index].id);
  }

  /** Switch the render quality tier and remember it. */
  setQuality(tier: QualityTier) {
    this.renderer.setQuality(tier);
    this.settings.setQuality(tier);
    saveQuality(tier);
  }

  get quality(): QualityTier {
    return this.renderer.settings.tier;
  }

  private showMenu() {    this.state = 'menu';
    this.session = null;
    this.hud.hide();
    this.pause.close();
    this.results.close();
    this.settings.close();
    this.carModel.group.visible = false;
    this.ghostModel.group.visible = false;
    this.effects.clear();
    this.touch.hide();
    this.menu.show();
    this.menu.refreshBests();
    this.menu.setSelected(this.trackIndex);
    this.cameraRig.reset();
    this.audio.setScene('menu');
    this.audio.setTrack(TRACKS[this.trackIndex].id);
  }

  private quitToMenu() {
    this.input.clear();
    this.showMenu();
  }

  private clearProgress() {
    clearAllProgress();
    this.menu.refreshBests();
    this.hud.setBest(null);
    this.ghostRecord = null;
    this.ghost = null;
  }

  /* ------------------------------------------------------------------ race */

  private async startRace(index: number) {
    if (this.transitioning) return;
    this.transitioning = true;
    this.state = 'loading';
    this.input.clear();
    await this.fade(true);

    this.trackIndex = index;
    const track = this.ensureTrack(index);
    this.groundProbe = makeGroundProbe(track.def, track.query);
    this.mountTrack(track, true);
    this.audio.startRace(track.def.id);

    this.menu.hide();
    this.settings.close();
    this.pause.close();
    this.results.close();

    this.session = new RaceSession(track, this.tuning, {
      onCountdown: (value) => {
        this.hud.showCountdown(value);
        this.audio.countdown(value);
      },
      onCheckpoint: (cpIndex, total) => {
        this.hud.toast(`CHECKPOINT ${cpIndex + 1} / ${total}`, 'good');
        this.audio.checkpoint();
      },
      onRespawn: () => {
        this.hud.toast(this.crashToast ?? 'RESPAWN', 'bad');
        this.crashToast = null;
        this.audio.respawn();
      },
      onHazard: () => {
        this.hud.toast('IMPACT', 'bad');
        this.audio.hazard();
        // The car has not been recycled yet, so its position is still valid.
        this.effects.obstacleHit(this.session?.car ?? this.viewCar);
        this.cameraRig.kick(0.6);
      },
      onCrash: (kind) => {
        const car = this.session?.car;
        if (car) {
          if (kind === 'water') this.effects.splash(car.pos, car.vel);
          else this.effects.groundHit(car.pos, car.vel);
        }
        this.crashToast = kind === 'water' ? 'SPLASH' : 'CRASH';
        this.cameraRig.kick(0.85);
        this.audio.crash(kind);
      },
      onFinish: (result) => this.handleFinish(result)
    });

    this.ghostRecord = loadGhost(track.def.id);
    this.ghost = this.ghostRecord ? new GhostPlayer(this.ghostRecord) : null;
    this.ghostModel.group.visible = false;

    this.hud.setTrackName(track.def.name);
    this.hud.setBest(bestTime(track.def.id));
    this.hud.show();
    this.hud.setTime(0);
    this.hud.setSpeed(0);
    this.hud.setBoost(false);
    this.hud.setProgress(0, 0, track.checkpoints.length);
    this.hud.clearCenter();

    this.carModel.group.visible = true;
    this.snapInterpolation();
    this.syncViewCar(1);
    this.syncVisuals(0, 0);

    this.cameraRig.reset();
    this.cameraRig.follow(
      this.renderer.camera,
      {
        position: this.viewCar.pos,
        quaternion: this.viewCar.quat,
        speed: 0
      },
      0,
      true,
      this.groundProbe
    );

    await this.fade(false);
    this.state = 'race';
    this.transitioning = false;
    this.touch.show();
  }

  private handleFinish(result: RaceResult) {
    if (!this.session) return;
    const track = this.session.track;
    this.state = 'results';
    this.touch.hide();
    this.hud.hide();
    this.hud.clearCenter();
    this.ghostModel.group.visible = false;

    const submission = submitScore(track.def.id, result.time);
    if (result.ghost && submission.isBest) {
      saveGhost(track.def.id, result.ghost);
    }
    this.audio.finish(submission.isBest);
    this.ghostRecord = loadGhost(track.def.id);
    this.menu.refreshBests();
    this.hud.setBest(bestTime(track.def.id));

    const data = {
      trackName: track.def.name,
      difficulty: track.def.difficulty,
      time: result.time,
      splits: result.splits,
      list: submission.list,
      rank: submission.rank,
      isBest: submission.isBest
    };

    window.setTimeout(() => {
      if (this.state === 'results') this.results.open(data);
    }, 700);
  }

  private pauseRace() {
    if (!this.session) return;
    this.state = 'paused';
    this.input.clear();
    this.touch.hide();
    this.audio.setScene('paused');
    this.pause.open({
      time: this.session.time,
      checkpoint: this.session.nextCheckpoint,
      total: this.session.track.checkpoints.length,
      respawns: this.session.respawns
    });
  }

  private resumeRace() {
    if (this.state !== 'paused') return;
    this.pause.close();
    this.input.clear();
    this.state = 'race';
    this.touch.show();
    this.audio.setScene('race');
  }

  private handleAction(action: GameAction) {
    if (action === 'pause') {
      if (this.state === 'race') this.pauseRace();
      else if (this.state === 'paused') this.resumeRace();
      else if (this.settings.isOpen) this.settings.close();
      return;
    }

    if (action === 'restart') {
      if (this.state === 'race' || this.state === 'paused' || this.state === 'results') {
        this.pause.close();
        this.results.close();
        void this.startRace(this.trackIndex);
      }
      return;
    }

    if (action === 'confirm') {
      if (this.state === 'results') {
        this.results.close();
        void this.startRace(this.trackIndex);
      } else if (this.state === 'menu' && !this.settings.isOpen) {
        void this.startRace(this.trackIndex);
      }
      return;
    }

    if (action === 'mute') {
      const muted = this.audio.toggleMute();
      if (this.state === 'race' || this.state === 'paused') {
        this.hud.toast(muted ? 'AUDIO MUTED' : 'AUDIO ON', 'plain');
      }
    }
  }

  /* ----------------------------------------------------------------- loop */

  private update(dt: number) {
    if (this.state !== 'race' || !this.session) return;

    const car = this.session.car;
    this.prevPos.copy(car.pos);
    this.prevQuat.copy(car.quat);
    this.session.update(dt, this.input.drive);

    // Once the car has left the circuit the terrain or the sea ends the run:
    // the effects play at the impact point and the car is recycled. Without
    // this the car sinks through the ground until it reaches `killY`.
    if (!car.grounded && this.session.phase === 'racing') {
      const waterY = this.session.track.waterY;
      if (waterY !== null) {
        if (car.pos.y <= waterY + 0.3) this.session.crash('water');
      } else if (this.groundProbe && car.pos.y <= this.groundProbe.heightAt(car.pos.x, car.pos.z) + 0.3) {
        this.session.crash('ground');
      }
    }

    // A respawn or a reset teleports the car: never blend across that.
    if (this.prevPos.distanceToSquared(car.pos) > TELEPORT_STEP * TELEPORT_STEP) {
      this.snapInterpolation();
    }
  }

  private render(dt: number, alpha: number) {
    if (this.state === 'menu' || this.state === 'boot' || this.state === 'loading') {
      const track = this.tracks.get(this.trackIndex);
      if (track) {
        this.orbitAngle += dt * 0.1;
        const hero = this.heroPoint(track);
        this.cameraRig.orbit(this.renderer.camera, hero, 47, this.orbitAngle, dt);
        // Keep the machinery ticking so a menu preview shows the rhythm.
        track.hazards?.advance(dt);
        track.update(dt);
        this.renderer.setFrame(hero, 0, false);
      }
    } else if (this.session) {
      // Physics only advances while racing; anywhere else the two states are
      // identical, so blending would just add noise.
      this.syncViewCar(this.state === 'race' ? alpha : 1);
      const car = this.viewCar;

      // Latched by the session, so a frame that ran several physics steps still
      // sees the touchdown.
      const impact = this.session.takeImpact();
      if (impact > 0) {
        this.effects.landing(car, impact);
        this.cameraRig.kick(impact * 0.55);
      }

      this.syncVisuals(dt, this.input.drive.steer);
      this.session.track.update(dt);
      this.cameraRig.follow(
        this.renderer.camera,
        {
          position: car.pos,
          quaternion: car.quat,
          speed: car.speed,
          forwardSpeed: car.grounded ? car.v : car.speed,
          boosting: car.boosting,
          looping: this.session.track.query.frameAtS(car.s).loop
        },
        dt,
        false,
        this.groundProbe
      );
      this.effects.update(
        this.state === 'race' ? dt : 0,
        car,
        this.input.drive,
        this.renderer.camera,
        this.renderer.pixelHeight
      );
      this.updateGhost();
      this.audio.updateCar({
        speed: car.speed,
        throttle: this.input.drive.throttle,
        brake: this.input.drive.brake,
        boost: car.boosting,
        grounded: car.grounded,
        airTime: car.airTime
      });

      if (this.state === 'race') {
        this.hud.setTime(this.session.time);
        this.hud.setSpeed(car.speed);
        this.hud.setBoost(car.boosting);
        this.hud.setProgress(
          car.s / this.session.track.totalLength,
          this.session.nextCheckpoint,
          this.session.track.checkpoints.length
        );
      }

      this.renderer.setFrame(car.pos, Math.min(1, car.speed / 56), car.boosting);
    }

    this.renderer.render(dt);
  }

  private heroPoint(track: BuiltTrack): THREE.Vector3 {
    const index = Math.floor(track.samples.length * 0.27);
    return track.samples[index].pos;
  }

  /** Blends the last two physics states into the state the display shows. */
  private syncViewCar(alpha: number) {
    if (!this.session) return;
    const car = this.session.car;
    const view = this.viewCar;
    view.grounded = car.grounded;
    view.s = car.s;
    view.n = car.n;
    view.psi = car.psi;
    view.v = car.v;
    view.speed = car.speed;
    view.airTime = car.airTime;
    view.boosting = car.boosting;
    view.landed = car.landed;
    view.vel.copy(car.vel);
    view.pos.lerpVectors(this.prevPos, car.pos, alpha);
    view.quat.slerpQuaternions(this.prevQuat, car.quat, alpha);
  }

  /** Call after anything that moves the car outside of a physics step. */
  private snapInterpolation() {
    if (!this.session) return;
    this.prevPos.copy(this.session.car.pos);
    this.prevQuat.copy(this.session.car.quat);
  }

  private syncVisuals(dt: number, steer: number) {
    if (!this.session) return;
    const car = this.viewCar;
    this.carModel.group.position.copy(car.pos);
    this.carModel.group.quaternion.copy(car.quat);
    this.carModel.setBoost(car.boosting);
    this.carModel.update(car.grounded ? Math.abs(car.v) : car.speed, steer, dt);
  }

  private updateGhost() {
    if (!this.session || !this.ghost || !this.ghost.valid) {
      this.ghostModel.group.visible = false;
      return;
    }

    const seconds = this.session.time / 1000;
    const visible = this.session.phase === 'racing' && seconds <= this.ghost.duration + 0.6;
    this.ghostModel.group.visible = visible;
    if (!visible) return;

    if (this.ghost.sample(this.session.time, this.tmpPos, this.tmpQuat)) {
      this.ghostModel.group.position.copy(this.tmpPos);
      this.ghostModel.group.quaternion.copy(this.tmpQuat);
    }
  }

  private fade(on: boolean): Promise<void> {
    const el = document.getElementById('fade');
    if (el) el.classList.toggle('is-on', on);
    return wait(on ? 330 : 280);
  }
}
