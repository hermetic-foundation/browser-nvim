import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { decodeMultiStream, encode } from "@msgpack/msgpack";
import { describe, expect, it, vi } from "vitest";

import {
  NvimRpcClient,
  RpcClientClosedError,
  RpcProtocolError,
  RpcRemoteError,
  type IncomingRpcRequest,
} from "./rpc";

interface FakeChild {
  readonly child: ChildProcessWithoutNullStreams;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  exit(code: number | null, signal?: NodeJS.Signals | null): void;
  fail(error: Error): void;
}

function createFakeChild(): FakeChild {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const shape = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
  const child = shape as unknown as ChildProcessWithoutNullStreams;

  return {
    child,
    stdin,
    stdout,
    exit(code, signal = null) {
      shape.exitCode = code;
      shape.signalCode = signal;
      emitter.emit("exit", code, signal);
    },
    fail(error) {
      emitter.emit("error", error);
    },
  };
}

async function nextFrame(iterator: AsyncIterator<unknown>): Promise<unknown> {
  const result = await iterator.next();
  if (result.done === true) {
    throw new Error("RPC output ended before a frame was written");
  }
  return result.value;
}

function writeFrame(stream: PassThrough, frame: unknown): void {
  stream.write(Buffer.from(encode(frame)));
}

async function stop(client: NvimRpcClient, fake: FakeChild): Promise<void> {
  if (!client.isClosed) {
    const closed = client.close();
    fake.exit(0);
    fake.stdout.end();
    await closed;
  }
}

describe("NvimRpcClient", () => {
  it("decodes fragmented and concatenated MessagePack notifications", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);
    const notifications: Array<[string, readonly unknown[]]> = [];
    client.on("notification", (method, params) => notifications.push([method, params]));

    const bytes = Buffer.concat([
      Buffer.from(encode([2, "redraw", [["flush", []]]])),
      Buffer.from(encode([2, "nvim_error_event", [1, "bad command"]])),
    ]);
    fake.stdout.write(bytes.subarray(0, 1));
    fake.stdout.write(bytes.subarray(1, 7));
    fake.stdout.write(bytes.subarray(7));

    await vi.waitFor(() => {
      expect(notifications).toEqual([
        ["redraw", [["flush", []]]],
        ["nvim_error_event", [1, "bad command"]],
      ]);
    });
    await stop(client, fake);
  });

  it("correlates out-of-order responses with their requests", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);
    const output = decodeMultiStream(fake.stdin)[Symbol.asyncIterator]();

    const firstResult = client.request<string>("first", [1]);
    const secondResult = client.request<string>("second", [2]);
    const firstFrame = await nextFrame(output);
    const secondFrame = await nextFrame(output);

    expect(firstFrame).toEqual([0, 1, "first", [1]]);
    expect(secondFrame).toEqual([0, 2, "second", [2]]);

    writeFrame(fake.stdout, [1, 2, null, "second result"]);
    writeFrame(fake.stdout, [1, 1, null, "first result"]);

    await expect(secondResult).resolves.toBe("second result");
    await expect(firstResult).resolves.toBe("first result");
    await stop(client, fake);
  });

  it("surfaces structured errors returned by Neovim", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);
    const output = decodeMultiStream(fake.stdin)[Symbol.asyncIterator]();

    const result = client.request("nvim_command", ["invalid"]);
    await nextFrame(output);
    writeFrame(fake.stdout, [1, 1, [0, "E492: Not an editor command"], null]);

    await expect(result).rejects.toEqual(
      expect.objectContaining<RpcRemoteError>({
        name: "RpcRemoteError",
        method: "nvim_command",
        details: [0, "E492: Not an editor command"],
        message: expect.stringContaining("E492") as unknown as string,
      }),
    );
    await stop(client, fake);
  });

  it("writes notifications without allocating a request", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);
    const output = decodeMultiStream(fake.stdin)[Symbol.asyncIterator]();

    const written = client.notify("nvim_input", ["ihello"]);
    await expect(nextFrame(output)).resolves.toEqual([2, "nvim_input", ["ihello"]]);
    await written;
    await stop(client, fake);
  });

  it("exposes inbound requests and sends exactly one response", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);
    const output = decodeMultiStream(fake.stdin)[Symbol.asyncIterator]();
    let incoming: IncomingRpcRequest | undefined;

    client.on("request", (request) => {
      incoming = request;
      void request.respond({ ready: true });
    });
    writeFrame(fake.stdout, [0, 41, "vimenter", ["argument"]]);

    await expect(nextFrame(output)).resolves.toEqual([1, 41, null, { ready: true }]);
    expect(incoming).toMatchObject({ id: 41, method: "vimenter", params: ["argument"] });
    await expect(incoming?.respond()).rejects.toThrow("already sent");
    await stop(client, fake);
  });

  it("rejects an inbound request when no handler is registered", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);
    const output = decodeMultiStream(fake.stdin)[Symbol.asyncIterator]();

    writeFrame(fake.stdout, [0, 7, "unknown_method", []]);

    await expect(nextFrame(output)).resolves.toEqual([
      1,
      7,
      [0, "No handler is registered for RPC request unknown_method"],
      null,
    ]);
    await stop(client, fake);
  });

  it("rejects pending work and reports an unexpected process exit", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);
    const pending = client.request("nvim_get_mode");

    fake.exit(17);

    await expect(pending).rejects.toBeInstanceOf(RpcClientClosedError);
    await expect(client.closed).resolves.toEqual({
      code: 17,
      signal: null,
      error: null,
      requested: false,
    });
    expect(client.isClosed).toBe(true);
  });

  it("propagates child process errors to pending work and close information", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);
    const pending = client.request("nvim_get_api_info");
    const processError = new Error("spawn failed");

    fake.fail(processError);

    await expect(pending).rejects.toBe(processError);
    await expect(client.closed).resolves.toMatchObject({
      code: null,
      signal: null,
      error: processError,
      requested: false,
    });
  });

  it("gracefully ends stdin, rejects new work, and resolves once Neovim exits", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);

    const closing = client.close();
    expect(client.close()).toBe(closing);
    expect(fake.stdin.writableEnded).toBe(true);
    expect(() => client.request("nvim_get_mode")).toThrow(RpcClientClosedError);

    fake.exit(0);

    await expect(closing).resolves.toEqual({
      code: 0,
      signal: null,
      error: null,
      requested: true,
    });
  });

  it("closes the client when Neovim sends a malformed frame", async () => {
    const fake = createFakeChild();
    const client = new NvimRpcClient(fake.child);

    writeFrame(fake.stdout, [2, "redraw", "not an argument array"]);

    const info = await client.closed;
    expect(info.error).toBeInstanceOf(RpcProtocolError);
    expect(info.requested).toBe(false);
    expect(fake.stdin.destroyed).toBe(true);
  });
});
