import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createRuntimeState,
  IDENTITY_FILE_NAME,
  parseEndpointState,
  RuntimeStateError,
} from "./runtime-state";

describe("runtime endpoint discovery", () => {
  it("publishes and removes a private versioned endpoint", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-nvim-runtime-"));
    const directory = join(root, "browser-nvim");
    const state = await createRuntimeState(directory);
    const endpoint = await state.publish(49_152);

    expect(parseEndpointState(JSON.parse(await readFile(state.endpointPath, "utf8")))).toEqual(
      endpoint,
    );
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(state.endpointPath)).mode & 0o777).toBe(0o600);

    await state.close();
    await expect(stat(state.endpointPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("holds an exclusive live-process lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-nvim-runtime-lock-"));
    const state = await createRuntimeState(root);
    await expect(createRuntimeState(root)).rejects.toBeInstanceOf(RuntimeStateError);
    await state.close();
  });

  it("retains a private endpoint identity across daemon generations", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-nvim-runtime-identity-"));
    const first = await createRuntimeState(root);
    const firstEndpoint = await first.publish(48_321);
    await first.close();

    const identityPath = join(root, IDENTITY_FILE_NAME);
    expect((await stat(identityPath)).mode & 0o777).toBe(0o600);
    const second = await createRuntimeState(root);
    expect(second.preferredPort).toBe(firstEndpoint.port);
    expect(second.token).toBe(firstEndpoint.token);
    expect(second.nonce).not.toBe(firstEndpoint.nonce);
    await second.close();
  });
});
