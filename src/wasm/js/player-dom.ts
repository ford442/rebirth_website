/**
 * DOM element lookup for the in-browser player UI.
 *
 * A single place to `querySelector` every element `player-ui.ts` (and its
 * transport/studio view collaborators) touch, so those modules only ever
 * deal with already-typed, already-nullable-checked refs.
 */

export interface PlayerDom {
  /** The player root element passed to `initPlayerUI` — for selectors not covered below. */
  root: HTMLElement;
  dropZone: HTMLElement | null;
  fileInput: HTMLInputElement | null;
  btnPlay: HTMLButtonElement | null;
  btnStop: HTMLButtonElement | null;
  btnLoad: HTMLButtonElement | null;
  /** "Click to start audio" prompt, shown while the AudioContext awaits a user gesture. */
  btnStartAudio: HTMLButtonElement | null;
  metaEl: HTMLElement | null;
  metaTitle: HTMLElement | null;
  metaAuthor: HTMLElement | null;
  metaBpm: HTMLElement | null;
  metaDevices: HTMLElement | null;
  messageEl: HTMLElement | null;
  demoSelect: HTMLSelectElement | null;
  btnDemoLoad: HTMLButtonElement | null;
  modFileInput: HTMLInputElement | null;
  btnModLoad: HTMLButtonElement | null;
  btnModClear: HTMLButtonElement | null;
  /** Toggles the loaded mod's extracted panel art as the player background. Hidden when none was extracted. */
  btnSkinToggle: HTMLButtonElement | null;
  modStatus: HTMLElement | null;
  btnBounce: HTMLButtonElement | null;
  btnStems: HTMLButtonElement | null;
  btnMidi: HTMLButtonElement | null;
  btnSaveRbs: HTMLButtonElement | null;
  /** Copies a `?p=` share link for the current working copy. */
  btnShare: HTMLButtonElement | null;
  shareStatus: HTMLElement | null;
  exportStatus: HTMLElement | null;
  /** Wrapper around the WebMIDI controls — hidden where the API is absent. */
  midiPanel: HTMLElement | null;
  /** The hardware-styled MIDI LED / connect toggle. */
  btnMidiIn: HTMLButtonElement | null;
  midiStatus: HTMLElement | null;
  volumeSlider: HTMLInputElement | null;
  volumeValue: HTMLElement | null;
  tempoSlider: HTMLInputElement | null;
  tempoValue: HTMLElement | null;
  fallbackEl: HTMLElement | null;
  fallbackHeadline: HTMLElement | null;
  fallbackDetail: HTMLElement | null;
  fallbackMode: HTMLElement | null;
  toastStack: HTMLElement | null;
  lcdStatus: HTMLElement | null;
  lcdStatusPanel: HTMLElement | null;
  lcdBpm: HTMLElement | null;
  lcdBar: HTMLElement | null;
  ledLabel: HTMLElement | null;
  stepDots: NodeListOf<Element>;
  meterSegments: NodeListOf<Element>;
  studioGrid: HTMLElement | null;
  studioHint: HTMLElement | null;
  studioBank: HTMLSelectElement | null;
  studioPattern: HTMLSelectElement | null;
  studioTabs: NodeListOf<HTMLButtonElement>;
  studioKnobs: NodeListOf<HTMLInputElement | HTMLSelectElement>;
  /** The 808/909 kit panel, filled by the studio view per machine. */
  studioKit: HTMLElement | null;
  /** The 16 editable pattern cells. */
  studioSteps: NodeListOf<HTMLButtonElement>;
  studioUndo: HTMLButtonElement | null;
  /** Pitch written to a TB-303 step that is switched on. */
  studioNote: HTMLSelectElement | null;
  studioNoteWrap: HTMLElement | null;
  /** Drum instrument whose bit a click toggles on the 808/909. */
  studioDrum: HTMLSelectElement | null;
  studioDrumWrap: HTMLElement | null;
}

export function queryPlayerDom(playerEl: HTMLElement): PlayerDom {
  return {
    root: playerEl,
    dropZone: playerEl.querySelector('#rbsDropZone'),
    fileInput: playerEl.querySelector('#rbsFileInput'),
    btnPlay: playerEl.querySelector('#rbsBtnPlay'),
    btnStop: playerEl.querySelector('#rbsBtnStop'),
    btnLoad: playerEl.querySelector('#rbsBtnLoad'),
    btnStartAudio: playerEl.querySelector('#rbsBtnStartAudio'),
    metaEl: playerEl.querySelector('#rbsMeta'),
    metaTitle: playerEl.querySelector('#rbsMetaTitle'),
    metaAuthor: playerEl.querySelector('#rbsMetaAuthor'),
    metaBpm: playerEl.querySelector('#rbsMetaBpm'),
    metaDevices: playerEl.querySelector('#rbsMetaDevices'),
    messageEl: playerEl.querySelector('#rbsMessage'),
    demoSelect: playerEl.querySelector('#rbsDemoSelect'),
    btnDemoLoad: playerEl.querySelector('#rbsBtnDemoLoad'),
    modFileInput: playerEl.querySelector('#rbsModFileInput'),
    btnModLoad: playerEl.querySelector('#rbsBtnModLoad'),
    btnModClear: playerEl.querySelector('#rbsBtnModClear'),
    btnSkinToggle: playerEl.querySelector('#rbsBtnSkinToggle'),
    modStatus: playerEl.querySelector('#rbsModStatus'),
    btnBounce: playerEl.querySelector('#rbsBtnBounce'),
    btnStems: playerEl.querySelector('#rbsBtnStems'),
    btnMidi: playerEl.querySelector('#rbsBtnMidi'),
    btnSaveRbs: playerEl.querySelector('#rbsBtnSaveRbs'),
    btnShare: playerEl.querySelector('#rbsBtnShare'),
    shareStatus: playerEl.querySelector('#rbsShareStatus'),
    exportStatus: playerEl.querySelector('#rbsExportStatus'),
    midiPanel: playerEl.querySelector('#rbsMidiPanel'),
    btnMidiIn: playerEl.querySelector('#rbsBtnMidiIn'),
    midiStatus: playerEl.querySelector('#rbsMidiStatus'),
    volumeSlider: playerEl.querySelector('#rbsVolume'),
    volumeValue: playerEl.querySelector('#rbsVolumeValue'),
    tempoSlider: playerEl.querySelector('#rbsTempo'),
    tempoValue: playerEl.querySelector('#rbsTempoValue'),
    fallbackEl: playerEl.querySelector('#rbsFallback'),
    fallbackHeadline: playerEl.querySelector('#rbsFallbackHeadline'),
    fallbackDetail: playerEl.querySelector('#rbsFallbackDetail'),
    fallbackMode: playerEl.querySelector('#rbsFallbackMode'),
    toastStack: playerEl.querySelector('#rbsToastStack'),
    lcdStatus: playerEl.querySelector('.player-lcd-status .lcd-value'),
    lcdStatusPanel: playerEl.querySelector('.player-lcd-status'),
    lcdBpm: playerEl.querySelector('.player-lcd-bpm .lcd-value'),
    lcdBar: playerEl.querySelector('.player-lcd-bar .lcd-value'),
    ledLabel: playerEl.querySelector('.player-led'),
    stepDots: playerEl.querySelectorAll('.step-dot'),
    meterSegments: playerEl.querySelectorAll('.meter-segment'),
    studioGrid: playerEl.querySelector('#rbsStudioGrid'),
    studioHint: playerEl.querySelector('#rbsStudioHint'),
    studioBank: playerEl.querySelector('#rbsStudioBank'),
    studioPattern: playerEl.querySelector('#rbsStudioPattern'),
    studioTabs: playerEl.querySelectorAll<HTMLButtonElement>('[data-studio-device]'),
    studioKnobs: playerEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      '[data-studio-param]'
    ),
    studioKit: playerEl.querySelector<HTMLElement>('[data-studio-kit]'),
    studioSteps: playerEl.querySelectorAll<HTMLButtonElement>('[data-studio-step]'),
    studioUndo: playerEl.querySelector('#rbsStudioUndo'),
    studioNote: playerEl.querySelector('#rbsStudioNote'),
    studioNoteWrap: playerEl.querySelector('[data-studio-note-wrap]'),
    studioDrum: playerEl.querySelector('#rbsStudioDrum'),
    studioDrumWrap: playerEl.querySelector('[data-studio-drum-wrap]'),
  };
}
