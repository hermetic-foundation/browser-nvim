import { isCompositionKeydown, type KeyboardEventLike } from "./input";

export const SHORTCUT_STORAGE_KEY = "browser-nvim.keyboard-toggle";
export const DEFAULT_SHORTCUT = "Ctrl+Shift+Space";

/** Canonical modified-key shortcuts; pure modifiers and IME/AltGr input are excluded. */
export function shortcutForEvent(event: KeyboardEventLike): string | null {
  if (isCompositionKeydown(event) || event.getModifierState?.("AltGraph") ||
      !(event.ctrlKey || event.altKey || event.metaKey)) return null;
  const key = event.key === " " ? "Space" : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  if (!/^(?:[A-Z0-9]|Space|F(?:[1-9]|1\d|2[0-4]))$/.test(key)) return null;
  return [
    event.ctrlKey ? "Ctrl" : "",
    event.altKey ? "Alt" : "",
    event.shiftKey ? "Shift" : "",
    event.metaKey ? "Meta" : "",
    key,
  ].filter(Boolean).join("+");
}

export function validShortcut(value: string | null): string {
  return value !== null && /^(?:(?:Ctrl\+)(?:Alt\+)?(?:Shift\+)?(?:Meta\+)?|Alt\+(?:Shift\+)?(?:Meta\+)?|(?:Shift\+)?Meta\+)(?:[A-Z0-9]|Space|F(?:[1-9]|1\d|2[0-4]))$/.test(value)
    ? value
    : DEFAULT_SHORTCUT;
}
