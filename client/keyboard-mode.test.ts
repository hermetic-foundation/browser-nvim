import { describe, expect, it } from "vitest";
import { DEFAULT_SHORTCUT, shortcutForEvent } from "./keyboard-mode";
import { isShortcut } from "../shared/preferences";
import type { KeyboardEventLike } from "./input";

const event: KeyboardEventLike = {
  key: " ", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, isComposing: false,
};

describe("keyboard mode shortcuts", () => {
  it("matches the default and canonicalizes configurable combinations", () => {
    expect(shortcutForEvent(event)).toBe(DEFAULT_SHORTCUT);
    expect(shortcutForEvent({ ...event, key: "y", altKey: true, shiftKey: false })).toBe("Ctrl+Alt+Y");
    expect(shortcutForEvent({ ...event, key: "F12", metaKey: true })).toBe("Ctrl+Shift+Meta+F12");
  });

  it("ignores composing, AltGr, pure modifiers, and unmodified keys", () => {
    expect(shortcutForEvent({ ...event, isComposing: true })).toBeNull();
    expect(shortcutForEvent({ ...event, keyCode: 229 })).toBeNull();
    expect(shortcutForEvent({ ...event, getModifierState: () => true })).toBeNull();
    expect(shortcutForEvent({ ...event, key: "Shift" })).toBeNull();
    expect(shortcutForEvent({ ...event, ctrlKey: false })).toBeNull();
  });

  it.each([null, "", "Space", "Shift+Y", "Ctrl+Ctrl+A", "Ctrl+F99"])("rejects %s", (value) => {
    expect(isShortcut(value)).toBe(false);
  });

  it.each(["Ctrl+Alt+Y", "Meta+F12", "Shift+Meta+Space", "Alt+Shift+X"])("accepts %s", (value) => {
    expect(isShortcut(value)).toBe(true);
  });
});
