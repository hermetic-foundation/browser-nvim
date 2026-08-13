import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { listWorkers, parseWorkerState, readWorker, workerStatePath } from "./worker-registry";

const sessionId = "0123456789abcdef0123456789abcdef";
const token = "abcdefghijklmnopqrstuvwxyzABCDEFGH012345678";

function state(pid = process.pid) {
  return {
    version: 1 as const,
    sessionId,
    host: "127.0.0.1" as const,
    port: 49_152,
    pid,
    token,
  };
}

describe("session worker registry", () => {
  it("validates private loopback worker state", () => {
    expect(parseWorkerState(state())).toEqual(state());
    expect(parseWorkerState({ ...state(), host: "0.0.0.0" })).toBeUndefined();
    expect(parseWorkerState({ ...state(), token: "short" })).toBeUndefined();
    expect(() => workerStatePath("/tmp/workers", "../escape")).toThrow(/Invalid/);
  });

  it("discovers only live, private, same-user worker files", async () => {
    const registry = await mkdtemp(join(tmpdir(), "browser-nvim-workers-"));
    const directory = join(registry, sessionId);
    await mkdir(directory, { mode: 0o700 });
    const path = workerStatePath(registry, sessionId);
    await writeFile(path, JSON.stringify(state()), { mode: 0o600 });
    expect(await readWorker(registry, sessionId)).toEqual(state());
    expect(await listWorkers(registry)).toEqual([state()]);

    await chmod(path, 0o644);
    expect(await readWorker(registry, sessionId)).toBeUndefined();
  });
});
