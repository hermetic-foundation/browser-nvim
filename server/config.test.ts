import { describe, expect, it } from "vitest";

import { isAllowedWebSocketOrigin, readServerConfig } from "./config";

describe("readServerConfig", () => {
  it("uses loopback defaults and forwards CLI arguments to Neovim", () => {
    const config = readServerConfig({}, ["notes.md"]);

    expect(config).toMatchObject({
      host: "127.0.0.1",
      port: 4173,
      nvimExecutable: "nvim",
      nvimArguments: ["notes.md"],
      enableTestApi: false,
    });
  });

  it("accepts deterministic Neovim arguments from the environment", () => {
    const config = readServerConfig({ BROWSER_NVIM_ARGS_JSON: '["--clean","-n"]' }, ["ignored.md"]);
    expect(config.nvimArguments).toEqual(["--clean", "-n"]);
  });

  it.each(["0", "65536", "1.5", "invalid"])("rejects invalid port %s", (port) => {
    expect(() => readServerConfig({ BROWSER_NVIM_PORT: port })).toThrow(/BROWSER_NVIM_PORT/);
  });
});

describe("isAllowedWebSocketOrigin", () => {
  it("accepts same-origin browser and originless native clients", () => {
    expect(isAllowedWebSocketOrigin("127.0.0.1:4173", "http://127.0.0.1:4173")).toBe(true);
    expect(isAllowedWebSocketOrigin("127.0.0.1:4173", undefined)).toBe(true);
  });

  it("rejects cross-origin and malformed browser requests", () => {
    expect(isAllowedWebSocketOrigin("127.0.0.1:4173", "https://malicious.example")).toBe(false);
    expect(isAllowedWebSocketOrigin("127.0.0.1:4173", "not a url")).toBe(false);
  });
});

