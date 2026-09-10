import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { EndpointState } from "../server/runtime-state";
import {
  launchBrowserNvim,
  parseNewOptions,
  readPrivateEndpoint,
  type LauncherDependencies,
} from "./index";

const endpoint: EndpointState = {
  version: 1,
  host: "127.0.0.1",
  port: 49_152,
  pid: process.pid,
  nonce: "0123456789abcdef0123456789abcdef",
  token: "abcdefghijklmnopqrstuvwxyzABCDEFGH012345678",
};

describe("new command arguments", () => {
  it("defaults to opening in the invoking directory", () => {
    expect(parseNewOptions([])).toEqual({ cwd: process.cwd(), output: "open" });
    expect(parseNewOptions(["--print-url"])).toEqual({ cwd: process.cwd(), output: "print" });
    expect(parseNewOptions(["--copy-url", "--cwd", "/tmp/a b"])).toEqual({ cwd: "/tmp/a b", output: "copy" });
    expect(parseNewOptions(["--cwd", ".", "--print-url"]).cwd).toBe(process.cwd());
  });

  it.each([
    ["--cwd"], ["--cwd", ""], ["--cwd", "--print-url"], ["--unknown"],
    ["--print-url", "--copy-url"], ["--copy-url", "--copy-url"], ["--cwd", "/tmp", "--cwd", "/"],
  ])("rejects invalid arguments %j", (...args) => {
    expect(() => parseNewOptions(args)).toThrow("Usage:");
  });
});

describe("desktop launcher", () => {
  it("opens an existing healthy service idempotently", async () => {
    const opened: string[] = [];
    const dependencies: LauncherDependencies = {
      startService: vi.fn(async () => undefined),
      readEndpoint: vi.fn(async () => endpoint),
      processExists: () => true,
      probe: vi.fn(async () => true),
      open: vi.fn(async (url) => {
        opened.push(url);
      }),
      delay: vi.fn(async () => undefined),
      now: () => 0,
    };

    await launchBrowserNvim(dependencies);
    await launchBrowserNvim(dependencies);

    expect(dependencies.startService).toHaveBeenCalledTimes(2);
    expect(new Set(opened).size).toBe(2);
    for (const address of opened) {
      const url = new URL(address);
      expect(url.hostname).toMatch(/^browser-nvim-[a-f0-9]{32}\.localhost$/);
      expect(url.hash).toBe(`#token=${endpoint.token}`);
    }
  });

  it("waits through stale and unhealthy discovery state", async () => {
    let now = 0;
    const readEndpoint = vi
      .fn<LauncherDependencies["readEndpoint"]>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(endpoint);
    const probe = vi
      .fn<LauncherDependencies["probe"]>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const open = vi.fn(async () => undefined);
    await launchBrowserNvim({
      startService: async () => undefined,
      readEndpoint,
      processExists: () => true,
      probe,
      open,
      delay: async () => {
        now += 50;
      },
      now: () => now,
    });
    expect(readEndpoint).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/browser-nvim-[a-f0-9]{32}\.localhost:49152\/#token=/));
  });

  it("rejects endpoint files readable by another user", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-nvim-launcher-"));
    const path = join(root, "endpoint.json");
    await writeFile(path, JSON.stringify(endpoint), { mode: 0o600 });
    expect(await readPrivateEndpoint(path)).toEqual(endpoint);
    await chmod(path, 0o644);
    expect(await readPrivateEndpoint(path)).toBeUndefined();
  });
});
