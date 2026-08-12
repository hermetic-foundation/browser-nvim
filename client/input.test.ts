import { describe, expect, it } from "vitest";

import {
  CompositionInput,
  formatMouseModifiers,
  isBrowserPasteShortcut,
  isCompositionKeydown,
  keyboardEventToNvimInput,
  keyboardVerticalScrollDirection,
  pointerActionToNvim,
  pointerButtonToNvim,
  textToNvimInput,
  wheelToNvim,
  type KeyboardEventLike,
} from "./input";

function keyEvent(key: string, overrides: Partial<KeyboardEventLike> = {}): KeyboardEventLike {
  return {
    altKey: false,
    ctrlKey: false,
    isComposing: false,
    key,
    metaKey: false,
    shiftKey: false,
    ...overrides,
  };
}

describe("textToNvimInput", () => {
  it("escapes every literal angle-bracket opener", () => {
    expect(textToNvimInput("a<CR><λ")).toBe("a<LT>CR><LT>λ");
  });
});

describe("keyboardEventToNvimInput", () => {
  it.each([
    ["Backspace", "<BS>"],
    ["Tab", "<Tab>"],
    ["Enter", "<CR>"],
    ["Escape", "<Esc>"],
    ["Delete", "<Del>"],
    ["Insert", "<Insert>"],
    ["Home", "<Home>"],
    ["End", "<End>"],
    ["PageUp", "<PageUp>"],
    ["PageDown", "<PageDown>"],
    ["ArrowUp", "<Up>"],
    ["ArrowDown", "<Down>"],
    ["ArrowLeft", "<Left>"],
    ["ArrowRight", "<Right>"],
    ["Help", "<Help>"],
    ["Undo", "<Undo>"],
  ])("maps browser key %s to %s", (key, expected) => {
    expect(keyboardEventToNvimInput(keyEvent(key))).toBe(expected);
  });

  it("maps every supported function-key boundary", () => {
    for (let number = 1; number <= 24; number += 1) {
      expect(keyboardEventToNvimInput(keyEvent(`F${number}`))).toBe(`<F${number}>`);
    }
    expect(keyboardEventToNvimInput(keyEvent("F0"))).toBeNull();
    expect(keyboardEventToNvimInput(keyEvent("F25"))).toBeNull();
  });

  it("uses S-C-M-D keyboard modifier notation in stable order", () => {
    expect(
      keyboardEventToNvimInput(
        keyEvent("a", { altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }),
      ),
    ).toBe("<S-C-M-D-a>");
    expect(keyboardEventToNvimInput(keyEvent("Tab", { shiftKey: true }))).toBe("<S-Tab>");
    expect(keyboardEventToNvimInput(keyEvent("<", { ctrlKey: true }))).toBe("<C-LT>");
    expect(keyboardEventToNvimInput(keyEvent(" ", { metaKey: true }))).toBe("<D-Space>");
  });

  it("does not encode Shift twice when the browser already produced printable text", () => {
    expect(keyboardEventToNvimInput(keyEvent("A", { shiftKey: true }))).toBe("A");
    expect(keyboardEventToNvimInput(keyEvent("!", { shiftKey: true }))).toBe("!");
  });

  it("preserves printable Unicode and escapes literal less-than", () => {
    expect(keyboardEventToNvimInput(keyEvent("λ"))).toBe("λ");
    expect(keyboardEventToNvimInput(keyEvent("😀"))).toBe("😀");
    expect(keyboardEventToNvimInput(keyEvent("<"))).toBe("<LT>");
  });

  it("treats AltGraph-produced text as printable instead of Ctrl+Alt notation", () => {
    expect(
      keyboardEventToNvimInput(
        keyEvent("@", {
          altKey: true,
          ctrlKey: true,
          getModifierState: (modifier) => modifier === "AltGraph",
        }),
      ),
    ).toBe("@");
  });

  it.each(["Shift", "Control", "Alt", "Meta", "Dead", "Process", "Unidentified", "AudioVolumeUp"])(
    "ignores non-input key %s",
    (key) => {
      expect(keyboardEventToNvimInput(keyEvent(key))).toBeNull();
    },
  );

  it("ignores composing and legacy IME keydown events", () => {
    expect(isCompositionKeydown(keyEvent("a", { isComposing: true }))).toBe(true);
    expect(isCompositionKeydown(keyEvent("a", { keyCode: 229 }))).toBe(true);
    expect(keyboardEventToNvimInput(keyEvent("a", { isComposing: true }))).toBeNull();
    expect(keyboardEventToNvimInput(keyEvent("a", { keyCode: 229 }))).toBeNull();
  });
});

describe("keyboardVerticalScrollDirection", () => {
  it.each([
    ["j", {}, 1],
    ["k", {}, -1],
    ["ArrowDown", {}, 1],
    ["ArrowUp", {}, -1],
    ["PageDown", {}, 1],
    ["PageUp", {}, -1],
    ["e", { ctrlKey: true }, 1],
    ["y", { ctrlKey: true }, -1],
    ["d", { ctrlKey: true }, 1],
    ["u", { ctrlKey: true }, -1],
  ])("recognizes %s with vertical intent", (key, overrides, expected) => {
    expect(keyboardVerticalScrollDirection(keyEvent(key, overrides))).toBe(expected);
  });

  it("does not infer momentum for unrelated, modified, or composing input", () => {
    expect(keyboardVerticalScrollDirection(keyEvent("g"))).toBeNull();
    expect(keyboardVerticalScrollDirection(keyEvent("j", { shiftKey: true }))).toBeNull();
    expect(keyboardVerticalScrollDirection(keyEvent("j", { altKey: true }))).toBeNull();
    expect(keyboardVerticalScrollDirection(keyEvent("j", { isComposing: true }))).toBeNull();
  });
});

describe("isBrowserPasteShortcut", () => {
  it("preserves the platform Ctrl/Cmd paste shortcuts for the browser", () => {
    expect(isBrowserPasteShortcut(keyEvent("v", { ctrlKey: true }))).toBe(true);
    expect(isBrowserPasteShortcut(keyEvent("V", { ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(isBrowserPasteShortcut(keyEvent("v", { metaKey: true }))).toBe(true);
  });

  it("leaves unrelated and AltGraph key combinations for Neovim input", () => {
    expect(isBrowserPasteShortcut(keyEvent("v"))).toBe(false);
    expect(isBrowserPasteShortcut(keyEvent("v", { altKey: true, ctrlKey: true }))).toBe(false);
    expect(
      isBrowserPasteShortcut(
        keyEvent("v", {
          altKey: true,
          ctrlKey: true,
          getModifierState: (modifier) => modifier === "AltGraph",
        }),
      ),
    ).toBe(false);
  });
});

describe("CompositionInput", () => {
  it("suppresses composing keydowns and emits a committed string exactly once", () => {
    const input = new CompositionInput();

    input.compositionStart();
    expect(input.isComposing).toBe(true);
    expect(input.keydown(keyEvent("x"))).toBeNull();
    expect(
      input.beforeInput({ data: "漢", inputType: "insertCompositionText", isComposing: true }),
    ).toEqual({ keys: null, preventDefault: false });

    expect(input.compositionEnd("漢<")).toBe("漢<LT>");
    expect(input.isComposing).toBe(false);
    expect(
      input.beforeInput({ data: "漢<", inputType: "insertFromComposition", isComposing: false }),
    ).toEqual({ keys: null, preventDefault: true });
    expect(input.inputFallback("漢<")).toBeNull();
    expect(input.beforeInput({ data: "z", inputType: "insertText", isComposing: false })).toEqual({
      keys: "z",
      preventDefault: true,
    });
  });

  it("does not suppress unrelated text after a composition commit", () => {
    const input = new CompositionInput();

    input.compositionStart();
    expect(input.compositionEnd("é")).toBe("é");
    expect(input.beforeInput({ data: "x", inputType: "insertText", isComposing: false })).toEqual({
      keys: "x",
      preventDefault: true,
    });
    expect(input.compositionEnd("")).toBeNull();
    expect(input.beforeInput({ data: null, inputType: "insertText", isComposing: false })).toEqual({
      keys: null,
      preventDefault: false,
    });
  });

  it("keeps ordinary textarea input as a fallback", () => {
    const input = new CompositionInput();

    expect(input.inputFallback("mobile<text")).toBe("mobile<LT>text");
    expect(input.inputFallback("")).toBeNull();
  });
});

describe("mouse conversion", () => {
  it("formats mouse modifiers using Neovim's S-C-A-D notation", () => {
    expect(formatMouseModifiers(keyEvent(""))).toBe("");
    expect(
      formatMouseModifiers(keyEvent("", { altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })),
    ).toBe("S-C-A-D-");
  });

  it.each([
    [0, "left"],
    [1, "middle"],
    [2, "right"],
    [3, null],
    [-1, null],
  ])("maps pointer button %i to %s", (button, expected) => {
    expect(pointerButtonToNvim(button)).toBe(expected);
  });

  it.each([
    ["pointerdown", 1, "press"],
    ["pointermove", 1, "drag"],
    ["pointermove", 0, null],
    ["pointerup", 0, "release"],
    ["pointercancel", 0, "release"],
    ["click", 0, null],
  ])("maps %s with buttons=%i to %s", (type, buttons, expected) => {
    expect(pointerActionToNvim({ type, buttons })).toBe(expected);
  });

  it.each([
    [0, -1, "up"],
    [0, 1, "down"],
    [-4, 1, "left"],
    [4, 1, "right"],
    [1, -1, "up"],
    [0, 0, null],
    [Number.NaN, 1, null],
    [0, Number.POSITIVE_INFINITY, null],
  ])("maps wheel delta (%s, %s) to %s", (deltaX, deltaY, expected) => {
    expect(wheelToNvim(deltaX, deltaY)).toBe(expected);
  });
});
