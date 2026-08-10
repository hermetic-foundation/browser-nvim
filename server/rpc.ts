import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";

import { decodeMultiStream, encode } from "@msgpack/msgpack";

export type RpcParameters = readonly unknown[];

export interface RpcCloseInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error: Error | null;
  readonly requested: boolean;
}

export interface IncomingRpcRequest {
  readonly id: number;
  readonly method: string;
  readonly params: RpcParameters;
  respond(result?: unknown): Promise<void>;
  reject(error: unknown): Promise<void>;
}

interface NvimRpcEvents {
  notification: [method: string, params: RpcParameters];
  request: [request: IncomingRpcRequest];
  close: [info: RpcCloseInfo];
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

const REQUEST = 0;
const RESPONSE = 1;
const NOTIFICATION = 2;
const MAX_REQUEST_ID = 0x7fff_ffff;

export class RpcProtocolError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "RpcProtocolError";
  }
}

export class RpcClientClosedError extends Error {
  public constructor(message = "Neovim RPC client is closed", options?: ErrorOptions) {
    super(message, options);
    this.name = "RpcClientClosedError";
  }
}

export class RpcRemoteError extends Error {
  public readonly method: string;
  public readonly details: unknown;

  public constructor(method: string, details: unknown) {
    super(`Neovim RPC request ${method} failed: ${describeError(details)}`);
    this.name = "RpcRemoteError";
    this.method = method;
    this.details = details;
  }
}

export class RpcResponseAlreadySentError extends Error {
  public constructor(id: number) {
    super(`A response for RPC request ${id} was already sent`);
    this.name = "RpcResponseAlreadySentError";
  }
}

export class NvimRpcClient extends EventEmitter<NvimRpcEvents> {
  public readonly closed: Promise<RpcCloseInfo>;

  private readonly process: ChildProcessWithoutNullStreams;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private resolveClosed!: (info: RpcCloseInfo) => void;
  private nextRequestId = 1;
  private closeInfo: RpcCloseInfo | null = null;
  private closing = false;

  public constructor(process: ChildProcessWithoutNullStreams) {
    super();
    this.process = process;
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });

    process.once("exit", this.handleProcessExit);
    process.once("close", this.handleProcessClose);
    process.once("error", this.handleProcessError);
    process.stdin.on("error", this.handleStdinError);

    if (process.exitCode !== null || process.signalCode !== null) {
      this.finish({
        code: process.exitCode,
        signal: process.signalCode,
        error: null,
        requested: false,
      });
      return;
    }

    void this.readFrames();
  }

  public get isClosed(): boolean {
    return this.closeInfo !== null;
  }

  public request<Result = unknown>(method: string, params: RpcParameters = []): Promise<Result> {
    this.assertCanWrite(method);
    const id = this.allocateRequestId();

    return new Promise<Result>((resolve, reject) => {
      this.pendingRequests.set(id, {
        method,
        resolve: (result) => resolve(result as Result),
        reject,
      });

      void this.writeFrame([REQUEST, id, method, params]).catch((error: unknown) => {
        const pending = this.pendingRequests.get(id);
        if (pending === undefined) {
          return;
        }
        this.pendingRequests.delete(id);
        pending.reject(toError(error, `Failed to write RPC request ${method}`));
      });
    });
  }

  public notify(method: string, params: RpcParameters = []): Promise<void> {
    this.assertCanWrite(method);
    return this.writeFrame([NOTIFICATION, method, params]);
  }

  public close(): Promise<RpcCloseInfo> {
    if (this.closeInfo !== null || this.closing) {
      return this.closed;
    }

    this.closing = true;
    this.rejectPending(new RpcClientClosedError("Neovim RPC client is closing"));

    if (this.process.exitCode !== null || this.process.signalCode !== null) {
      this.finish({
        code: this.process.exitCode,
        signal: this.process.signalCode,
        error: null,
        requested: true,
      });
    } else if (!this.process.stdin.destroyed && !this.process.stdin.writableEnded) {
      this.process.stdin.end();
    }

    return this.closed;
  }

  private readonly handleProcessExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.finish({ code, signal, error: null, requested: this.closing });
  };

  private readonly handleProcessClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.finish({ code, signal, error: null, requested: this.closing });
  };

  private readonly handleProcessError = (error: Error): void => {
    this.fail(error);
  };

  private readonly handleStdinError = (error: Error): void => {
    if (this.closeInfo === null) {
      this.fail(error);
    }
  };

  private async readFrames(): Promise<void> {
    try {
      for await (const frame of decodeMultiStream(this.process.stdout)) {
        if (this.closeInfo !== null) {
          return;
        }
        if (!this.closing) {
          this.handleFrame(frame);
        }
      }

      if (this.closeInfo === null) {
        if (!this.closing) {
          this.fail(new RpcClientClosedError("Neovim closed the RPC output stream"));
        }
      }
    } catch (error: unknown) {
      if (this.closeInfo === null) {
        this.fail(toError(error, "Failed to decode Neovim RPC output"));
      }
    }
  }

  private handleFrame(frame: unknown): void {
    if (!Array.isArray(frame) || frame.length === 0) {
      throw new RpcProtocolError("RPC frame must be a non-empty array");
    }

    switch (frame[0]) {
      case REQUEST:
        this.handleIncomingRequest(frame);
        return;
      case RESPONSE:
        this.handleResponse(frame);
        return;
      case NOTIFICATION:
        this.handleNotification(frame);
        return;
      default:
        throw new RpcProtocolError(`Unsupported RPC frame type: ${String(frame[0])}`);
    }
  }

  private handleIncomingRequest(frame: unknown[]): void {
    if (frame.length !== 4) {
      throw new RpcProtocolError("RPC request frame must have four elements");
    }

    const id = assertMessageId(frame[1]);
    const method = assertMethod(frame[2]);
    const params = assertParameters(frame[3]);
    let responded = false;

    const sendResponse = (error: unknown, result: unknown): Promise<void> => {
      if (responded) {
        return Promise.reject(new RpcResponseAlreadySentError(id));
      }
      responded = true;
      return this.writeFrame([RESPONSE, id, error, result]);
    };

    const request: IncomingRpcRequest = {
      id,
      method,
      params,
      respond: (result = null) => sendResponse(null, result),
      reject: (error) => sendResponse(serializeError(error), null),
    };

    try {
      if (!this.emit("request", request)) {
        void request
          .reject(new Error(`No handler is registered for RPC request ${method}`))
          .catch((error: unknown) => this.fail(toError(error, "Failed to reject an unhandled RPC request")));
      }
    } catch (error: unknown) {
      void request
        .reject(error)
        .catch((responseError: unknown) => this.fail(toError(responseError, "Failed to send an RPC error response")));
    }
  }

  private handleResponse(frame: unknown[]): void {
    if (frame.length !== 4) {
      throw new RpcProtocolError("RPC response frame must have four elements");
    }

    const id = assertMessageId(frame[1]);
    const pending = this.pendingRequests.get(id);
    if (pending === undefined) {
      throw new RpcProtocolError(`Received a response for unknown RPC request ${id}`);
    }

    this.pendingRequests.delete(id);
    if (frame[2] === null) {
      pending.resolve(frame[3]);
    } else {
      pending.reject(new RpcRemoteError(pending.method, frame[2]));
    }
  }

  private handleNotification(frame: unknown[]): void {
    if (frame.length !== 3) {
      throw new RpcProtocolError("RPC notification frame must have three elements");
    }

    this.emit("notification", assertMethod(frame[1]), assertParameters(frame[2]));
  }

  private writeFrame(frame: readonly unknown[]): Promise<void> {
    if (this.closing || this.closeInfo !== null) {
      return Promise.reject(new RpcClientClosedError());
    }

    let payload: Uint8Array;
    try {
      payload = encode(frame);
    } catch (error: unknown) {
      return Promise.reject(toError(error, "Failed to encode an RPC frame"));
    }

    return new Promise((resolve, reject) => {
      try {
        this.process.stdin.write(payload, (error?: Error | null) => {
          if (error === undefined || error === null) {
            resolve();
          } else {
            reject(error);
          }
        });
      } catch (error: unknown) {
        reject(toError(error, "Failed to write an RPC frame"));
      }
    });
  }

  private allocateRequestId(): number {
    const start = this.nextRequestId;
    do {
      const id = this.nextRequestId;
      this.nextRequestId = id === MAX_REQUEST_ID ? 1 : id + 1;
      if (!this.pendingRequests.has(id)) {
        return id;
      }
    } while (this.nextRequestId !== start);

    throw new RpcProtocolError("No RPC request IDs are available");
  }

  private assertCanWrite(method: string): void {
    assertMethod(method);
    if (
      this.closing ||
      this.closeInfo !== null ||
      this.process.stdin.destroyed ||
      this.process.stdin.writableEnded
    ) {
      throw new RpcClientClosedError();
    }
  }

  private fail(error: Error): void {
    if (this.closeInfo !== null) {
      return;
    }

    this.closing = true;
    if (!this.process.stdin.destroyed) {
      this.process.stdin.destroy();
    }
    this.finish({
      code: this.process.exitCode,
      signal: this.process.signalCode,
      error,
      requested: false,
    });
  }

  private finish(info: RpcCloseInfo): void {
    if (this.closeInfo !== null) {
      return;
    }

    this.closeInfo = info;
    this.closing = true;
    const pendingError =
      info.error ??
      new RpcClientClosedError(
        info.requested
          ? "Neovim RPC client closed"
          : `Neovim RPC process exited (code ${String(info.code)}, signal ${String(info.signal)})`,
      );
    this.rejectPending(pendingError);
    this.resolveClosed(info);
    this.emit("close", info);
  }

  private rejectPending(error: Error): void {
    for (const request of this.pendingRequests.values()) {
      request.reject(error);
    }
    this.pendingRequests.clear();
  }
}

function assertMessageId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RpcProtocolError("RPC message ID must be a non-negative safe integer");
  }
  return value;
}

function assertMethod(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new RpcProtocolError("RPC method must be a non-empty string");
  }
  return value;
}

function assertParameters(value: unknown): RpcParameters {
  if (!Array.isArray(value)) {
    throw new RpcProtocolError("RPC parameters must be an array");
  }
  return value;
}

function serializeError(error: unknown): unknown {
  if (error instanceof RpcRemoteError) {
    return error.details;
  }
  if (error instanceof Error) {
    return [0, error.message];
  }
  return error;
}

function describeError(error: unknown): string {
  if (Array.isArray(error) && typeof error[1] === "string") {
    return error[1];
  }
  if (typeof error === "string") {
    return error;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { readonly message?: unknown }).message;
    if (typeof message === "string") {
      return message;
    }
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function toError(error: unknown, fallbackMessage: string): Error {
  return error instanceof Error ? error : new Error(fallbackMessage, { cause: error });
}
