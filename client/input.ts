import type { MouseAction, MouseButton } from "../shared/protocol";

export interface ModifierEventLike {
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}

export interface KeyboardEventLike extends ModifierEventLike {
  readonly key: string;
  readonly isComposing: boolean;
  readonly keyCode?: number;
  getModifierState?(key: string): boolean;
}

export type VerticalScrollDirection = -1 | 1;

export interface BeforeInputEventLike {
  readonly data: string | null;
  readonly inputType: string;
  readonly isComposing: boolean;
}

export interface BeforeInputResult {
  readonly keys: string | null;
  readonly preventDefault: boolean;
}

export interface PointerActionEventLike {
  readonly type: string;
  readonly buttons: number;
}

type PointerMouseButton = Exclude<MouseButton, "wheel">;
type PointerMouseAction = Extract<MouseAction, "press" | "drag" | "release">;
type WheelMouseAction = Extract<MouseAction, "up" | "down" | "left" | "right">;

const specialKeys: Readonly<Record<string, string>> = {
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Backspace: "BS",
  Delete: "Del",
  End: "End",
  Enter: "CR",
  Escape: "Esc",
  Help: "Help",
  Home: "Home",
  Insert: "Insert",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Tab: "Tab",
  Undo: "Undo",
};

const ignoredKeys = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Dead",
  "Fn",
  "FnLock",
  "Hyper",
  "Meta",
  "NumLock",
  "Process",
  "ScrollLock",
  "Shift",
  "Super",
  "Symbol",
  "SymbolLock",
  "Unidentified",
]);

const functionKeyPattern = /^F(?:[1-9]|1\d|2[0-4])$/;
const anyFunctionKeyPattern = /^F\d+$/;

/** Escape text for nvim_input(), where an unescaped "<" starts key notation. */
export function textToNvimInput(text: string): string {
  return text.replaceAll("<", "<LT>");
}

/** True for keydown events generated as part of an IME composition. */
export function isCompositionKeydown(event: KeyboardEventLike): boolean {
  return event.isComposing || event.keyCode === 229 || event.key === "Process";
}

/** Convert a browser keydown into nvim_input() key notation. */
export function keyboardEventToNvimInput(event: KeyboardEventLike): string | null {
  if (isCompositionKeydown(event) || ignoredKeys.has(event.key)) {
    return null;
  }

  const specialKey = specialKeys[event.key] ?? (functionKeyPattern.test(event.key) ? event.key : undefined);
  if (specialKey !== undefined) {
    return formatKeyboardNotation(specialKey, keyboardModifiers(event, true));
  }

  if (anyFunctionKeyPattern.test(event.key) || !isPrintableKey(event.key)) {
    return null;
  }

  const modifiers = keyboardModifiers(event, false);
  if (modifiers.length === 0) {
    return textToNvimInput(event.key);
  }

  const key = event.key === "<" ? "LT" : event.key === " " ? "Space" : event.key;
  return formatKeyboardNotation(key, modifiers);
}

/** Recognize keys whose ordinary Neovim meaning is a vertical viewport motion. */
export function keyboardVerticalScrollDirection(
  event: KeyboardEventLike,
): VerticalScrollDirection | null {
  if (event.altKey || event.metaKey || event.shiftKey || isCompositionKeydown(event)) {
    return null;
  }
  if (!event.ctrlKey) {
    if (event.key === "j" || event.key === "ArrowDown" || event.key === "PageDown") {
      return 1;
    }
    if (event.key === "k" || event.key === "ArrowUp" || event.key === "PageUp") {
      return -1;
    }
    return null;
  }
  const key = event.key.toLowerCase();
  if (key === "d" || key === "e" || key === "f") {
    return 1;
  }
  if (key === "b" || key === "u" || key === "y") {
    return -1;
  }
  return null;
}

/** Let the browser deliver its ordinary paste event for platform paste shortcuts. */
export function isBrowserPasteShortcut(event: KeyboardEventLike): boolean {
  if (event.key.toLowerCase() !== "v" || event.altKey || event.getModifierState?.("AltGraph") === true) {
    return false;
  }
  return event.metaKey || event.ctrlKey;
}

/** Format nvim_input_mouse() modifiers in stable S-C-A-D order. */
export function formatMouseModifiers(event: ModifierEventLike): string {
  const modifiers: string[] = [];
  if (event.shiftKey) {
    modifiers.push("S");
  }
  if (event.ctrlKey) {
    modifiers.push("C");
  }
  if (event.altKey) {
    modifiers.push("A");
  }
  if (event.metaKey) {
    modifiers.push("D");
  }
  return modifiers.length === 0 ? "" : `${modifiers.join("-")}-`;
}

/** Map PointerEvent.button to a button accepted by the browser protocol. */
export function pointerButtonToNvim(button: number): PointerMouseButton | null {
  switch (button) {
    case 0:
      return "left";
    case 1:
      return "middle";
    case 2:
      return "right";
    default:
      return null;
  }
}

/** Map pointer event types to ordinary nvim_input_mouse() actions. */
export function pointerActionToNvim(event: PointerActionEventLike): PointerMouseAction | null {
  switch (event.type) {
    case "pointerdown":
      return "press";
    case "pointermove":
      return event.buttons === 0 ? null : "drag";
    case "pointercancel":
    case "pointerup":
      return "release";
    default:
      return null;
  }
}

/** Map the dominant wheel delta to a single nvim_input_mouse() direction. */
export function wheelToNvim(deltaX: number, deltaY: number): WheelMouseAction | null {
  if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || (deltaX === 0 && deltaY === 0)) {
    return null;
  }

  if (Math.abs(deltaX) > Math.abs(deltaY)) {
    return deltaX < 0 ? "left" : "right";
  }
  return deltaY < 0 ? "up" : "down";
}

/**
 * Small state machine for wiring keydown/composition/beforeinput handlers.
 * It has no DOM side effects and ensures an IME commit is emitted only once.
 */
export class CompositionInput {
  private composing = false;
  private pendingCommit: string | null = null;

  public get isComposing(): boolean {
    return this.composing;
  }

  public compositionStart(): void {
    this.composing = true;
    this.pendingCommit = null;
  }

  public compositionEnd(text: string): string | null {
    this.composing = false;
    this.pendingCommit = text.length === 0 ? null : text;
    return text.length === 0 ? null : textToNvimInput(text);
  }

  public keydown(event: KeyboardEventLike): string | null {
    if (this.composing) {
      return null;
    }
    const keys = keyboardEventToNvimInput(event);
    if (keys !== null) {
      this.pendingCommit = null;
    }
    return keys;
  }

  public beforeInput(event: BeforeInputEventLike): BeforeInputResult {
    if (this.composing || event.isComposing || event.data === null || event.data.length === 0) {
      return { keys: null, preventDefault: false };
    }

    const isCompositionCommit =
      event.inputType === "insertCompositionText" || event.inputType === "insertFromComposition";
    if (isCompositionCommit && event.data === this.pendingCommit) {
      // Keep the commit until a possible input event. Some engines expose a
      // non-cancelable beforeinput and will update the proxy despite our
      // preventDefault(), so the fallback must be able to suppress it too.
      return { keys: null, preventDefault: true };
    }

    this.pendingCommit = null;
    return { keys: textToNvimInput(event.data), preventDefault: true };
  }

  /** Convert a textarea input fallback while deduplicating an IME commit. */
  public inputFallback(text: string): string | null {
    if (text.length === 0) {
      return null;
    }
    if (text === this.pendingCommit) {
      this.pendingCommit = null;
      return null;
    }
    this.pendingCommit = null;
    return textToNvimInput(text);
  }
}

function keyboardModifiers(event: KeyboardEventLike, includeUnmodifiedShift: boolean): readonly string[] {
  const altGraph = event.getModifierState?.("AltGraph") === true;
  const hasNonShiftModifier = (event.ctrlKey || event.altKey) && !altGraph || event.metaKey;
  const modifiers: string[] = [];

  if (event.shiftKey && (includeUnmodifiedShift || hasNonShiftModifier)) {
    modifiers.push("S");
  }
  if (event.ctrlKey && !altGraph) {
    modifiers.push("C");
  }
  if (event.altKey && !altGraph) {
    modifiers.push("M");
  }
  if (event.metaKey) {
    modifiers.push("D");
  }
  return modifiers;
}

function formatKeyboardNotation(key: string, modifiers: readonly string[]): string {
  return `<${modifiers.length === 0 ? "" : `${modifiers.join("-")}-`}${key}>`;
}

function isPrintableKey(key: string): boolean {
  const codePoint = key.codePointAt(0);
  return (
    Array.from(key).length === 1 &&
    codePoint !== undefined &&
    !(codePoint <= 0x1f || codePoint === 0x7f)
  );
}
