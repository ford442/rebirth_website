/**
 * Client-side player UI controller — extracted from RbsPlayer.astro for reuse.
 * Wires DOM elements to WasmAudioBridge / DegradedRbsPlayer.
 *
 * This module is the composer: it owns the state shared across the whole
 * player (which bridge is active, whether a song is loaded, autoplay
 * gating) and file/demo loading. Rendering is delegated to
 * `player-transport.ts` (status, toasts, play/stop/volume/tempo) and
 * `player-studio-view.ts` (pattern grid, device knobs).
 */

import { WasmAudioBridge } from './WasmAudioBridge';
import { DegradedRbsPlayer } from './DegradedRbsPlayer';
import {
  asParseError,
  classifyInitError,
  classifyLoadError,
  errorMessage,
  RbsFetchError,
  type InitFailureReason,
} from './rbs-init-errors';
import { createMidiInput, isWebMidiSupported, type MidiState } from './player-midi';
import { buildShareUrl, readPatchFromSearch, type StudioPatch } from '../../lib/studio-patch';
import type { LoadDemoDetail } from '../../lib/player-events';
import { parsePlayerQuery, scrollToPlayer } from '../../lib/player-events';
import type { ParsedSong } from '../types/wasm-audio-song';
import { songToMidi } from '../../lib/midi-smf';
import { canDownload, downloadBytes } from '../../lib/download-file';
import { classifyDroppedFile, fileSlug } from '../../lib/file-names';
import { queryPlayerDom } from './player-dom';
import { createTransportView, type PlayerBridge } from './player-transport';
import { createStudioView } from './player-studio-view';
import { installPlayerTestHooks } from './player-test-hooks';
import { getModSkinUrl } from '../../data/rbm-skins';

export type { PlayerBridge } from './player-transport';

export interface DemoSong {
  label: string;
  src: string;
  bpm?: number;
}

export interface PlayerUIOptions {
  demos?: DemoSong[];
  initialSrc?: string;
  autoplay?: boolean;
}

export function initPlayerUI(playerEl: HTMLElement, options: PlayerUIOptions = {}): void {
  const { demos = [], initialSrc = '', autoplay = false } = options;

  installPlayerTestHooks();

  const dom = queryPlayerDom(playerEl);

  // The inline boot watchdog in RbsPlayer.astro flags the player as failed
  // when this module has not arrived in time. It has now — clear that state;
  // init below repaints the LED/LCD.
  if (playerEl.dataset.playerBoot === 'failed') {
    dom.fallbackEl?.classList.add('is-hidden');
    if (dom.fallbackEl) dom.fallbackEl.dataset.failureReason = '';
  }
  playerEl.dataset.playerBoot = 'ready';

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reducedMotion) playerEl.classList.add('player--reduced-motion');

  let bridge: PlayerBridge = new WasmAudioBridge();
  let degradedMode = false;
  let songLoaded = false;
  let canSketch = false;
  let pendingAutoplay = false;
  let userGestureGranted = false;
  let loadedSong: ParsedSong | null = null;

  /**
   * Settles once the first init attempt is over — the WASM bridge is live or
   * has been swapped for the degraded player. A song can be requested before
   * that (an `rb:load-demo` from the page, a file dropped while the engine is
   * still loading); loads wait here instead of hitting a bridge that has no
   * engine yet and reporting that as a corrupt file.
   */
  let markEngineReady: () => void = () => {};
  const engineReady = new Promise<void>((resolve) => {
    markEngineReady = resolve;
  });

  function setPlayerMode(mode: 'wasm' | 'degraded-sketch' | 'degraded-metadata') {
    playerEl.dataset.playerMode = mode;
  }

  /** Show the "click to start audio" prompt only while the context is gesture-suspended. */
  function refreshAudioPrompt() {
    const needsGesture = bridge.needsUserGesture;
    playerEl.dataset.audioSuspended = needsGesture ? 'true' : 'false';
    if (dom.btnStartAudio) dom.btnStartAudio.hidden = !needsGesture;
  }

  function markUserGesture() {
    userGestureGranted = true;
    if (bridge.needsUserGesture) {
      void bridge.resumeAudio().then(refreshAudioPrompt);
    }
    if (pendingAutoplay && songLoaded && bridge.playerStatus === 'ready') {
      pendingAutoplay = false;
      bridge.play();
    }
  }

  const studio = createStudioView({
    dom,
    getLoadedSong: () => loadedSong,
    getBridge: () => bridge,
    isDegradedMode: () => degradedMode,
  });

  const transport = createTransportView({
    dom,
    getBridge: () => bridge,
    isDegradedMode: () => degradedMode,
    canSketch: () => canSketch,
    isSongLoaded: () => songLoaded,
    markUserGesture,
    onAfterStop: () => {
      if (loadedSong) studio.applyPatternPreview(loadedSong);
    },
  });

  /**
   * The position callback feeds both views: the transport paints the LCD and
   * the step dots, the studio needs the playhead so MIDI pads land on the
   * step you can hear.
   */
  function handlePosition(bar: number, step: number) {
    transport.updatePositionVisuals(bar, step);
    studio.setPlaybackStep(step);
  }

  bridge.setStatusCallback(transport.setStatus);
  bridge.setPositionCallback(handlePosition);

  // ── Shareable studio URLs (?p=) ───────────────────────────────────
  //
  // The patch layers on top of whatever ?play= / ?src= already named: it
  // carries the edits, never the song. It is applied once, after the
  // deep-linked file has loaded.
  let pendingPatch: StudioPatch | null = null;
  let patchApplied = false;

  function applySharedPatch() {
    if (!pendingPatch || patchApplied || !songLoaded) return;
    const applied = studio.applyPatch(pendingPatch);
    patchApplied = true;
    if (applied > 0) {
      transport.showToast(`Shared patch applied — ${applied} change(s)`, 'success');
    } else {
      transport.showToast('Shared patch could not be applied to this song', 'error');
    }
  }

  function shareStudioUrl() {
    const result = buildShareUrl(window.location.href, studio.capturePatch());
    if (!result.ok) {
      const msg =
        result.reason === 'too-large'
          ? `Patch is too big for a link (${result.size} chars) — use SAVE .RBS instead.`
          : 'Nothing edited yet — change a step or a knob first.';
      setShareStatus(msg, 'error');
      transport.showToast(msg, 'error');
      return;
    }
    const url = result.url!;
    // history.replaceState keeps the link visible in the address bar even if
    // the clipboard write is blocked (iframes, insecure contexts).
    window.history.replaceState(null, '', url);
    const done = () => {
      setShareStatus(`Link copied (${result.size} chars)`, 'done');
      transport.showToast('Share link copied to the clipboard', 'success');
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(url).then(done, () => {
        setShareStatus('Link is in the address bar — copy it from there', 'done');
      });
    } else {
      setShareStatus('Link is in the address bar — copy it from there', 'done');
    }
  }

  function setShareStatus(text: string, state: '' | 'done' | 'error') {
    if (!dom.shareStatus) return;
    dom.shareStatus.textContent = text;
    if (state) dom.shareStatus.dataset.state = state;
    else delete dom.shareStatus.dataset.state;
  }

  function setExportStatus(text: string, state: '' | 'working' | 'done' | 'error') {
    if (!dom.exportStatus) return;
    dom.exportStatus.textContent = text;
    if (state) dom.exportStatus.dataset.state = state;
    else delete dom.exportStatus.dataset.state;
  }

  function bounceSupported(): boolean {
    return bridge.canBounce();
  }

  /**
   * Audio export runs on a Dedicated Worker. Disable the controls while it
   * runs; the LCD stays at playing and the page keeps painting.
   */
  async function withExportBusy(label: string, run: () => Promise<void> | void) {
    if (!songLoaded) {
      setExportStatus('Load a song first', 'error');
      return;
    }
    if (!canDownload()) {
      setExportStatus('Downloads blocked in this frame', 'error');
      transport.showToast('Downloads are blocked here — open the page directly.', 'error');
      return;
    }

    const buttons = [dom.btnBounce, dom.btnStems, dom.btnMidi, dom.btnSaveRbs];
    buttons.forEach((b) => b && (b.disabled = true));
    setExportStatus(label, 'working');

    try {
      await run();
    } catch (err) {
      console.error('Export failed:', err);
      const message = errorMessage(err) || 'Export failed';
      setExportStatus(message, 'error');
      transport.showToast(`Export failed: ${message}`, 'error');
    } finally {
      updateExportAvailability();
    }
  }

  function updateExportAvailability() {
    const audioOk = songLoaded && bounceSupported();
    // MIDI needs only the parsed patterns, so it survives degraded mode.
    const midiOk = songLoaded && loadedSong !== null;

    if (dom.btnBounce) {
      dom.btnBounce.disabled = !audioOk;
      dom.btnBounce.title = audioOk
        ? 'Render the song to a WAV file'
        : 'Bouncing needs the full WASM audio engine';
    }
    if (dom.btnStems) {
      dom.btnStems.disabled = !audioOk;
      dom.btnStems.title = audioOk
        ? 'Render one WAV per device'
        : 'Stems need the full WASM audio engine';
    }
    if (dom.btnMidi) {
      dom.btnMidi.disabled = !midiOk;
      dom.btnMidi.title = midiOk
        ? 'Export patterns as a Standard MIDI File'
        : 'Load a song to export MIDI';
    }
    // Saving dumps the C++ working copy, so it needs the WASM engine — but
    // not the bounce path, since nothing is rendered.
    const saveOk = songLoaded && bridge instanceof WasmAudioBridge;
    if (dom.btnSaveRbs) {
      dom.btnSaveRbs.disabled = !saveOk;
      dom.btnSaveRbs.title = saveOk
        ? 'Save the song as a ReBirth 2.x .rbs file'
        : 'Saving needs the full WASM audio engine';
    }
  }

  /** True when the active bridge can actually play mod samples. */
  function modsSupported(): boolean {
    return bridge.canLoadMod();
  }

  function setModStatus(text: string, loaded: boolean) {
    if (dom.modStatus) {
      dom.modStatus.textContent = text;
      dom.modStatus.dataset.modLoaded = loaded ? 'true' : 'false';
    }
    if (dom.btnModClear) dom.btnModClear.hidden = !loaded;
    playerEl.dataset.modLoaded = loaded ? 'true' : 'false';
  }

  /**
   * "Skin the player" — swaps `.rbs-player`'s background for the loaded
   * mod's own extracted panel art, when this build has one for it (see
   * `scripts/extract-rbm-skins.py`; most of the 367-mod corpus has none
   * yet). Toggling never touches audio — it is a CSS-only background swap.
   */
  let currentSkinUrl: string | null = null;

  function applySkin(on: boolean) {
    if (currentSkinUrl && on) {
      playerEl.style.setProperty('--rbs-skin-url', `url("${currentSkinUrl}")`);
      playerEl.classList.add('is-skinned');
    } else {
      playerEl.classList.remove('is-skinned');
      playerEl.style.removeProperty('--rbs-skin-url');
    }
    if (dom.btnSkinToggle) dom.btnSkinToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function setSkinAvailability(url: string | null) {
    currentSkinUrl = url;
    if (dom.btnSkinToggle) dom.btnSkinToggle.hidden = !url;
    applySkin(false);
  }

  dom.btnSkinToggle?.addEventListener('click', () => {
    applySkin(dom.btnSkinToggle?.getAttribute('aria-pressed') !== 'true');
  });

  /**
   * Mods are a WASM-engine feature. In degraded mode the controls stay
   * visible but disabled with an explanation, rather than vanishing or
   * silently doing nothing.
   */
  function setModControlsAvailable(available: boolean) {
    const reason = available ? '' : 'Mods require the full WASM audio engine.';
    if (dom.btnModLoad) {
      dom.btnModLoad.disabled = !available;
      dom.btnModLoad.title = reason;
    }
    if (dom.btnModClear) dom.btnModClear.disabled = !available;
    if (!available && dom.modStatus) dom.modStatus.textContent = 'Unavailable in preview mode';
  }

  async function loadModFile(buffer: ArrayBuffer, sourceLabel?: string) {
    await engineReady;
    if (!modsSupported() || !(bridge instanceof WasmAudioBridge)) {
      const msg = 'Mods need the full WASM engine — not available in preview mode.';
      transport.setMessage(msg);
      transport.showToast(msg, 'error');
      return;
    }

    const label = sourceLabel || 'mod file';
    transport.showToast(`Loading mod: ${label}…`, 'loading', 0);
    try {
      const mod = await bridge.loadRbmFile(buffer);
      transport.dismissLoadingToasts();

      const slots = mod.resources.filter((r) => r.loaded).map((r) => r.slot);
      const name = mod.title || label;
      setModStatus(`${name} — ${mod.loadedSlots} slot${mod.loadedSlots === 1 ? '' : 's'}`, true);
      setSkinAvailability(sourceLabel ? (getModSkinUrl(sourceLabel) ?? null) : null);

      let msg = `Mod loaded: ${name} (${slots.join(', ')})`;
      if (mod.status === 'partial' || mod.status === 'arena-exhausted') {
        const skipped = mod.resources.filter(
          (r) => !r.loaded && r.kind === 'sample' && r.slot !== 'unknown'
        ).length;
        msg += ` — ${skipped} sample${skipped === 1 ? '' : 's'} skipped`;
      }
      transport.setMessage(msg);
      transport.showToast(msg, mod.status === 'ok' ? 'success' : 'error');
    } catch (err) {
      transport.dismissLoadingToasts();
      console.error('Failed to load .rbm:', err);
      const detail = errorMessage(err);
      const msg = `Failed to load mod${sourceLabel ? ` (${sourceLabel})` : ''}${
        detail ? `: ${detail}` : ''
      }`;
      setModStatus('No mod loaded', false);
      setSkinAvailability(null);
      transport.setMessage(msg);
      transport.showToast(msg, 'error');
    }
  }

  async function loadFile(buffer: ArrayBuffer, sourceLabel?: string) {
    await engineReady;
    try {
      transport.setMessage(degradedMode ? 'Sniffing .rbs header…' : 'Parsing .rbs payload…');
      const song = await bridge.loadRbsFile(buffer);
      songLoaded = true;
      loadedSong = song;
      studio.renderMetadataPanel(song);
      if (dom.lcdBpm) dom.lcdBpm.textContent = String(Math.round(song.bpm));
      if (dom.tempoSlider) dom.tempoSlider.value = String(Math.round(song.bpm));
      if (dom.tempoValue) dom.tempoValue.textContent = `${Math.round(song.bpm)} BPM`;
      if (dom.lcdBar) dom.lcdBar.textContent = '01';
      transport.dismissLoadingToasts();
      const msg = degradedMode
        ? canSketch
          ? `Loaded — press Play for sketch preview (${sourceLabel || 'local file'})`
          : `Metadata loaded (${sourceLabel || 'local file'})`
        : `Loaded ${sourceLabel || 'song file'} — press Play to hear preview`;
      transport.setMessage(msg);
      transport.showToast(msg, 'success');
      transport.updatePlayAvailability();
      updateExportAvailability();
    } catch (err) {
      console.error('Failed to load .rbs:', err);
      songLoaded = false;
      loadedSong = null;
      transport.updatePlayAvailability();
      updateExportAvailability();
      // Engine errors are `{ code, message }` objects, not Errors: keep the
      // message (e.g. the heap-budget one) instead of "[object Object]".
      const failure = classifyLoadError(asParseError(err));
      const errMsg = `${sourceLabel ? `${sourceLabel}: ` : ''}${failure.message}`;
      // The status change writes its own generic LCD line, so it goes first:
      // the reason has to be the last word, or it never reaches the screen.
      transport.setStatus('error');
      transport.setMessage(errMsg);
      transport.showToast(errMsg, 'error');
    }
  }

  async function loadDemoSong(url: string, label: string, requestAutoplay = false) {
    await engineReady;
    transport.showToast(`Fetching: ${label}…`, 'loading', 0);
    transport.setMessage(`Fetching demo: ${label}…`);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new RbsFetchError(res.status, url);
      const buf = await res.arrayBuffer();
      await loadFile(buf, label);
      applySharedPatch();
      if (requestAutoplay) {
        if (userGestureGranted) {
          bridge.play();
        } else {
          pendingAutoplay = true;
        }
      }
    } catch (err) {
      console.error('Failed to load preview demo:', err);
      transport.dismissLoadingToasts();
      // corp-blocked / 404 / parse are three different problems with three
      // different fixes — say which one this was (see rbs-init-errors.ts).
      const failure = classifyLoadError(err, url);
      const errMsg = `${label}: ${failure.message}`;
      playerEl.dataset.loadFailure = failure.reason;
      transport.setStatus('error');
      transport.setMessage(errMsg);
      transport.showToast(errMsg, 'error', failure.reason === 'corp-blocked' ? 0 : 4000);
      throw err;
    }
  }

  window.addEventListener('rb:load-demo', async (event) => {
    const {
      src,
      label = 'archive preview',
      bpm,
      autoplay: requestAutoplay,
    } = (event as CustomEvent<LoadDemoDetail>).detail;
    if (!src) return;

    if (dom.demoSelect) {
      const existing = Array.from(dom.demoSelect.options).find((option) => option.value === src);
      if (!existing) {
        const opt = document.createElement('option');
        opt.value = src;
        opt.textContent = label;
        if (typeof bpm === 'number') opt.dataset.bpm = String(bpm);
        dom.demoSelect.appendChild(opt);
      }
      dom.demoSelect.value = src;
    }

    try {
      await loadDemoSong(src, label, requestAutoplay);
    } catch {
      /* errors handled in loadDemoSong */
    }
  });

  if (dom.demoSelect) {
    demos.forEach((demo) => {
      const opt = document.createElement('option');
      opt.value = demo.src;
      opt.textContent = demo.label;
      if (demo.bpm) opt.dataset.bpm = String(demo.bpm);
      dom.demoSelect!.appendChild(opt);
    });
  }

  dom.fileInput?.addEventListener('change', (e) => {
    markUserGesture();
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    file.arrayBuffer().then((buffer) => loadFile(buffer, file.name));
  });

  if (dom.dropZone) {
    dom.dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dom.dropZone!.classList.add('drag-over');
    });
    dom.dropZone.addEventListener('dragleave', () => {
      dom.dropZone!.classList.remove('drag-over');
    });
    dom.dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      markUserGesture();
      dom.dropZone!.classList.remove('drag-over');
      const file = e.dataTransfer?.files[0];
      if (!file) return;
      const kind = classifyDroppedFile(file.name);
      if (kind === 'rbs') {
        file.arrayBuffer().then((buffer) => loadFile(buffer, file.name));
      } else if (kind === 'rbm') {
        file.arrayBuffer().then((buffer) => loadModFile(buffer, file.name));
      } else {
        const msg = `${file.name}: drop a .rbs song or a .rbm mod.`;
        transport.setMessage(msg);
        transport.showToast(msg, 'error');
      }
    });
  }

  dom.modFileInput?.addEventListener('change', (e) => {
    markUserGesture();
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    file.arrayBuffer().then((buffer) => loadModFile(buffer, file.name));
  });

  dom.btnModLoad?.addEventListener('click', () => {
    markUserGesture();
    dom.modFileInput?.click();
  });

  dom.btnBounce?.addEventListener('click', () => {
    markUserGesture();
    void withExportBusy('Rendering WAV…', async () => {
      if (!(bridge instanceof WasmAudioBridge)) throw new Error('Nothing to render');
      const file = await bridge.bounceToWav();
      const result = downloadBytes(file.filename, file.bytes, file.mimeType);
      if (!result.ok) throw new Error(result.reason ?? 'Download failed');
      const kb = Math.round(file.bytes.byteLength / 1024);
      setExportStatus(`${file.filename} (${kb} KB)`, 'done');
      transport.showToast(`Bounced ${file.filename}`, 'success');
    });
  });

  dom.btnStems?.addEventListener('click', () => {
    markUserGesture();
    void withExportBusy('Rendering stems…', async () => {
      if (!(bridge instanceof WasmAudioBridge)) throw new Error('Nothing to render');
      const files = await bridge.bounceStems();
      if (files.length === 0) throw new Error('Nothing to render');
      for (const file of files) {
        const result = downloadBytes(file.filename, file.bytes, file.mimeType);
        if (!result.ok) throw new Error(result.reason ?? 'Download failed');
      }
      setExportStatus(`${files.length} stems downloaded`, 'done');
      transport.showToast(`Bounced ${files.length} stems`, 'success');
    });
  });

  dom.btnMidi?.addEventListener('click', () => {
    markUserGesture();
    void withExportBusy('Writing MIDI…', () => {
      if (!loadedSong) throw new Error('No song loaded');
      const bytes = songToMidi(loadedSong, { bars: 4 });
      const name = `${fileSlug(loadedSong.title)}.mid`;
      const result = downloadBytes(name, bytes, 'audio/midi');
      if (!result.ok) throw new Error(result.reason ?? 'Download failed');
      setExportStatus(`${name} (${bytes.byteLength} bytes)`, 'done');
      transport.showToast(`Exported ${name}`, 'success');
    });
  });

  dom.btnSaveRbs?.addEventListener('click', () => {
    markUserGesture();
    void withExportBusy('Writing .rbs…', () => {
      if (!(bridge instanceof WasmAudioBridge)) throw new Error('Nothing to save');
      const file = bridge.saveRbs();
      const result = downloadBytes(file.filename, file.bytes, file.mimeType);
      if (!result.ok) throw new Error(result.reason ?? 'Download failed');
      const kb = Math.round(file.bytes.byteLength / 1024);
      setExportStatus(`${file.filename} (${kb} KB)`, 'done');
      transport.showToast(`Saved ${file.filename} — ReBirth 2.x format`, 'success');
    });
  });

  dom.btnModClear?.addEventListener('click', () => {
    markUserGesture();
    bridge.clearMod();
    setModStatus('No mod loaded', false);
    setSkinAvailability(null);
    const msg = 'Mod cleared — back to procedural drums';
    transport.setMessage(msg);
    transport.showToast(msg, 'success');
  });

  dom.btnDemoLoad?.addEventListener('click', async () => {
    markUserGesture();
    if (!dom.demoSelect?.value) return;
    try {
      await loadDemoSong(
        dom.demoSelect.value,
        dom.demoSelect.selectedOptions[0]?.textContent || 'demo song'
      );
    } catch {
      /* handled */
    }
  });

  dom.btnShare?.addEventListener('click', () => {
    markUserGesture();
    shareStudioUrl();
  });

  // ── WebMIDI input ─────────────────────────────────────────────────
  //
  // Feature-detected: `navigator.requestMIDIAccess` is absent on iOS and in
  // insecure contexts, so the control is hidden rather than offered and then
  // failing. The mapping itself lives in player-midi.ts; C++ never learns
  // that MIDI exists.
  const midiSupported = isWebMidiSupported();
  if (dom.midiPanel) dom.midiPanel.hidden = !midiSupported;

  function setMidiState(state: MidiState, detail: string) {
    playerEl.dataset.midiState = state;
    // Playing from a controller wants the low-latency context.
    if (state === 'connected' && 'useInteractiveLatency' in bridge) {
      void bridge.useInteractiveLatency();
    }
    if (dom.midiStatus) dom.midiStatus.textContent = detail;
    if (dom.btnMidiIn) {
      dom.btnMidiIn.classList.toggle('is-on', state === 'connected');
      dom.btnMidiIn.setAttribute('aria-pressed', state === 'connected' ? 'true' : 'false');
      dom.btnMidiIn.disabled = state === 'connecting';
    }
  }

  const midi = createMidiInput({
    onAction: (action) => {
      if (!studio.applyMidiAction(action)) return;
      if (action.kind === 'param')
        setMidiState('connected', `${action.label} ${Math.round(action.value * 127)}`);
    },
    onState: setMidiState,
  });

  if (midiSupported) {
    setMidiState('idle', 'MIDI off — click to connect');
    dom.btnMidiIn?.addEventListener('click', () => {
      markUserGesture();
      if (midi.state === 'connected') midi.disconnect();
      else void midi.connect();
    });
  }

  dom.btnStartAudio?.addEventListener('click', () => {
    markUserGesture();
    transport.setMessage(
      songLoaded ? 'Audio started — press Play.' : 'Audio started — load a song to preview.'
    );
  });

  transport.attachEvents();
  studio.attachEvents();

  async function activateDegradedMode(reason: InitFailureReason) {
    if ('dispose' in bridge) bridge.dispose();
    bridge = new DegradedRbsPlayer({ failureReason: reason });
    canSketch = bridge.canPlayAudio;
    bridge.setStatusCallback(transport.setStatus);
    bridge.setPositionCallback(handlePosition);
    degradedMode = true;
    transport.showDegradedFallback(reason);
    setPlayerMode(canSketch ? 'degraded-sketch' : 'degraded-metadata');
    studio.setStudioLive(false);
    setModControlsAvailable(false);
    updateExportAvailability();
    transport.setMessage('Initialising degraded preview…');
    await bridge.init();
    bridge.setVolume(Number(dom.volumeSlider?.value ?? bridge.outputVolume));
    if (dom.tempoSlider) dom.tempoSlider.disabled = false;
    if (dom.volumeSlider) dom.volumeSlider.disabled = !canSketch;
    if (dom.tempoValue)
      dom.tempoValue.textContent = `${Math.round(bridge.getTempoBpm() ?? 125)} BPM`;
    if (!demos.length && dom.btnDemoLoad) dom.btnDemoLoad.disabled = false;
    if (!demos.length)
      transport.setMessage('Degraded mode — drop an .rbs file to inspect metadata.');
    refreshAudioPrompt();
  }

  /**
   * Bring the engine up, or fall back to the degraded player. Never throws
   * for an init failure — that is what the fallback is for — so everything
   * after it can rely on `bridge` being usable in one mode or the other.
   */
  async function initEngine() {
    try {
      transport.setMessage('Initialising audio engine…');
      await bridge.init();
      if (bridge instanceof WasmAudioBridge) {
        transport.applyAudioDiagnostics(bridge);
      }
      setPlayerMode('wasm');
      studio.setStudioLive(true);
      setModControlsAvailable(modsSupported());
      setModStatus('No mod loaded', false);
      updateExportAvailability();
      bridge.setVolume(Number(dom.volumeSlider?.value ?? bridge.outputVolume));

      const tempoSupported = bridge.canSetTempo();
      if (dom.tempoSlider) {
        dom.tempoSlider.disabled = !tempoSupported;
        dom.tempoSlider.title = tempoSupported
          ? 'Set playback tempo (BPM)'
          : 'Tempo control will unlock when WASM tempo API is implemented';
      }
      if (tempoSupported) {
        const engineBpm = bridge.getTempoBpm();
        if (typeof engineBpm === 'number' && engineBpm > 0) {
          if (dom.tempoSlider) dom.tempoSlider.value = String(Math.round(engineBpm));
          if (dom.tempoValue) dom.tempoValue.textContent = `${Math.round(engineBpm)} BPM`;
        }
      } else if (dom.tempoValue) {
        dom.tempoValue.textContent = 'WASM TBD';
      }

      if (!demos.length && dom.btnDemoLoad) dom.btnDemoLoad.disabled = true;
      if (!demos.length)
        transport.setMessage('No demos configured — drop an .rbs file to preview.');

      pendingPatch = readPatchFromSearch(window.location.search);
      refreshAudioPrompt();
    } catch (err) {
      console.error('WASM init failed:', err);
      const failure = classifyInitError(err);
      await activateDegradedMode(failure.reason);
    }
  }

  /**
   * Load the `?play=` / `?src=` deep link, if the page has one.
   *
   * Runs after init has settled and has its own error handling: a missing or
   * unreachable file is a load failure to report, not an engine failure — it
   * must never tear down a working WASM bridge.
   */
  async function loadDeepLink() {
    const query = parsePlayerQuery();
    const srcUrl = initialSrc || query.src;
    if (srcUrl) {
      try {
        await loadDemoSong(srcUrl, query.label || 'linked preview', autoplay || query.autoplay);
      } catch {
        /* loadDemoSong already put the reason on the LCD */
      }
      if (query.src || query.playPath || initialSrc) scrollToPlayer();
    } else if (!degradedMode && demos[0] && dom.demoSelect) {
      dom.demoSelect.value = demos[0].src;
    }
  }

  async function bootstrap() {
    try {
      await initEngine();
    } finally {
      markEngineReady();
    }
    await loadDeepLink();
  }

  bootstrap().catch((err) => console.error('Player bootstrap failed:', err));
}
