/**
 * WasmAudioBridge — typed JavaScript wrapper around the Emscripten-generated
 * WASM audio engine.
 *
 * Responsibilities:
 *   1. Load the Emscripten JS glue + .wasm binary
 *   2. Initialise the AudioContext and AudioWorklet
 *   3. Expose a clean TypeScript API for the Astro UI components
 *   4. Marshal ArrayBuffers into WASM memory for .rbs parsing
 *   5. Forward playback position updates from the audio thread to the UI
 *
 * Usage:
 *   const bridge = new WasmAudioBridge();
 *   await bridge.init();
 *   const song = await bridge.loadRbsFile(arrayBuffer);
 *   bridge.play();
 */

import type {
  EngineConfig,
  EngineError,
  EngineModule,
  PlaybackPosition,
  RbsAudioEngineInstance,
  RenderedFile,
} from '../types/wasm-audio-engine';
import type { ParsedMod } from '../types/wasm-audio-mod';
import type { ParsedSong, PlayerStatus, WasmStepData } from '../types/wasm-audio-song';

import { MASTER_BUS } from '../types/wasm-audio-engine';

import { wasmAudioConfig } from '../audio-module.config';
import type { AudioContextDiagnostics } from '../types/wasm-audio-config';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM } from '../types/wasm-audio-config';
import { toUiParsedMod, toUiParsedSong } from '../types/wasm-audio-mapping';
import { WasmInitError, INIT_FAILURE_MESSAGES } from './rbs-init-errors';
import {
  attachAudioContextLifecycle,
  contextNeedsUserGesture,
  createProductionAudioContext,
  type AudioContextLifecycle,
} from './create-audio-context';
import { waitForCrossOriginIsolation } from '../../scripts/coi-bootstrap';
import { fileSlug } from '../../lib/file-names';
import { MAX_DEVICE_PARAM_ID } from './player-studio';
import { locateWasmAsset } from './wasm-locate-file';
import { mallocCopy, modLoadError } from './wasm-engine-io';
import { BounceClient, type BouncePayload } from './wasm-bounce';

/** Callback invoked when playback position changes (bar, step). */
export type PositionCallback = (bar: number, step: number) => void;

/** Callback invoked when player status changes. */
export type StatusCallback = (status: PlayerStatus) => void;

export class WasmAudioBridge {
  private module: EngineModule | null = null;
  private audioContext: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private gainNode: GainNode | null = null;
  /** Exposed publicly so integration tests can inspect engine state. */
  public enginePtr: RbsAudioEngineInstance | null = null;
  private status: PlayerStatus = 'idle';
  private onPosition: PositionCallback | null = null;
  private onStatus: StatusCallback | null = null;
  private volume = 0.8;
  private positionPollId: number | null = null;
  private _audioDiagnostics: AudioContextDiagnostics | null = null;
  private _audioLifecycle: AudioContextLifecycle | null = null;
  private _bounce = new BounceClient();
  /** The in-flight or settled init; null before the first call and after a failure or dispose. */
  private _initPromise: Promise<void> | null = null;

  // Kept so an offline bounce can rebuild exactly what is playing: the source
  // files plus any live knob moves, which the engine treats as session-only.
  private _songBuffer: ArrayBuffer | null = null;
  private _modBuffer: ArrayBuffer | null = null;
  private _songTitle = '';
  private _paramOverrides = new Map<string, { deviceId: number; paramId: number; value: number }>();
  /** Step or length edits made since the song loaded (a bounce must include them). */
  private _patternsEdited = false;

  /** Latency hint of the open (or next) AudioContext; see `useInteractiveLatency`. */
  private _latencyHint: AudioContextLatencyCategory = wasmAudioConfig.latencyHint;
  /** The in-flight close/reopen of the audio graph, so rebuilds never overlap. */
  private _graphRebuild: Promise<void> | null = null;
  /** True while the graph is closed because the page went into the bfcache. */
  private _closedForPageHide = false;
  private _pageListeners: (() => void) | null = null;

  /** The instantiated Emscripten module (heap probe / integration tests). */
  get wasmModule(): EngineModule | null {
    return this.module;
  }

  /** Is the bridge initialised and ready to load files? */
  get isReady(): boolean {
    return this.status === 'ready' || this.status === 'playing';
  }

  /** Current player status. */
  get playerStatus(): PlayerStatus {
    return this.status;
  }

  /** True while the AudioContext exists but is waiting for a user gesture to make sound. */
  get needsUserGesture(): boolean {
    return !!this.audioContext && contextNeedsUserGesture(this.audioContext.state);
  }

  /** Resume a gesture-suspended AudioContext. Call from a click/key handler. */
  async resumeAudio(): Promise<void> {
    if (!this.needsUserGesture) return;
    try {
      await this.audioContext?.resume();
    } catch (err) {
      console.warn('AudioContext resume failed:', err);
    }
  }

  /** Current output volume (0.0–1.0). */
  get outputVolume(): number {
    return this.volume;
  }

  /** The underlying AudioContext (exposed for integration tests). */
  get ctx(): AudioContext | null {
    return this.audioContext;
  }

  /** Audio device metrics collected during init (null before init completes). */
  get audioDiagnostics(): AudioContextDiagnostics | null {
    return this._audioDiagnostics;
  }

  /** The master gain node (exposed for integration tests). */
  get masterGain(): GainNode | null {
    return this.gainNode;
  }

  /** Register a callback for playback position updates. */
  setPositionCallback(cb: PositionCallback | null) {
    this.onPosition = cb;
  }

  /** Register a callback for status changes. */
  setStatusCallback(cb: StatusCallback | null) {
    this.onStatus = cb;
  }

  /**
   * Initialise the bridge:
   *   1. Load Emscripten glue script
   *   2. Instantiate WASM module
   *   3. Create AudioContext (may start suspended until play() resumes it)
   *   4. Register the Emscripten "rbs-player" worklet via C++ — do not call
   *      audioWorklet.addModule() with a second processor of the same name
   *   5. Create RbsAudioEngine instance in WASM
   *
   * Idempotent: concurrent and repeated calls share one init, so a second
   * call can never create a second AudioContext or engine. A failed init
   * releases everything it created and clears the memo, so the bridge is
   * back to its pristine state and `init()` may be tried again.
   */
  init(): Promise<void> {
    if (!this._initPromise) {
      const attempt = this._init();
      this._initPromise = attempt;
      attempt.catch(() => {
        if (this._initPromise === attempt) this._initPromise = null;
      });
    }
    return this._initPromise;
  }

  private async _init(): Promise<void> {
    this._setStatus('loading');

    try {
      // 1. Check browser support
      if (typeof WebAssembly !== 'object') {
        throw new WasmInitError({
          reason: 'unsupported-browser',
          message: INIT_FAILURE_MESSAGES['unsupported-browser'],
        });
      }
      if (typeof AudioWorkletNode === 'undefined') {
        throw new WasmInitError({
          reason: 'worklet-unavailable',
          message: INIT_FAILURE_MESSAGES['worklet-unavailable'],
        });
      }

      if (typeof crossOriginIsolated !== 'undefined' && !crossOriginIsolated) {
        const isolated = await waitForCrossOriginIsolation();
        if (!isolated) {
          throw new WasmInitError({
            reason: 'not-cross-origin-isolated',
            message: INIT_FAILURE_MESSAGES['not-cross-origin-isolated'],
          });
        }
      }

      // 2. Probe WASM asset availability before importing glue
      let wasmProbe: Response;
      try {
        wasmProbe = await fetch(wasmAudioConfig.wasmPath, { method: 'HEAD' });
      } catch {
        throw new WasmInitError({
          reason: 'wasm-unavailable',
          message: INIT_FAILURE_MESSAGES['wasm-unavailable'],
        });
      }
      if (!wasmProbe.ok) {
        throw new WasmInitError({
          reason: 'wasm-unavailable',
          message: INIT_FAILURE_MESSAGES['wasm-unavailable'],
        });
      }

      // 3. Load Emscripten glue (dynamic import of the generated JS)
      let glueModule: { default: unknown };
      try {
        glueModule = await import(/* @vite-ignore */ wasmAudioConfig.glueScriptPath);
      } catch (importErr) {
        throw new WasmInitError({
          reason: 'wasm-load-failed',
          message: INIT_FAILURE_MESSAGES['wasm-load-failed'],
          cause: importErr,
        });
      }
      const moduleFactory = glueModule.default as (opts: {
        locateFile: (path: string) => string;
      }) => Promise<EngineModule>;

      this.module = await moduleFactory({
        locateFile: (path: string) =>
          locateWasmAsset(path, {
            wasmPath: wasmAudioConfig.wasmPath,
            glueScriptPath: wasmAudioConfig.glueScriptPath,
            workletPath: wasmAudioConfig.workletPath,
          }),
      });

      // 4. Create the WASM engine instance via Embind. It is initialised
      //    inside _openAudioGraph(), once the context's rate is known.
      // EMSCRIPTEN_BINDINGS exports Embind classes directly on the module.
      this.enginePtr = new this.module.RbsAudioEngine();

      // 5. AudioContext + worklet + gain, at the device's own rate
      await this._openAudioGraph();

      // Sync engine master volume with the UI default.
      this.enginePtr.setVolume(this.volume);
      this._attachPageLifecycle();

      // Position polling starts with play() and ends when playback does.
      this._setStatus('ready');
    } catch (err) {
      console.error('[WasmAudioBridge] init failed:', err);
      // Describe the failure before the release drops the diagnostics.
      const diag = this._audioDiagnostics
        ? ` [${this._audioDiagnostics.sampleRate} Hz, hint=${this._audioDiagnostics.latencyHint}]`
        : '';
      this._release();
      this._setStatus('error');
      if (err instanceof WasmInitError) throw err;
      throw new WasmInitError({
        reason: 'engine-init-failed',
        message: INIT_FAILURE_MESSAGES['engine-init-failed'] + diag,
        cause: err,
      });
    }
  }

  /**
   * Load and parse an .rbs file.
   *
   * @param buffer Raw ArrayBuffer of the .rbs file
   * @returns ParsedSong metadata for UI display
   */
  async loadRbsFile(buffer: ArrayBuffer): Promise<ParsedSong> {
    if (!this.module || !this.enginePtr) {
      throw new Error('Bridge not initialised. Call init() first.');
    }

    this._setStatus('loading');

    try {
      // Copy file into WASM heap. Parse + load stay in C++ so TRAK automation
      // is never stripped by the Embind ParsedSong round-trip.
      const byteLength = buffer.byteLength;
      const ptr = mallocCopy(this.module, new Uint8Array(buffer));
      if (ptr === 0) {
        const err: EngineError = {
          code: 'PARSE_ERROR',
          message: `Not enough WASM heap for a ${Math.round(byteLength / 1024)} KB song.`,
        };
        throw err;
      }
      try {
        const parsed = this.enginePtr.loadSongFromBytes(ptr, byteLength);
        if (parsed === undefined) {
          const err: EngineError = {
            code: 'PARSE_ERROR',
            message: this.enginePtr.lastParseError(),
          };
          throw err;
        }

        const song = toUiParsedSong(parsed, this.enginePtr);

        // Keep the source bytes so a bounce can rebuild this song offline.
        // A new song starts from its own knob values, so drop stale overrides.
        this._songBuffer = buffer.slice(0);
        this._songTitle = song.title;
        this._paramOverrides.clear();
        this._patternsEdited = false;

        this._setStatus('ready');
        return song;
      } finally {
        this.module._free(ptr);
      }
    } catch (err) {
      console.error('[WasmAudioBridge] load failed:', err);
      this._setStatus('error');
      throw err;
    }
  }

  /**
   * Load a `.rbm` mod, replacing drum and oscillator sounds with its samples.
   *
   * The file is copied once into the WASM heap and decoded entirely in C++.
   * Sample and skin bytes never cross back into JavaScript — only a metadata
   * summary does — so a multi-megabyte mod costs one heap copy, not two.
   *
   * Slots the mod does not supply keep their procedural voices.
   *
   * @param buffer Raw ArrayBuffer of the .rbm file
   * @returns A summary of what was loaded
   */
  async loadRbmFile(buffer: ArrayBuffer): Promise<ParsedMod> {
    if (!this.module || !this.enginePtr) {
      throw new Error('Bridge not initialised. Call init() first.');
    }

    this._setStatus('loading');

    const byteLength = buffer.byteLength;
    let ptr = 0;
    try {
      // The shipping build runs with ALLOW_MEMORY_GROWTH=0, so a large mod
      // can legitimately fail to allocate. Surface that as a real error
      // rather than writing to address 0.
      ptr = mallocCopy(this.module, new Uint8Array(buffer));
      if (ptr === 0) {
        const err: EngineError = {
          code: 'MOD_TOO_LARGE',
          message: `Not enough WASM heap for a ${Math.round(byteLength / 1024)} KB mod.`,
        };
        throw err;
      }

      const status = this.enginePtr.loadMod(ptr, byteLength);
      const report = toUiParsedMod(this.enginePtr.getModReport());

      const loadError = modLoadError(status, report);
      if (loadError) throw loadError;

      // Kept so an offline bounce loads the same samples you are hearing.
      this._modBuffer = buffer.slice(0);

      this._setStatus('ready');
      return report;
    } catch (err) {
      console.error('[WasmAudioBridge] mod load failed:', err);
      this._setStatus('error');
      throw err;
    } finally {
      if (ptr !== 0) this.module._free(ptr);
    }
  }

  /** Mods require the WASM sample engine, which this bridge provides. */
  canLoadMod(): boolean {
    return true;
  }

  /** This bridge can bounce offline; the degraded player cannot. */
  canBounce(): boolean {
    return this.module !== null && this._songBuffer !== null;
  }

  /**
   * The flat EngineConfig the C++ side expects, per CONTRACT.md.
   *
   * Shared by init() and the offline bounce engine so the two can never
   * drift — a bounce configured differently from the live engine would not
   * be the same render.
   */
  private _buildEngineConfig(sampleRate?: number): EngineConfig {
    return {
      sampleRate:
        sampleRate ??
        this.audioContext?.sampleRate ??
        wasmAudioConfig.preferredSampleRate ??
        wasmAudioConfig.offlineSampleRate,
      enableTb303A: wasmAudioConfig.features.tb303_a,
      enableTb303B: wasmAudioConfig.features.tb303_b,
      enableTr808: wasmAudioConfig.features.tr808,
      enableTr909: wasmAudioConfig.features.tr909,
    };
  }

  /** The per-render payload the Worker needs to rebuild what is playing. */
  private _bouncePayload(frames: number | undefined, deviceIndex: number): BouncePayload {
    if (!this._songBuffer) {
      throw { code: 'PARSE_ERROR', message: 'Nothing to render' } satisfies EngineError;
    }
    this._audioLifecycle?.resumeIfNeeded();
    // Pattern edits live only in the engine's working copy, so once there are
    // any the bounce renders a save of it instead of the file from disk.
    let songBytes = this._songBuffer.slice(0);
    if (this._patternsEdited && this.enginePtr) {
      const saved = this.enginePtr.saveRbs();
      if (saved.byteLength > 0) songBytes = saved.slice().buffer;
    }
    return {
      songBytes,
      modBytes: this._modBuffer ? this._modBuffer.slice(0) : null,
      paramOverrides: [...this._paramOverrides.values()],
      frames: frames && frames > 0 ? frames : 0,
      deviceIndex,
      tempo: this.enginePtr?.getTempo() ?? 125,
      // Bounces stay at 44.1 kHz whatever the device runs at: file
      // compatibility matters more than matching the live rate.
      config: this._buildEngineConfig(wasmAudioConfig.offlineSampleRate),
      glueScriptPath: wasmAudioConfig.glueScriptPath,
      wasmPath: wasmAudioConfig.wasmPath,
      workletPath: wasmAudioConfig.workletPath,
    };
  }

  /** Render the loaded song to a WAV file on a Worker (AudioContext-free). */
  async bounceToWav(frames?: number, deviceIndex: number = MASTER_BUS): Promise<RenderedFile> {
    return this._bounce.renderWav(this._bouncePayload(frames, deviceIndex), this._downloadStem());
  }

  /** Worker WASM heap peak of the last finished bounce, or null (heap probe). */
  get lastBounceHeap(): { peakBytes: number; heapSize: number } | null {
    return this._bounce.lastHeap;
  }

  /** Render one WAV per device on a single Worker engine. */
  async bounceStems(frames?: number): Promise<RenderedFile[]> {
    return this._bounce.renderStems(this._bouncePayload(frames, MASTER_BUS), this._downloadStem());
  }

  /**
   * Save the engine's working copy as a `.rbs` file.
   *
   * Synchronous and heap-cheap next to `bounceToWav()` — there is no render,
   * so this runs on the live engine rather than a Worker, and the bytes come
   * straight out of the C++ song the sequencer is playing (pattern edits,
   * the live tempo and knob moves included). Always a ReBirth 2.x container,
   * whatever the loaded file was.
   */
  saveRbs(): RenderedFile {
    const engine = this.enginePtr;
    if (!engine) {
      throw { code: 'PARSE_ERROR', message: 'Nothing to save' } satisfies EngineError;
    }
    const bytes = engine.saveRbs();
    if (bytes.byteLength === 0) {
      throw {
        code: 'PARSE_ERROR',
        message: engine.lastSaveError() || 'Could not write the song',
      } satisfies EngineError;
    }
    return {
      filename: `${this._downloadStem()}-exported.rbs`,
      bytes,
      mimeType: 'application/octet-stream',
    };
  }

  /** Frames covering the whole arrangement, for a default bounce length. */
  songLengthFrames(): number {
    return this.enginePtr?.songLengthFrames() ?? 0;
  }

  /** Filesystem-safe base name for downloads, from the song title. */
  private _downloadStem(): string {
    return fileSlug(this._songTitle);
  }

  /** Drop mod samples and return every voice to procedural synthesis. */
  clearMod(): void {
    this.enginePtr?.clearMod();
    this._modBuffer = null;
  }

  /** True when mod samples are currently backing at least one slot. */
  hasMod(): boolean {
    return this.enginePtr?.hasMod() ?? false;
  }

  /** Start or resume playback. */
  play(): void {
    if (!this.audioContext || !this.enginePtr) return;
    this._audioLifecycle?.resumeIfNeeded();
    this.enginePtr.play();
    this._enginePlayingSeen = false;
    this._setStatus('playing');
    this._startPositionPolling();
  }

  /** Pause playback. */
  pause(): void {
    if (!this.enginePtr) return;
    this.enginePtr.pause();
    this._stopPositionPolling();
    this._setStatus('ready');
  }

  /** Stop playback and reset to bar 1. */
  stop(): void {
    if (!this.enginePtr) return;
    this.enginePtr.stop();
    this._stopPositionPolling();
    this._setStatus('ready');
  }

  /** Seek to a specific bar (1-based). */
  seek(bar: number): void {
    if (!this.enginePtr) return;
    this.enginePtr.seek(bar);
  }

  /** Set master output volume (0.0–1.0). */
  setVolume(level: number): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(level) ? level : this.volume));
    this.volume = clamped;
    this.enginePtr?.setVolume(clamped);
  }

  /** Return true if the WASM engine exposes tempo control hooks. */
  canSetTempo(): boolean {
    return !!(this.enginePtr?.setTempo && this.enginePtr?.getTempo);
  }

  /**
   * Read the engine's current absolute tempo in BPM.
   * Returns null when the engine or the tempo API is unavailable.
   */
  getTempoBpm(): number | null {
    if (!this.enginePtr?.getTempo) return null;
    return this.enginePtr.getTempo();
  }

  /**
   * Set tempo in BPM.
   * Returns false when the engine is not available.
   */
  setTempoBpm(bpm: number): boolean {
    if (!this.enginePtr) return false;
    const safeBpm = Math.max(TEMPO_MIN_BPM, Math.min(TEMPO_MAX_BPM, Math.round(bpm)));
    this.enginePtr.setTempo(safeBpm);
    return true;
  }

  /**
   * Live device/mixer parameter (0–1). Session-only; no file write.
   * deviceId: 0=303A 1=303B 2=808 3=909
   */
  setDeviceParam(deviceId: number, paramId: number, value: number): boolean {
    if (!this.enginePtr || typeof this.enginePtr.setDeviceParam !== 'function') return false;
    const id = Math.max(0, Math.min(3, Math.floor(deviceId)));
    const param = Math.max(0, Math.min(MAX_DEVICE_PARAM_ID, Math.floor(paramId)));
    const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
    this.enginePtr.setDeviceParam(id, param, clamped);
    void this.useInteractiveLatency();
    // Remembered so an offline bounce reproduces what you are hearing, not
    // the song's untouched knob values. Live knob moves are session-only and
    // are never written back into the loaded song by the engine.
    this._paramOverrides.set(`${id}:${param}`, { deviceId: id, paramId: param, value: clamped });
    return true;
  }

  /**
   * Toggle or rewrite one pattern step in the engine's working copy.
   *
   * One patch per edit — the whole point of the C++-side `setStep`. Nothing
   * here sends a `ParsedSong` back across Embind: that copy cannot carry
   * TRAK automation, so a round trip would drop it on the first click.
   *
   * Session-only, like `setDeviceParam`: the `.rbs` bytes are untouched, so
   * reloading the file from disk restores the original pattern.
   */
  setStep(
    deviceId: number,
    bank: number,
    patternIndex: number,
    stepIndex: number,
    step: WasmStepData
  ): boolean {
    if (!this.enginePtr || typeof this.enginePtr.setStep !== 'function') return false;
    const coords = this._stepCoords(deviceId, bank, patternIndex, stepIndex);
    if (!coords) return false;
    this._patternsEdited = true;
    void this.useInteractiveLatency();
    return Boolean(
      this.enginePtr.setStep(coords.deviceId, coords.bank, coords.patternIndex, coords.stepIndex, {
        active: Boolean(step.active),
        note: Math.max(0, Math.min(127, Math.floor(step.note ?? 0))),
        drumExtra: Math.max(0, Math.min(255, Math.floor(step.drumExtra ?? 0))),
        accent: Boolean(step.accent),
        slide: Boolean(step.slide),
        // 909 dynamics; the engine masks them to the hit instruments and
        // clears them on every other device.
        drumAccent: Math.max(0, Math.min(0x7ff, Math.floor(step.drumAccent ?? 0))),
        drumFlam: Math.max(0, Math.min(0x7ff, Math.floor(step.drumFlam ?? 0))),
      })
    );
  }

  /** Read a step back out of the engine's working copy, or null without an engine. */
  getStep(
    deviceId: number,
    bank: number,
    patternIndex: number,
    stepIndex: number
  ): WasmStepData | null {
    if (!this.enginePtr || typeof this.enginePtr.getStep !== 'function') return null;
    const coords = this._stepCoords(deviceId, bank, patternIndex, stepIndex);
    if (!coords) return null;
    return this.enginePtr.getStep(
      coords.deviceId,
      coords.bank,
      coords.patternIndex,
      coords.stepIndex
    );
  }

  /** Set a pattern's play length (1–16) in the engine's working copy. */
  setPatternLength(deviceId: number, bank: number, patternIndex: number, length: number): boolean {
    if (!this.enginePtr || typeof this.enginePtr.setPatternLength !== 'function') return false;
    const coords = this._stepCoords(deviceId, bank, patternIndex, 0);
    if (!coords) return false;
    const steps = Math.floor(length);
    if (!Number.isFinite(steps) || steps < 1 || steps > 16) return false;
    this._patternsEdited = true;
    void this.useInteractiveLatency();
    return Boolean(
      this.enginePtr.setPatternLength(coords.deviceId, coords.bank, coords.patternIndex, steps)
    );
  }

  /**
   * Validate an edit coordinate before it crosses into WASM.
   *
   * The engine rejects out-of-range slots too, but `uint8_t` arguments wrap
   * on the way in — so a stray 256 would silently become device 0 rather
   * than being refused. Checking here keeps the boundary honest.
   */
  private _stepCoords(
    deviceId: number,
    bank: number,
    patternIndex: number,
    stepIndex: number
  ): { deviceId: number; bank: number; patternIndex: number; stepIndex: number } | null {
    const coords = {
      deviceId: Math.floor(deviceId),
      bank: Math.floor(bank),
      patternIndex: Math.floor(patternIndex),
      stepIndex: Math.floor(stepIndex),
    };
    if (!Object.values(coords).every((v) => Number.isFinite(v))) return null;
    if (coords.deviceId < 0 || coords.deviceId > 3) return null;
    if (coords.bank < 0 || coords.bank > 3) return null;
    if (coords.patternIndex < 0 || coords.patternIndex > 7) return null;
    if (coords.stepIndex < 0 || coords.stepIndex > 15) return null;
    return coords;
  }

  /**
   * Set a tempo multiplier (e.g. 0.5 = half speed, 2.0 = double speed).
   * Returns false when the engine is not available.
   */
  setTempoMultiplier(multiplier: number): boolean {
    if (!this.enginePtr) return false;
    const safeMultiplier = Math.max(
      0.25,
      Math.min(4, Number.isFinite(multiplier) ? multiplier : 1)
    );
    this.enginePtr.setTempoMultiplier(safeMultiplier);
    return true;
  }

  /**
   * Switch the AudioContext to the interactive latency hint. Passive archive
   * listening runs with `'playback'` (larger buffers, fewer glitches on
   * low-end devices); the first studio edit, knob move or MIDI connection
   * calls this once, which rebuilds the context and worklet around the same
   * engine — playback carries on from where it was. Idempotent.
   */
  useInteractiveLatency(): Promise<void> {
    const hint = wasmAudioConfig.interactiveLatencyHint;
    if (this._latencyHint === hint) return this._graphRebuild ?? Promise.resolve();
    this._latencyHint = hint;
    if (!this.audioContext || this._closedForPageHide) return Promise.resolve();
    return this._rebuildAudioGraph().catch((err) => {
      console.error('[WasmAudioBridge] latency switch failed:', err);
      this._setStatus('error');
    });
  }

  /** Clean up resources. */
  dispose(): void {
    this.stop();
    this._bounce.dispose('Bridge disposed');
    this._release();
    this._setStatus('idle');
  }

  // ── Private helpers ─────────────────────────────────────────────

  /**
   * Create the AudioContext, start the Emscripten audio worklet on it and
   * connect the output, around the existing engine.
   *
   * The engine is (re)initialised only when it has never run or the new
   * context's rate differs from the one it was built for — and a re-init
   * reloads the song, mod and knob moves, since voices are built per rate.
   */
  private async _openAudioGraph(): Promise<void> {
    const module = this.module;
    const engine = this.enginePtr;
    if (!module || !engine) throw new Error('Bridge not initialised');

    // Retries without sampleRate on NotSupportedError when a rate is forced.
    const { context, diagnostics } = createProductionAudioContext(
      wasmAudioConfig.preferredSampleRate,
      this._latencyHint
    );
    const previousRate = this._audioDiagnostics?.sampleRate ?? null;
    this.audioContext = context;
    this._audioDiagnostics = diagnostics;
    this._audioLifecycle = attachAudioContextLifecycle(context);

    if (previousRate !== context.sampleRate) {
      // Capture what only the engine holds before init() resets it.
      const tempo = previousRate !== null ? engine.getTempo() : null;
      const edited = previousRate !== null && this._patternsEdited ? engine.saveRbs() : null;
      engine.init(this._buildEngineConfig());
      if (previousRate !== null) {
        this._reloadSession(engine, edited);
        if (tempo !== null) engine.setTempo(tempo);
      }
    }

    const contextHandle = module.emscriptenRegisterAudioObject(context);
    await new Promise<void>((resolve, reject) => {
      module.initAudioWorklet(contextHandle, engine, (nodeHandle) => {
        if (nodeHandle == null || nodeHandle === 0) {
          reject(
            new WasmInitError({
              reason: 'worklet-init-failed',
              message: INIT_FAILURE_MESSAGES['worklet-init-failed'],
            })
          );
          return;
        }
        this.workletNode = module.emscriptenGetAudioObject<AudioWorkletNode>(nodeHandle) ?? null;
        resolve();
      });
    });

    if (!this.workletNode) {
      throw new Error('AudioWorklet node was not created');
    }
    // GainNode stays at unity — master volume is applied in WASM (see
    // audio-module.config.ts).
    this.gainNode = context.createGain();
    this.gainNode.gain.value = 1.0;
    this.workletNode.connect(this.gainNode);
    this.gainNode.connect(context.destination);
  }

  /**
   * Tear down the AudioContext and worklet, keeping the engine and its song.
   * Awaits the close, so the old audio thread has stopped calling into the
   * engine before a new one may start.
   */
  private async _closeAudioGraph(): Promise<void> {
    this._audioLifecycle?.dispose();
    this._audioLifecycle = null;
    this.workletNode?.disconnect();
    this.workletNode = null;
    this.gainNode?.disconnect();
    this.gainNode = null;
    const context = this.audioContext;
    this.audioContext = null;
    // close() rejects on a context that is already closed; nothing to do then.
    await context?.close().catch(() => {});
  }

  /** Close and reopen the graph (bfcache restore, latency change). Serialised. */
  private _rebuildAudioGraph(): Promise<void> {
    const run = async () => {
      if (!this.enginePtr) return;
      await this._closeAudioGraph();
      if (!this.enginePtr) return; // disposed meanwhile
      await this._openAudioGraph();
    };
    const next = (this._graphRebuild ?? Promise.resolve()).then(run, run);
    this._graphRebuild = next.finally(() => {
      if (this._graphRebuild === next) this._graphRebuild = null;
    });
    return next;
  }

  /** Put the song, mod and knob moves back into a freshly initialised engine. */
  private _reloadSession(engine: RbsAudioEngineInstance, edited: Uint8Array | null): void {
    if (!this.module) return;
    const song = edited && edited.byteLength > 0 ? edited.slice().buffer : this._songBuffer;
    if (song) {
      const ptr = mallocCopy(this.module, new Uint8Array(song));
      if (ptr !== 0) {
        try {
          engine.loadSongFromBytes(ptr, song.byteLength);
        } finally {
          this.module._free(ptr);
        }
      }
    }
    if (this._modBuffer) {
      const ptr = mallocCopy(this.module, new Uint8Array(this._modBuffer));
      if (ptr !== 0) {
        try {
          engine.loadMod(ptr, this._modBuffer.byteLength);
        } finally {
          this.module._free(ptr);
        }
      }
    }
    for (const o of this._paramOverrides.values()) {
      engine.setDeviceParam(o.deviceId, o.paramId, o.value);
    }
  }

  /**
   * Close the AudioContext when the page is hidden and reopen it when the
   * page comes back from the back/forward cache. An open AudioContext makes
   * a page ineligible for the bfcache; the engine (and the loaded song) stay
   * in WASM memory, so the restore is just a new context and worklet.
   */
  private _attachPageLifecycle(): void {
    if (typeof window === 'undefined' || this._pageListeners) return;
    const onPageHide = () => {
      if (!this.audioContext) return;
      this.pause();
      this._closedForPageHide = true;
      void this._closeAudioGraph();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!this._closedForPageHide || !event.persisted) return;
      this._closedForPageHide = false;
      void this._rebuildAudioGraph().catch((err) => {
        console.error('[WasmAudioBridge] audio restore after bfcache failed:', err);
        this._setStatus('error');
      });
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    this._pageListeners = () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }

  /**
   * Give back everything init() may have created, in whatever state it got
   * to: the poll, the audio graph, the AudioContext, the engine and the
   * module. Safe on a half-built or already-released bridge, and leaves it
   * ready for a fresh init().
   */
  private _release(): void {
    this._stopPositionPolling();
    this._pageListeners?.();
    this._pageListeners = null;
    this._closedForPageHide = false;
    this._audioLifecycle?.dispose();
    this._audioLifecycle = null;
    this.workletNode?.disconnect();
    this.workletNode = null;
    this.gainNode?.disconnect();
    this.gainNode = null;
    // close() rejects on a context that is already closed; nothing to do then.
    this.audioContext?.close().catch(() => {});
    this.audioContext = null;
    this._audioDiagnostics = null;
    this.enginePtr?.delete();
    this.enginePtr = null;
    this.module = null;
    this._initPromise = null;
  }

  private _setStatus(s: PlayerStatus) {
    this.status = s;
    this.onStatus?.(s);
  }

  /** Set once the engine reports it is playing after the last play(). */
  private _enginePlayingSeen = false;

  /**
   * Poll the engine's position once per frame — but only while playing.
   * The loop ends itself when playback does, so a stopped or idle player
   * costs no frames.
   *
   * Song mode stops by itself after the last bar (or never, when the song
   * loops), so the poll also watches `isPlaying()`: once the engine has been
   * seen playing and then stops, the song is over and the player goes back
   * to ready. Waiting to see it play first matters — the Play command only
   * reaches the audio thread at its next block, so the first frames can
   * still read false.
   */
  private _startPositionPolling() {
    if (this.positionPollId != null) return;
    const poll = () => {
      this.positionPollId = null;
      if (!this.enginePtr || this.status !== 'playing') return;
      const pos: PlaybackPosition = this.enginePtr.getPlaybackPosition();
      this.onPosition?.(pos.bar, pos.step);
      if (typeof this.enginePtr.isPlaying === 'function') {
        const playing = this.enginePtr.isPlaying();
        if (playing) {
          this._enginePlayingSeen = true;
        } else if (this._enginePlayingSeen) {
          this._setStatus('ready');
          return;
        }
      }
      this.positionPollId = requestAnimationFrame(poll);
    };
    this.positionPollId = requestAnimationFrame(poll);
  }

  private _stopPositionPolling() {
    if (this.positionPollId == null) return;
    cancelAnimationFrame(this.positionPollId);
    this.positionPollId = null;
  }
}
