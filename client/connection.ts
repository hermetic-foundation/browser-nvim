import {
  MAX_GRID_COLUMNS,
  MAX_GRID_ROWS,
  MIN_GRID_COLUMNS,
  MIN_GRID_ROWS,
  PROTOCOL_VERSION,
  type ApiVersion,
  type ClientMessage,
  type ErrorMessage,
  type ExitMessage,
  type FocusMessage,
  type InputMessage,
  type MouseMessage,
  type PasteMessage,
  type ReadyMessage,
  type RedrawMessage,
  type ResizeMessage,
  type ServerMessage,
  type StartingMessage,
} from "../shared/protocol";
import { nvimWebSocketProtocols } from "./auth";

const SOCKET_OPEN = 1;
const SOCKET_CLOSED = 3;

type SocketEventType = "close" | "error" | "message" | "open";

export interface WebSocketLike {
  readonly readyState: number;
  addEventListener(type: SocketEventType, listener: EventListener): void;
  close(code?: number, reason?: string): void;
  removeEventListener(type: SocketEventType, listener: EventListener): void;
  send(data: string): void;
}

export type WebSocketFactory = (url: string, protocols?: readonly string[]) => WebSocketLike;

export type NvimConnectionState = "connecting" | "attaching" | "ready" | "closing" | "closed";

export interface NvimConnectionHandlers {
  readonly onClose?: (event: CloseEvent) => void;
  readonly onError?: (message: ErrorMessage) => void;
  readonly onExit?: (message: ExitMessage) => void;
  readonly onMessage?: (message: ServerMessage) => void;
  readonly onReady?: (message: ReadyMessage) => void;
  readonly onRedraw?: (message: RedrawMessage) => void;
  readonly onStarting?: (message: StartingMessage) => void;
}

export interface NvimConnectionOptions extends NvimConnectionHandlers {
  /** Page URL used to derive the same-origin endpoint. Defaults to window.location.href. */
  readonly baseUrl?: string | URL;
  readonly columns: number;
  readonly rows: number;
  readonly sessionId?: string;
  readonly token?: string;
  readonly webSocketFactory?: WebSocketFactory;
}

export type NvimMouseInput = Omit<MouseMessage, "type">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function parseApiVersion(value: unknown): ApiVersion {
  if (
    !isRecord(value) ||
    !isInteger(value.major) ||
    !isInteger(value.minor) ||
    !isInteger(value.patch) ||
    (value.prerelease !== undefined && typeof value.prerelease !== "boolean")
  ) {
    throw new Error("ready.version must be a Neovim API version");
  }

  return value.prerelease === undefined
    ? { major: value.major, minor: value.minor, patch: value.patch }
    : {
        major: value.major,
        minor: value.minor,
        patch: value.patch,
        prerelease: value.prerelease,
      };
}

function parseServerMessage(data: unknown): ServerMessage {
  if (typeof data !== "string") {
    throw new Error("server message must be JSON text");
  }

  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new Error("server message must be valid JSON");
  }

  if (!isRecord(value) || typeof value.type !== "string") {
    throw new Error("server message must be an object with a type");
  }

  switch (value.type) {
    case "starting":
      if (!isInteger(value.protocolVersion)) {
        throw new Error("starting.protocolVersion must be an integer");
      }
      return { type: "starting", protocolVersion: value.protocolVersion };
    case "ready": {
      if (!isInteger(value.protocolVersion)) {
        throw new Error("ready.protocolVersion must be an integer");
      }
      if (!Array.isArray(value.uiOptions) || !value.uiOptions.every((item) => typeof item === "string")) {
        throw new Error("ready.uiOptions must be an array of strings");
      }
      if (typeof value.sessionId !== "string" || !/^[a-f0-9]{32}$/.test(value.sessionId)) {
        throw new Error("ready.sessionId must be a session identifier");
      }
      return {
        type: "ready",
        protocolVersion: value.protocolVersion,
        sessionId: value.sessionId,
        version: parseApiVersion(value.version),
        uiOptions: value.uiOptions,
      };
    }
    case "redraw":
      if (!Array.isArray(value.events)) {
        throw new Error("redraw.events must be an array");
      }
      return { type: "redraw", events: value.events };
    case "error":
      if (typeof value.message !== "string" || typeof value.fatal !== "boolean") {
        throw new Error("error message must contain a string message and boolean fatal flag");
      }
      return { type: "error", message: value.message, fatal: value.fatal };
    case "exit":
      if ((value.code !== null && !isInteger(value.code)) || (value.signal !== null && typeof value.signal !== "string")) {
        throw new Error("exit message must contain a nullable integer code and nullable signal");
      }
      return { type: "exit", code: value.code, signal: value.signal };
    default:
      throw new Error(`unsupported server message type: ${value.type}`);
  }
}

function assertGridSize(columns: number, rows: number): void {
  if (!Number.isInteger(columns) || columns < MIN_GRID_COLUMNS || columns > MAX_GRID_COLUMNS) {
    throw new RangeError(`columns must be an integer between ${MIN_GRID_COLUMNS} and ${MAX_GRID_COLUMNS}`);
  }
  if (!Number.isInteger(rows) || rows < MIN_GRID_ROWS || rows > MAX_GRID_ROWS) {
    throw new RangeError(`rows must be an integer between ${MIN_GRID_ROWS} and ${MAX_GRID_ROWS}`);
  }
}

function browserPageUrl(): string {
  if (typeof globalThis.location === "undefined") {
    throw new Error("baseUrl is required outside a browser");
  }
  return globalThis.location.href;
}

export function nvimWebSocketUrl(
  baseUrl: string | URL = browserPageUrl(),
  sessionId?: string,
): string {
  const url = new URL("/api/nvim", baseUrl);
  if (sessionId !== undefined) {
    if (!/^[a-f0-9]{32}$/.test(sessionId)) {
      throw new Error("sessionId must be a browser-nvim session identifier");
    }
    url.searchParams.set("session", sessionId);
  }
  if (url.protocol === "http:") {
    url.protocol = "ws:";
  } else if (url.protocol === "https:") {
    url.protocol = "wss:";
  } else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`cannot derive a WebSocket endpoint from ${url.protocol}`);
  }
  return url.href;
}

function defaultWebSocketFactory(url: string, protocols?: readonly string[]): WebSocketLike {
  return protocols === undefined ? new WebSocket(url) : new WebSocket(url, [...protocols]);
}

export class NvimConnection {
  private readonly handlers: NvimConnectionHandlers;
  private readonly socket: WebSocketLike;
  private attachSent = false;
  private closeRequested = false;
  private errorReported = false;
  private exitReceived = false;
  private protocolFailed = false;
  private readyReceived = false;
  private startingReceived = false;
  private currentState: NvimConnectionState = "connecting";

  public constructor(options: NvimConnectionOptions) {
    assertGridSize(options.columns, options.rows);
    this.handlers = options;
    this.initialColumns = options.columns;
    this.initialRows = options.rows;
    const factory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.socket = factory(
      nvimWebSocketUrl(options.baseUrl, options.sessionId),
      nvimWebSocketProtocols(options.token),
    );

    this.socket.addEventListener("open", this.handleOpen);
    this.socket.addEventListener("message", this.handleMessage);
    this.socket.addEventListener("error", this.handleSocketError);
    this.socket.addEventListener("close", this.handleClose);
  }

  private readonly initialColumns: number;
  private readonly initialRows: number;

  public get state(): NvimConnectionState {
    return this.currentState;
  }

  public input(keys: string): void {
    this.sendAfterReady({ type: "input", keys } satisfies InputMessage);
  }

  public paste(text: string): void {
    this.sendAfterReady({ type: "paste", text } satisfies PasteMessage);
  }

  public resize(columns: number, rows: number): void {
    assertGridSize(columns, rows);
    this.sendAfterReady({ type: "resize", columns, rows } satisfies ResizeMessage);
  }

  public mouse(input: NvimMouseInput): void {
    this.sendAfterReady({ type: "mouse", ...input } satisfies MouseMessage);
  }

  public focus(focused: boolean): void {
    this.sendAfterReady({ type: "focus", focused } satisfies FocusMessage);
  }

  public close(code = 1000, reason = "client closed"): void {
    if (this.currentState === "closing" || this.currentState === "closed") {
      return;
    }
    this.closeRequested = true;
    this.currentState = "closing";
    this.socket.close(code, reason);
    if (this.socket.readyState === SOCKET_CLOSED) {
      this.removeSocketListeners();
      this.currentState = "closed";
    }
  }

  private readonly handleOpen = (): void => {
    if (this.attachSent || this.closeRequested) {
      return;
    }
    this.attachSent = true;
    this.currentState = "attaching";
    this.send({ type: "attach", columns: this.initialColumns, rows: this.initialRows });
  };

  private readonly handleMessage = (event: Event): void => {
    if (this.currentState === "closed" || this.protocolFailed) {
      return;
    }

    let message: ServerMessage;
    try {
      message = parseServerMessage((event as MessageEvent<unknown>).data);
      this.assertLifecycle(message);
    } catch (error: unknown) {
      this.failProtocol(error);
      return;
    }

    if (message.type === "ready") {
      this.readyReceived = true;
      this.currentState = "ready";
    } else if (message.type === "exit") {
      this.exitReceived = true;
      this.currentState = "closing";
    }
    this.dispatch(message);
    if (message.type === "error" && message.fatal) {
      this.currentState = "closing";
      if (!this.closeRequested && this.socket.readyState !== SOCKET_CLOSED) {
        this.socket.close(1011, "server reported a fatal error");
      }
    }
  };

  private readonly handleSocketError = (): void => {
    if (this.closeRequested || this.currentState === "closed" || this.errorReported) {
      return;
    }
    this.reportError({ type: "error", message: "Neovim WebSocket failed", fatal: true });
  };

  private readonly handleClose = (event: Event): void => {
    const closeEvent = event as CloseEvent;
    this.removeSocketListeners();
    this.currentState = "closed";
    if (!this.closeRequested && !this.exitReceived && !this.errorReported) {
      const suffix = closeEvent.reason.length > 0 ? `: ${closeEvent.reason}` : "";
      this.reportError({
        type: "error",
        message: `Neovim WebSocket closed unexpectedly (${closeEvent.code})${suffix}`,
        fatal: true,
      });
    }
    this.handlers.onClose?.(closeEvent);
  };

  private assertLifecycle(message: ServerMessage): void {
    if (this.exitReceived) {
      throw new Error("received a server message after exit");
    }

    if (message.type === "starting") {
      if (this.startingReceived) {
        throw new Error("received starting more than once");
      }
      if (message.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(
          `server protocol version ${message.protocolVersion} does not match client version ${PROTOCOL_VERSION}`,
        );
      }
      this.startingReceived = true;
      return;
    }

    if (!this.startingReceived) {
      throw new Error(`received ${message.type} before starting`);
    }

    if (message.type === "ready") {
      if (this.readyReceived) {
        throw new Error("received ready more than once");
      }
      if (message.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(
          `server protocol version ${message.protocolVersion} does not match client version ${PROTOCOL_VERSION}`,
        );
      }
    }
  }

  private dispatch(message: ServerMessage): void {
    this.handlers.onMessage?.(message);
    switch (message.type) {
      case "starting":
        this.handlers.onStarting?.(message);
        return;
      case "ready":
        this.handlers.onReady?.(message);
        return;
      case "redraw":
        this.handlers.onRedraw?.(message);
        return;
      case "error":
        this.handlers.onError?.(message);
        if (message.fatal) {
          this.errorReported = true;
        }
        return;
      case "exit":
        this.handlers.onExit?.(message);
        return;
    }
  }

  private failProtocol(error: unknown): void {
    this.protocolFailed = true;
    const detail = error instanceof Error ? error.message : String(error);
    this.reportError({ type: "error", message: `Invalid server message: ${detail}`, fatal: true });
    this.currentState = "closing";
    this.socket.close(1002, "invalid server message");
  }

  private reportError(message: ErrorMessage): void {
    this.errorReported ||= message.fatal;
    this.handlers.onMessage?.(message);
    this.handlers.onError?.(message);
  }

  private sendAfterReady(message: Exclude<ClientMessage, { type: "attach" }>): void {
    if (this.currentState !== "ready") {
      throw new Error(`cannot send ${message.type} while connection is ${this.currentState}`);
    }
    this.send(message);
  }

  private send(message: ClientMessage): void {
    if (this.socket.readyState !== SOCKET_OPEN) {
      throw new Error("cannot send while WebSocket is not open");
    }
    this.socket.send(JSON.stringify(message));
  }

  private removeSocketListeners(): void {
    this.socket.removeEventListener("open", this.handleOpen);
    this.socket.removeEventListener("message", this.handleMessage);
    this.socket.removeEventListener("error", this.handleSocketError);
    this.socket.removeEventListener("close", this.handleClose);
  }
}

export function connectNvim(options: NvimConnectionOptions): NvimConnection {
  return new NvimConnection(options);
}
