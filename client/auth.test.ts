import { describe, expect, it, vi } from "vitest";

import { consumeLaunchToken, nvimWebSocketProtocols } from "./auth";

const token = "abcdefghijklmnopqrstuvwxyzABCDEFGH012345678";

describe("desktop launch authentication", () => {
  it("moves a valid fragment token into session storage and clears the URL", () => {
    const values = new Map<string, string>();
    const replaceState = vi.fn();
    const result = consumeLaunchToken(
      { hash: `#token=${token}`, pathname: "/", search: "?profile" },
      { replaceState },
      {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
      },
    );

    expect(result).toBe(token);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/?profile");
    expect(nvimWebSocketProtocols(result)).toEqual([
      "browser-nvim",
      `browser-nvim.auth.${token}`,
    ]);
  });

  it("reuses stored authentication and rejects malformed fragment values", () => {
    const storage = {
      getItem: () => token,
      setItem: vi.fn(),
    };
    expect(
      consumeLaunchToken(
        { hash: "", pathname: "/", search: "" },
        { replaceState: vi.fn() },
        storage,
      ),
    ).toBe(token);
    expect(
      consumeLaunchToken(
        { hash: "#token=invalid", pathname: "/", search: "" },
        { replaceState: vi.fn() },
        storage,
      ),
    ).toBeUndefined();
  });
});
