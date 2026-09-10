import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { TextDecoder } from "node:util";

import WebSocket, { type RawData } from "ws";

import {
  MAX_TEXT_BYTES,
  PROTOCOL_VERSION,
  type ApiVersion,
  type ClientMessage,
  type ServerMessage,
} from "../shared/protocol";
import { InvalidClientMessageError, parseClientMessage } from "./messages";
import { NvimRpcClient, type RpcCloseInfo } from "./rpc";

interface ApiMetadata {
  readonly version: ApiVersion;
  readonly uiOptions: readonly string[];
}

interface PendingWheelDelta {
  readonly grid: number;
  readonly result: Promise<number | null>;
  readonly window: unknown;
  used: boolean;
}

export interface NvimSessionOptions {
  readonly sessionId?: string;
  readonly persistent?: boolean;
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly cwd: string;
  readonly closeGracePeriodMs?: number;
  readonly terminateGracePeriodMs?: number;
  readonly spawnProcess?: (
    executable: string,
    arguments_: readonly string[],
    cwd: string,
  ) => ChildProcessWithoutNullStreams;
}

const DEFAULT_CLOSE_GRACE_PERIOD_MS = 750;
const DEFAULT_TERMINATE_GRACE_PERIOD_MS = 750;
const BROWSER_NVIM_PREINIT_COMMAND = "let g:browser_nvim = v:true | setglobal scrolloff=5";
const INPUT_RETRY_DELAY_MS = 1;
const MAX_CONSECUTIVE_INPUT_STALLS = 100;
const MAX_QUEUED_CLIENT_MESSAGES = 512;
const MAX_WEBSOCKET_BUFFERED_BYTES = MAX_TEXT_BYTES * 4;
const WINDOW_TOPLINE_LUA = `
local win = ...
if not vim.api.nvim_win_is_valid(win) then
  return nil
end
return vim.api.nvim_win_call(win, function()
  return vim.fn.line('w0')
end)
`;
export interface SessionDiagnostics {
  readonly pid: number | null;
  readonly attached: boolean;
  readonly uis: readonly unknown[];
  readonly bufferLines: readonly string[];
  readonly mode: unknown;
  readonly closed: boolean;
}

function defaultSpawn(
  executable: string,
  arguments_: readonly string[],
  cwd: string,
): ChildProcessWithoutNullStreams {
  return spawn(executable, arguments_, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function updateGridWindows(events: readonly unknown[], windows: Map<number, unknown>): void {
  for (const rawEvent of events) {
    if (!Array.isArray(rawEvent) || typeof rawEvent[0] !== "string") {
      continue;
    }
    for (let index = 1; index < rawEvent.length; index += 1) {
      const parameters = rawEvent[index];
      if (!Array.isArray(parameters) || !Number.isSafeInteger(parameters[0])) {
        continue;
      }
      const grid = parameters[0] as number;
      if (rawEvent[0] === "win_pos" || rawEvent[0] === "win_float_pos" || rawEvent[0] === "win_viewport") {
        windows.set(grid, parameters[1]);
      } else if (rawEvent[0] === "grid_destroy") {
        windows.delete(grid);
      }
    }
  }
}

function hasGridRedraw(events: readonly unknown[], grid: number): boolean {
  return events.some(
    (rawEvent) =>
      Array.isArray(rawEvent) &&
      (rawEvent[0] === "grid_line" || rawEvent[0] === "grid_scroll" || rawEvent[0] === "win_viewport") &&
      rawEvent.slice(1).some((parameters) => Array.isArray(parameters) && parameters[0] === grid),
  );
}

function hasNativeGridDelta(events: readonly unknown[], grid: number): boolean {
  return events.some(
    (rawEvent) =>
      Array.isArray(rawEvent) &&
      ((rawEvent[0] === "grid_scroll" &&
        rawEvent.slice(1).some(
          (parameters) => Array.isArray(parameters) && parameters[0] === grid && parameters[5] !== 0,
        )) ||
        (rawEvent[0] === "win_viewport" &&
          rawEvent.slice(1).some(
            (parameters) => Array.isArray(parameters) && parameters[0] === grid && parameters[7] !== 0,
          ))),
  );
}

function addWheelDelta(
  events: readonly unknown[],
  grid: number,
  window: unknown,
  delta: number,
): readonly unknown[] {
  if (delta === 0 || hasNativeGridDelta(events, grid)) {
    return events;
  }
  const enriched = [...events];
  const flush = enriched.findIndex((event) => Array.isArray(event) && event[0] === "flush");
  enriched.splice(flush < 0 ? enriched.length : flush, 0, [
    "win_viewport",
    [grid, window, 0, 0, 0, 0, 0, delta],
  ]);
  return enriched;
}

function parseApiMetadata(value: unknown): ApiMetadata {
  if (!Array.isArray(value) || value.length < 2) {
    throw new Error("Neovim returned malformed API metadata");
  }
  const metadata = value[1];
  if (typeof metadata !== "object" || metadata === null) {
    throw new Error("Neovim API metadata is not an object");
  }

  const candidate = metadata as { readonly version?: unknown; readonly ui_options?: unknown };
  const version = candidate.version;
  if (typeof version !== "object" || version === null) {
    throw new Error("Neovim API metadata has no version");
  }
  const fields = version as Record<string, unknown>;
  if (
    typeof fields.major !== "number" ||
    typeof fields.minor !== "number" ||
    typeof fields.patch !== "number"
  ) {
    throw new Error("Neovim API version is malformed");
  }
  if (!Array.isArray(candidate.ui_options) || !candidate.ui_options.every((option) => typeof option === "string")) {
    throw new Error("Neovim API metadata has malformed UI options");
  }

  return {
    version: {
      major: fields.major,
      minor: fields.minor,
      patch: fields.patch,
      ...(typeof fields.prerelease === "boolean" ? { prerelease: fields.prerelease } : {}),
    },
    uiOptions: candidate.ui_options,
  };
}

function remainingInputAfterBytes(input: string, consumedBytes: number): string {
  if (!Number.isSafeInteger(consumedBytes) || consumedBytes < 0) {
    throw new Error(`nvim_input returned an invalid byte count: ${String(consumedBytes)}`);
  }
  const totalBytes = Buffer.byteLength(input, "utf8");
  if (consumedBytes > totalBytes) {
    throw new Error(`nvim_input consumed ${consumedBytes} bytes from a ${totalBytes}-byte input`);
  }
  if (consumedBytes === totalBytes) {
    return "";
  }
  if (consumedBytes === 0) {
    throw new Error("nvim_input made no progress");
  }

  let byteOffset = 0;
  let stringOffset = 0;
  for (const character of input) {
    byteOffset += Buffer.byteLength(character, "utf8");
    stringOffset += character.length;
    if (byteOffset === consumedBytes) {
      return input.slice(stringOffset);
    }
    if (byteOffset > consumedBytes) {
      throw new Error("nvim_input stopped in the middle of a UTF-8 character");
    }
  }
  throw new Error("nvim_input returned an inconsistent byte count");
}

async function writeNvimInput(
  input: string,
  request: (remaining: string) => Promise<number>,
  wait: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, INPUT_RETRY_DELAY_MS)),
  maximumStalls = MAX_CONSECUTIVE_INPUT_STALLS,
): Promise<void> {
  let remaining = input;
  let consecutiveStalls = 0;
  while (remaining.length > 0) {
    const consumedBytes = await request(remaining);
    if (consumedBytes === 0) {
      consecutiveStalls += 1;
      if (consecutiveStalls > maximumStalls) {
        throw new Error(`nvim_input made no progress after ${String(maximumStalls)} retries`);
      }
      await wait();
      continue;
    }
    consecutiveStalls = 0;
    remaining = remainingInputAfterBytes(remaining, consumedBytes);
  }
}

export class NvimSession {
  public readonly closed: Promise<RpcCloseInfo>;
  public readonly ready: Promise<void>;

  private socket: WebSocket | null = null;
  private readonly process: ChildProcessWithoutNullStreams;
  private readonly rpc: NvimRpcClient;
  private readonly metadata: Promise<ApiMetadata>;
  private readonly closeGracePeriodMs: number;
  private readonly terminateGracePeriodMs: number;
  private readonly persistent: boolean;
  private readonly sessionId: string;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private operationQueue: Promise<void> = Promise.resolve();
  private redrawSendQueue: Promise<void> = Promise.resolve();
  private readonly gridWindows = new Map<number, unknown>();
  private pendingWheelDelta: PendingWheelDelta | null = null;
  private queuedClientMessages = 0;
  private attached = false;
  private closing = false;
  private readySettled = false;

  public constructor(socket: WebSocket, options: NvimSessionOptions) {
    this.persistent = options.persistent ?? false;
    this.sessionId = options.sessionId ?? "ephemeral";
    const spawnProcess = options.spawnProcess ?? defaultSpawn;
    this.process = spawnProcess(
      options.executable,
      ["--embed", "--cmd", BROWSER_NVIM_PREINIT_COMMAND, ...options.arguments],
      options.cwd,
    );
    this.rpc = new NvimRpcClient(this.process);
    this.closeGracePeriodMs = options.closeGracePeriodMs ?? DEFAULT_CLOSE_GRACE_PERIOD_MS;
    this.terminateGracePeriodMs = options.terminateGracePeriodMs ?? DEFAULT_TERMINATE_GRACE_PERIOD_MS;
    this.closed = this.rpc.closed;
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    void this.ready.catch(() => undefined);

    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      if (text.trim().length > 0) {
        console.error(`[nvim ${String(this.process.pid ?? "unstarted")}] ${text.trimEnd()}`);
      }
    });

    this.rpc.on("notification", (method, parameters) => this.handleNotification(method, parameters));
    this.bindSocket(socket);
    this.metadata = this.initialize();
    void this.metadata.catch((error: unknown) => this.fail(error));
    void this.closed.then((info) => this.handleClosed(info));
  }

  public reconnect(socket: WebSocket): void {
    if (!this.persistent || this.closing || this.rpc.isClosed || this.socket !== null) {
      socket.close(1013, "session is unavailable");
      return;
    }
    this.bindSocket(socket);
  }

  public close(): Promise<RpcCloseInfo> {
    if (!this.closing) {
      this.closing = true;
      this.rejectReadyOnce(new Error("Neovim session closed before UI attachment"));
      void this.rpc.close();

      const terminate = setTimeout(() => this.signalProcess("SIGTERM"), this.closeGracePeriodMs);
      const kill = setTimeout(
        () => this.signalProcess("SIGKILL"),
        this.closeGracePeriodMs + this.terminateGracePeriodMs,
      );
      void this.closed.finally(() => {
        clearTimeout(terminate);
        clearTimeout(kill);
      });
    }
    return this.closed;
  }

  public async diagnostics(): Promise<SessionDiagnostics> {
    if (!this.attached || this.rpc.isClosed) {
      return {
        pid: this.process.pid ?? null,
        attached: this.attached,
        uis: [],
        bufferLines: [],
        mode: null,
        closed: this.rpc.isClosed,
      };
    }

    const [uis, bufferLines, mode] = await Promise.all([
      this.rpc.request<unknown[]>("nvim_list_uis"),
      this.rpc.request<string[]>("nvim_buf_get_lines", [0, 0, -1, true]),
      this.rpc.request<unknown>("nvim_get_mode"),
    ]);
    return {
      pid: this.process.pid ?? null,
      attached: true,
      uis,
      bufferLines,
      mode,
      closed: false,
    };
  }

  private async initialize(): Promise<ApiMetadata> {
    const metadata = parseApiMetadata(await this.rpc.request("nvim_get_api_info"));
    await this.rpc.request("nvim_set_client_info", [
      "browser.nvim",
      { major: 0, minor: 1, patch: 0 },
      "ui",
      {},
      {
        license: "MIT",
        website: "https://github.com/hermetic-foundation/browser-nvim",
      },
    ]);
    await this.rpc.request("nvim_exec_lua", [`
      vim.api.nvim_create_user_command('BrowserNvimNewLink', function()
        local cli = vim.env.BROWSER_NVIM_CLI or 'browser-nvim'
        vim.system({cli, 'new', '--cwd', vim.fn.getcwd(), '--copy-url'}, {text=true}, function(result)
          vim.schedule(function()
            if result.code == 0 then
              vim.notify('New browser-nvim session link copied (expires in five minutes)')
            else
              vim.notify(result.stderr or 'Unable to copy session link', vim.log.levels.ERROR)
            end
          end)
        end)
      end, {desc='Copy a link for a new browser-nvim session in the current directory'})
    `, []]);
    return metadata;
  }

  private enqueueMessage(data: RawData, isBinary: boolean): void {
    if (this.closing) {
      return;
    }
    if (this.queuedClientMessages >= MAX_QUEUED_CLIENT_MESSAGES) {
      this.send({ type: "error", message: "Too many queued client messages", fatal: true });
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.socket.close(1008, "client message queue exceeded");
      }
      void this.close();
      return;
    }
    this.queuedClientMessages += 1;
    this.operationQueue = this.operationQueue
      .then(async () => {
        if (isBinary) {
          throw new InvalidClientMessageError("binary WebSocket messages are not supported");
        }
        const message = parseClientMessage(data);
        try {
          await this.handleMessage(message);
        } catch (error: unknown) {
          if (message.type === "attach") {
            this.fail(error);
          } else {
            this.send({ type: "error", message: errorMessage(error), fatal: false });
          }
        }
      })
      .catch((error: unknown) => {
        if (!this.closing) {
          this.send({ type: "error", message: errorMessage(error), fatal: false });
        }
      })
      .finally(() => {
        this.queuedClientMessages -= 1;
      });
  }

  private async handleMessage(message: ClientMessage): Promise<void> {
    if (message.type === "attach") {
      await this.attach(message.columns, message.rows);
      return;
    }
    if (!this.attached) {
      throw new Error("attach must be the first UI message");
    }

    switch (message.type) {
      case "input":
        await this.input(message.keys);
        return;
      case "paste":
        await this.rpc.request("nvim_paste", [message.text, false, -1]);
        return;
      case "resize":
        await this.rpc.request("nvim_ui_try_resize", [message.columns, message.rows]);
        return;
      case "mouse":
        if (message.button === "wheel" && (message.action === "up" || message.action === "down")) {
          await this.wheel(message);
        } else {
          await this.sendMouse(message);
        }
        return;
      case "focus":
        await this.rpc.request("nvim_ui_set_focus", [message.focused]);
        return;
    }
  }

  private async attach(columns: number, rows: number): Promise<void> {
    const metadata = await this.metadata;
    if (!metadata.uiOptions.includes("ext_linegrid")) {
      throw new Error("This Neovim version does not support ext_linegrid");
    }
    if (!metadata.uiOptions.includes("ext_multigrid")) {
      throw new Error("This Neovim version does not support ext_multigrid");
    }

    if (this.attached) {
      await this.rpc.request("nvim_ui_detach");
      this.attached = false;
      this.gridWindows.clear();
      this.pendingWheelDelta = null;
    }
    await this.rpc.request("nvim_ui_attach", [
      columns,
      rows,
      { rgb: true, ext_linegrid: true, ext_multigrid: true },
    ]);
    this.attached = true;
    this.resolveReadyOnce();
    this.send({
      type: "ready",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      version: metadata.version,
      uiOptions: metadata.uiOptions,
    });
  }

  private async input(keys: string): Promise<void> {
    await writeNvimInput(keys, (remaining) => this.rpc.request<number>("nvim_input", [remaining]));
  }

  private sendMouse(message: Extract<ClientMessage, { readonly type: "mouse" }>): Promise<unknown> {
    return this.rpc.request("nvim_input_mouse", [
      message.button,
      message.action,
      message.modifiers,
      message.grid,
      message.row,
      message.column,
    ]);
  }

  private async wheel(message: Extract<ClientMessage, { readonly type: "mouse" }>): Promise<void> {
    const window = this.gridWindows.get(message.grid);
    if (window === undefined) {
      await this.sendMouse(message);
      return;
    }
    const before = await this.windowTopline(window).catch(() => null);
    let resolveDelta!: (delta: number | null) => void;
    const pending: PendingWheelDelta = {
      grid: message.grid,
      result: new Promise((resolve) => {
        resolveDelta = resolve;
      }),
      window,
      used: false,
    };
    this.pendingWheelDelta = pending;
    try {
      await this.sendMouse(message);
      let after = before;
      for (let attempt = 0; attempt < 20 && after === before; attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, INPUT_RETRY_DELAY_MS));
        after = await this.windowTopline(window).catch(() => null);
      }
      resolveDelta(before === null || after === null ? null : after - before);
    } catch (error: unknown) {
      resolveDelta(null);
      throw error;
    }
  }

  private async windowTopline(window: unknown): Promise<number | null> {
    const value = await this.rpc.request<unknown>("nvim_exec_lua", [WINDOW_TOPLINE_LUA, [window]]);
    return Number.isSafeInteger(value) ? (value as number) : null;
  }

  private handleNotification(method: string, parameters: readonly unknown[]): void {
    if (method === "redraw") {
      updateGridWindows(parameters, this.gridWindows);
      const pending = this.pendingWheelDelta;
      this.redrawSendQueue = this.redrawSendQueue.then(async () => {
        let events = parameters;
        if (pending !== null && !pending.used && hasGridRedraw(events, pending.grid)) {
          const delta = await pending.result;
          pending.used = true;
          if (delta !== null) {
            events = addWheelDelta(events, pending.grid, pending.window, delta);
          }
          if (this.pendingWheelDelta === pending) {
            this.pendingWheelDelta = null;
          }
        }
        this.send({ type: "redraw", events });
      });
      return;
    }
    if (method === "nvim_error_event") {
      const message = parameters.length > 1 ? String(parameters[1]) : "Neovim reported an error";
      this.send({ type: "error", message, fatal: false });
    }
  }

  private handleClosed(info: RpcCloseInfo): void {
    this.rejectReadyOnce(info.error ?? new Error("Neovim exited before UI attachment"));
    this.send({
      type: "exit",
      code: info.code,
      signal: info.signal,
    });
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.close(info.requested ? 1000 : 1011, info.requested ? "session closed" : "Neovim exited");
    }
  }

  private fail(error: unknown): void {
    if (this.closing) {
      return;
    }
    const failure = error instanceof Error ? error : new Error(String(error));
    this.send({ type: "error", message: failure.message, fatal: true });
    this.rejectReadyOnce(failure);
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.close(1011, "Neovim session failed");
    }
    void this.close();
  }

  private send(message: ServerMessage): void {
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount > MAX_WEBSOCKET_BUFFERED_BYTES) {
        socket.close(1013, "browser is not consuming UI updates");
        void this.close();
        return;
      }
      socket.send(JSON.stringify(message));
    }
  }

  private bindSocket(socket: WebSocket): void {
    this.socket = socket;
    socket.on("message", (data, isBinary) => {
      if (this.socket === socket) {
        this.enqueueMessage(data, isBinary);
      }
    });
    socket.once("close", (code) => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = null;
      if (!this.persistent || code !== 1012) {
        void this.close();
      }
    });
    socket.once("error", () => {
      // The close event determines whether a restart-safe session is retained.
    });
    this.send({ type: "starting", protocolVersion: PROTOCOL_VERSION });
  }

  private signalProcess(signal: NodeJS.Signals): void {
    if (this.rpc.isClosed) {
      return;
    }
    try {
      this.process.kill(signal);
    } catch {
      // Process exit and escalation timers can race. The next close event or
      // escalation step remains responsible for settling the session.
    }
  }

  private resolveReadyOnce(): void {
    if (!this.readySettled) {
      this.readySettled = true;
      this.resolveReady();
    }
  }

  private rejectReadyOnce(error: Error): void {
    if (!this.readySettled) {
      this.readySettled = true;
      this.rejectReady(error);
    }
  }
}

export function createNvimSession(socket: WebSocket, options: NvimSessionOptions): NvimSession {
  return new NvimSession(socket, options);
}

export const sessionInternals = {
  addWheelDelta,
  hasGridRedraw,
  hasNativeGridDelta,
  parseApiMetadata,
  remainingInputAfterBytes,
  updateGridWindows,
  writeNvimInput,
};
