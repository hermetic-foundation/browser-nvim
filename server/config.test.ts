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
      maxSessions: 4,
    });
  });

  it("accepts deterministic Neovim arguments from the environment", () => {
    const config = readServerConfig({ BROWSER_NVIM_ARGS_JSON: '["--clean","-n"]' }, ["ignored.md"]);
    expect(config.nvimArguments).toEqual(["--clean", "-n"]);
  });

  it("accepts private ephemeral service discovery", () => {
    const config = readServerConfig({
      BROWSER_NVIM_HOST: "127.0.0.1",
      BROWSER_NVIM_PORT: "0",
      BROWSER_NVIM_RUNTIME_DIR: "/run/user/1000/browser-nvim",
      BROWSER_NVIM_MAX_SESSIONS: "8",
    });
    expect(config).toMatchObject({ port: 0, maxSessions: 8 });
  });

  it.each(["65536", "1.5", "invalid"])("rejects invalid port %s", (port) => {
    expect(() => readServerConfig({ BROWSER_NVIM_PORT: port })).toThrow(/BROWSER_NVIM_PORT/);
  });

  it("rejects undiscoverable or non-loopback runtime service configuration", () => {
    expect(() => readServerConfig({ BROWSER_NVIM_PORT: "0" })).toThrow(/RUNTIME_DIR/);
    expect(() =>
      readServerConfig({
        BROWSER_NVIM_HOST: "0.0.0.0",
        BROWSER_NVIM_PORT: "0",
        BROWSER_NVIM_RUNTIME_DIR: "/tmp/browser-nvim",
      }),
    ).toThrow(/HOST=127\.0\.0\.1/);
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
