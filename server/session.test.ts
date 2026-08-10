import { describe, expect, it } from "vitest";

import { sessionInternals } from "./session";

describe("Neovim session internals", () => {
  it("reads supported UI metadata", () => {
    expect(
      sessionInternals.parseApiMetadata([
        1,
        {
          version: { major: 0, minor: 12, patch: 4, prerelease: false },
          ui_options: ["rgb", "ext_linegrid"],
        },
      ]),
    ).toEqual({
      version: { major: 0, minor: 12, patch: 4, prerelease: false },
      uiOptions: ["rgb", "ext_linegrid"],
    });
  });

  it("slices partially accepted UTF-8 input at character boundaries", () => {
    expect(sessionInternals.remainingInputAfterBytes("abλ界", 4)).toBe("界");
    expect(sessionInternals.remainingInputAfterBytes("abλ界", 7)).toBe("");
  });

  it("rejects inconsistent or stalled input byte counts", () => {
    expect(() => sessionInternals.remainingInputAfterBytes("λ", 0)).toThrow(/no progress/);
    expect(() => sessionInternals.remainingInputAfterBytes("λ", 1)).toThrow(/middle/);
    expect(() => sessionInternals.remainingInputAfterBytes("λ", 3)).toThrow(/2-byte input/);
  });
});

