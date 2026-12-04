export type TimedWordLook = 'white' | 'black' | 'side-panel' | 'under-sound' | 'below-picture';

/** Caption sizing uses complete readable lines, never a fraction of the video. */
export const captionReaderLook = {
  minimumFont: 12,
  maximumDockedFont: 32,
  maximumReadingWidth: 768,
  videoPlayer: 'relative flex max-h-[100dvh] w-full min-w-0 flex-col overflow-hidden rounded-2xl border border-[var(--border-primary)] bg-black shadow-[0_0_20px_rgba(0,0,0,0.2)]',
  picture: 'relative min-h-0 w-full flex-1 overflow-hidden rounded-[inherit] bg-black',
  overlay: 'pointer-events-none absolute inset-0 z-50 overflow-hidden',
  overlayPositioner: 'pointer-events-auto absolute left-0 top-0 cursor-default touch-none select-none',
  dock: 'relative w-full shrink-0 overflow-hidden border-t border-[var(--border-primary)] bg-background text-foreground',
  dockPositioner: 'relative h-full w-full cursor-default',
  dockShell: 'relative isolate mx-auto flex h-full max-w-3xl flex-col',
  dockToolbar: 'relative flex shrink-0 items-center justify-center py-1',
  segment: 'py-1 leading-relaxed transition-opacity duration-200 motion-reduce:transition-none',
  lineHeight: 1.625,
  textInset: 8,
  passageBlockInset: 4,
  inlineInset: 12,
  wordInlineInset: 4,
  frameInset: 16,
  controlsGap: 8,
  readableLines: 2,
  /** A picture narrower than this (a phone's inline player) shows its captions as one band along its foot: `narrowLines` lines
   *  at `narrowFontScale` of the chosen size, `narrowInset` from each side, with its controls behind one settings button. */
  narrowFrame: 480,
  narrowLines: 1,
  narrowFontScale: 0.86,
  narrowInset: 8,
  /** The narrow band holds its words and the one settings button side by side; both take the band's height, so the words
   *  scroll inside it and never spill over the picture. */
  band: 'flex-row',
  shell: 'relative isolate flex h-full rounded-lg',
  /** The reader's words above its controls (the shell's direction when it is not a narrow band). */
  stack: 'flex-col',
  scroll: 'screen-edge-fade min-h-0 flex-1 overflow-y-auto px-3 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
  toolbar: 'relative z-30 flex shrink-0 items-center justify-center gap-1 py-1',
  fade: 'linear-gradient(to bottom, transparent 0, black min(8px, 15%), black calc(100% - min(8px, 15%)), transparent 100%)',
} as const;

/** The end card covers the whole picture: the player hides its controls while the card is open, so the card never
 * depends on the space they hold and never moves when they would show. A short picture scrolls the card's actions. */
export const playbackCompletionLook = {
  overlay: 'absolute inset-0 z-30 flex min-h-0 items-center justify-center overflow-hidden bg-background/80 p-2 text-foreground backdrop-blur-sm sm:p-6',
  card: 'max-h-full w-full max-w-xl overflow-y-auto rounded-2xl border border-input bg-popover p-2 shadow-2xl focus-visible:outline-2 focus-visible:outline-ring sm:p-5',
  title: 'text-base font-semibold leading-tight sm:text-2xl',
  // Previous, Replay and Next side by side at every width: each keeps its place, and a phone's short picture still holds
  // all three in one row under the title.
  actions: 'mt-2 grid-cols-3 sm:mt-5',
  // Replay alone (a host that knows no order): one button, centred under the title.
  actionsAlone: 'mt-2 grid-cols-1 justify-items-center sm:mt-5',
  action: 'min-h-11 w-full min-w-0 whitespace-normal px-2 sm:px-4',
  actionContent: 'flex min-w-0 max-w-full flex-col items-center justify-center',
  actionLabel: 'flex items-center justify-center gap-2',
  // The place's name under Previous or Next, in the button's own ink a little quieter, so it reads on every face. A phone's
  // three buttons are too narrow for it: there the button's spoken name still says where it goes.
  detail: 'mt-1 hidden max-w-full truncate text-center text-xs font-medium opacity-80 sm:block',
  icon: 'size-4 shrink-0',
} as const;

/** The outline a caption draws when it has no background of its own: a dark edge under white words, a light edge under black
 * words, so the words read on any picture. */
export const captionHalo = {
  white: '0 0 2px #000, 0 0 4px #000, 0 0 8px rgba(0,0,0,0.9)',
  black: '0 0 2px #fff, 0 0 4px #fff, 0 0 8px rgba(255,255,255,0.9)',
} as const;

/** `band` lays the words and the one settings button side by side (a narrow picture's caption band). */
export function captionShellClass(background: boolean, color: 'white' | 'black', band = false) {
  return [captionReaderLook.shell, band ? captionReaderLook.band : captionReaderLook.stack, background ? color === 'white' ? 'bg-black/70 shadow-lg backdrop-blur-sm' : 'bg-white/50 shadow-lg backdrop-blur-sm' : 'bg-transparent'].join(' ');
}

/** The caption reader's own controls take the caption's colour, not the page's: the shared buttons read their colours from the
 *  page's text and glass variables, which on the reader's dark (or light) ground would draw them dark on dark. White captions
 *  give white controls (seven tenths, full under the pointer, a faint white fill), black captions the same in black; with no
 *  background each control keeps a faint dark disc of its own, so it reads over any picture. */
const CAPTION_CONTROL_COLOURS = {
  white: '[--text-muted:rgba(255,255,255,0.7)] [--text-primary:#fff] [--glass-bg-hover:rgba(255,255,255,0.2)] [--glass-bg-active:rgba(255,255,255,0.1)]',
  black: '[--text-muted:rgba(0,0,0,0.7)] [--text-primary:#000] [--glass-bg-hover:rgba(0,0,0,0.2)] [--glass-bg-active:rgba(0,0,0,0.1)]',
} as const;

/** The caption reader's controls over the picture hide with the player's own controls: while the picture plays and the
 *  pointer is away they fade out in place (no line moves) and take no presses, and they come back when the pointer returns,
 *  on a tap, or when one of them takes keyboard focus. */
const CAPTION_TOOLBAR_SHOWN = 'pointer-events-auto opacity-100 transition-opacity duration-200 motion-reduce:transition-none';
const CAPTION_TOOLBAR_AWAY = 'opacity-0 pointer-events-none transition-opacity duration-200 motion-reduce:transition-none focus-within:opacity-100 focus-within:pointer-events-auto';

export function captionToolbarClass(background: boolean, color: 'white' | 'black', shown = true) {
  return [
    captionReaderLook.toolbar,
    shown ? CAPTION_TOOLBAR_SHOWN : CAPTION_TOOLBAR_AWAY,
    background ? CAPTION_CONTROL_COLOURS[color] : CAPTION_CONTROL_COLOURS.white,
    background ? color === 'white' ? 'border-t border-white/10' : 'border-t border-black/10' : '[&_button]:bg-black/30 [&_button:hover]:bg-black/50',
  ].join(' ');
}

/** A player that fills the window (media-playback setPlayerFillsWindow sets data-fills-window when the browser gives it no
 *  fullscreen of its own): the whole window at its live height, square, with no frame, so turning a phone turns it too. */
export const playerFillsWindowClass = 'data-[fills-window=true]:fixed data-[fills-window=true]:inset-0 data-[fills-window=true]:h-dvh data-[fills-window=true]:max-h-none data-[fills-window=true]:w-screen data-[fills-window=true]:aspect-auto data-[fills-window=true]:rounded-none data-[fills-window=true]:border-0 data-[fills-window=true]:shadow-none';

/** The one settings button at the end of a narrow caption band: the caption's colours, hidden with the player's controls the
 *  same way the toolbar is, and no rule above it (it sits beside the words, not under them). */
export function captionSettingsClass(background: boolean, color: 'white' | 'black', shown = true) {
  return [
    'relative z-30 flex shrink-0 items-center pr-1',
    shown ? CAPTION_TOOLBAR_SHOWN : CAPTION_TOOLBAR_AWAY,
    background ? CAPTION_CONTROL_COLOURS[color] : CAPTION_CONTROL_COLOURS.white,
    background ? '' : '[&_button]:bg-black/30 [&_button:hover]:bg-black/50',
  ].join(' ');
}

/** The existing caption/reader appearance, shared by every timed-word action. */
export function timedWordClass(look: TimedWordLook, active: boolean, past: boolean) {
  const color = look === 'white'
    ? active ? 'bg-white/30 text-white' : past ? 'text-white/90' : 'text-white/50'
    : look === 'black'
      ? active ? 'bg-black/30 text-black' : past ? 'text-black/90' : 'text-black/50'
      : look === 'side-panel'
        ? active ? 'bg-white/25 text-white' : past ? 'text-white/90 hover:bg-white/15' : 'text-white/80 hover:bg-white/15 hover:text-white'
        : active ? 'bg-[color-mix(in_srgb,var(--accent)_20%,transparent)] text-foreground' : past ? 'text-foreground hover:bg-accent' : 'text-muted-foreground hover:bg-accent hover:text-foreground';
  return ['inline rounded px-0.5 text-left transition motion-reduce:transition-none', look === 'white' || look === 'black' ? 'hover:bg-white/20' : '', color].join(' ');
}

export function timedPassageClass(look: TimedWordLook) {
  return look === 'below-picture' ? 'whitespace-pre-line text-left text-foreground' : look === 'white' ? 'text-white/90' : look === 'black' ? 'text-black/90' : look === 'side-panel' ? 'text-left text-white/90 transition hover:text-white' : 'text-left text-muted-foreground transition hover:text-foreground';
}
