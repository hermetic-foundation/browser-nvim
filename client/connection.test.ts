import { describe, expect, it, vi } from "vitest";

import { PROTOCOL_VERSION, type ServerMessage } from "../shared/protocol";
import {
  NvimConnection,
  type NvimConnectionOptions,
  type NvimConnectionState,
  type WebSocketFactory,
  type WebSocketLike,
} from "./connection";

class FakeWebSocket extends EventTarget implements WebSocketLike {
  public readonly closeCalls: { code?: number; reason?: string }[] = [];
  public readonly sent: string[] = [];
  public readyState = 0;

  public send(data: string): void {
    if (this.readyState !== 1) {
      throw new Error("fake socket is not open");
    }
    this.sent.push(data);
  }

  public close(code?: number, reason?: string): void {
    this.closeCalls.push({
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    });
    this.readyState = 2;
  }

  public open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  public receive(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  public fail(): void {
    this.dispatchEvent(new Event("error"));
  }

  public finish(code = 1000, reason = "", wasClean = true): void {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean }));
  }
}

interface Harness {
  readonly connection: NvimConnection;
  readonly protocols: readonly string[] | undefined;
  readonly socket: FakeWebSocket;
  readonly url: string;
}

function harness(
  handlers: Omit<NvimConnectionOptions, "baseUrl" | "webSocketFactory"> = {
    columns: 80,
    rows: 24,
  },
): Harness {
  const socket = new FakeWebSocket();
  let url = "";
  let protocols: readonly string[] | undefined;
  const factory: WebSocketFactory = (nextUrl, nextProtocols) => {
    url = nextUrl;
    protocols = nextProtocols;
    return socket;
  };
  const connection = new NvimConnection({
    baseUrl: "https://editor.example.test/workspace?tab=1",
    ...handlers,
    webSocketFactory: factory,
  });
  return {
    connection,
    get protocols() {
      return protocols;
    },
    socket,
    get url() {
      return url;
    },
  };
}

function sendStarting(socket: FakeWebSocket): void {
  socket.receive(JSON.stringify({ type: "starting", protocolVersion: PROTOCOL_VERSION }));
}

function sendReady(socket: FakeWebSocket): void {
  socket.receive(
    JSON.stringify({
      type: "ready",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "0123456789abcdef0123456789abcdef",
      version: { major: 0, minor: 12, patch: 4, prerelease: false },
      uiOptions: ["rgb", "ext_linegrid"],
    }),
  );
}

describe("NvimConnection", () => {
  it("connects to the secure same-origin endpoint and sends attach exactly once", () => {
    const { connection, socket, url } = harness();

    expect(url).toBe("wss://editor.example.test/api/nvim");
    expect(connection.state).toBe<NvimConnectionState>("connecting");
    expect(socket.sent).toEqual([]);

    socket.open();
    socket.open();

    expect(connection.state).toBe("attaching");
    expect(socket.sent.map((item) => JSON.parse(item))).toEqual([
      { type: "attach", columns: 80, rows: 24 },
    ]);
  });

  it("authenticates a desktop connection through WebSocket subprotocols", () => {
    const token = "abcdefghijklmnopqrstuvwxyzABCDEFGH012345678";
    const { protocols } = harness({ columns: 80, rows: 24, token });
    expect(protocols).toEqual(["browser-nvim", `browser-nvim.auth.${token}`]);
  });

  it("targets an existing session during daemon reconnection", () => {
    const sessionId = "0123456789abcdef0123456789abcdef";
    const { url } = harness({ columns: 80, rows: 24, sessionId });
    expect(url).toBe(`wss://editor.example.test/api/nvim?session=${sessionId}`);
  });

  it("dispatches valid server messages synchronously in wire order", () => {
    const order: string[] = [];
    const onMessage = vi.fn((message: ServerMessage) => order.push(`message:${message.type}`));
    const { connection, socket } = harness({
      columns: 80,
      rows: 24,
      onMessage,
      onStarting: () => order.push("starting"),
      onRedraw: (message) => order.push(`redraw:${String((message.events[0] as unknown[])[0])}`),
      onReady: () => order.push("ready"),
      onError: () => order.push("error"),
      onExit: () => order.push("exit"),
    });
    socket.open();

    sendStarting(socket);
    socket.receive(JSON.stringify({ type: "redraw", events: [["grid_resize", [1, 80, 24]]] }));
    sendReady(socket);
    socket.receive(JSON.stringify({ type: "redraw", events: [["flush", []]] }));
    socket.receive(JSON.stringify({ type: "error", message: "mapping failed", fatal: false }));
    socket.receive(JSON.stringify({ type: "exit", code: 0, signal: null }));

    expect(order).toEqual([
      "message:starting",
      "starting",
      "message:redraw",
      "redraw:grid_resize",
      "message:ready",
      "ready",
      "message:redraw",
      "redraw:flush",
      "message:error",
      "error",
      "message:exit",
      "exit",
    ]);
    expect(onMessage).toHaveBeenCalledTimes(6);
    expect(connection.state).toBe("closing");
  });

  it("exposes typed UI operations after ready", () => {
    const { connection, socket } = harness();
    socket.open();
    sendStarting(socket);

    expect(() => connection.input("i")).toThrow(/connection is attaching/);
    sendReady(socket);

    connection.input("ihello<Esc>");
    connection.paste("λ界");
    connection.resize(93, 31);
    connection.mouse({
      button: "left",
      action: "press",
      modifiers: "C-",
      grid: 1,
      row: 4,
      column: 7,
    });
    connection.focus(true);

    expect(socket.sent.slice(1).map((item) => JSON.parse(item))).toEqual([
      { type: "input", keys: "ihello<Esc>" },
      { type: "paste", text: "λ界" },
      { type: "resize", columns: 93, rows: 31 },
      {
        type: "mouse",
        button: "left",
        action: "press",
        modifiers: "C-",
        grid: 1,
        row: 4,
        column: 7,
      },
      { type: "focus", focused: true },
    ]);
  });

  it.each([
    ["not JSON", /valid JSON/],
    [JSON.stringify({ type: "redraw", events: "not an array" }), /redraw\.events/],
    [JSON.stringify({ type: "unknown" }), /unsupported server message type/],
  ])("reports malformed server data and closes with a protocol error", (data, expected) => {
    const messages: ServerMessage[] = [];
    const onError = vi.fn();
    const { connection, socket } = harness({
      columns: 80,
      rows: 24,
      onMessage: (message) => messages.push(message),
      onError,
    });
    socket.open();
    sendStarting(socket);

    socket.receive(data);
    socket.receive(data);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ type: "error", fatal: true });
    expect(onError.mock.calls[0]?.[0].message).toMatch(expected);
    expect(messages.at(-1)).toEqual(onError.mock.calls[0]?.[0]);
    expect(socket.closeCalls).toEqual([{ code: 1002, reason: "invalid server message" }]);
    expect(connection.state).toBe("closing");
  });

  it("rejects out-of-order and incompatible protocol messages", () => {
    const errors: string[] = [];
    const first = harness({
      columns: 80,
      rows: 24,
      onError: (message) => errors.push(message.message),
    });
    first.socket.open();
    sendReady(first.socket);

    const second = harness({
      columns: 80,
      rows: 24,
      onError: (message) => errors.push(message.message),
    });
    second.socket.open();
    second.socket.receive(JSON.stringify({ type: "starting", protocolVersion: PROTOCOL_VERSION + 1 }));

    expect(errors).toEqual([
      "Invalid server message: received ready before starting",
      `Invalid server message: server protocol version ${PROTOCOL_VERSION + 1} does not match client version ${PROTOCOL_VERSION}`,
    ]);
    expect(first.socket.closeCalls[0]?.code).toBe(1002);
    expect(second.socket.closeCalls[0]?.code).toBe(1002);
  });

  it("dispatches a fatal server error before closing the transport", () => {
    const order: string[] = [];
    const { connection, socket } = harness({
      columns: 80,
      rows: 24,
      onError: (message) => order.push(`error:${message.message}`),
      onExit: () => order.push("exit"),
    });
    socket.open();
    sendStarting(socket);
    sendReady(socket);

    socket.receive(JSON.stringify({ type: "error", message: "Neovim failed", fatal: true }));
    socket.receive(JSON.stringify({ type: "exit", code: 1, signal: null }));

    expect(order).toEqual(["error:Neovim failed", "exit"]);
    expect(socket.closeCalls).toEqual([{ code: 1011, reason: "server reported a fatal error" }]);
    expect(connection.state).toBe("closing");
  });

  it("reports transport errors and unexpected closes once", () => {
    const transportErrors: string[] = [];
    const failed = harness({
      columns: 80,
      rows: 24,
      onError: (message) => transportErrors.push(message.message),
    });
    failed.socket.fail();
    failed.socket.fail();
    failed.socket.finish(1006, "network lost", false);

    const closeErrors: string[] = [];
    const closed = harness({
      columns: 80,
      rows: 24,
      onError: (message) => closeErrors.push(message.message),
    });
    closed.socket.finish(1006, "network lost", false);

    expect(transportErrors).toEqual(["Neovim WebSocket failed"]);
    expect(closeErrors).toEqual(["Neovim WebSocket closed unexpectedly (1006): network lost"]);
  });

  it("closes idempotently and removes socket listeners", () => {
    const received: ServerMessage[] = [];
    const onClose = vi.fn();
    const { connection, socket } = harness({
      columns: 80,
      rows: 24,
      onMessage: (message) => received.push(message),
      onClose,
    });
    socket.open();
    sendStarting(socket);
    sendReady(socket);

    connection.close();
    connection.close();
    expect(socket.closeCalls).toEqual([{ code: 1000, reason: "client closed" }]);
    expect(connection.state).toBe("closing");

    socket.finish();
    socket.receive(JSON.stringify({ type: "redraw", events: [["flush", []]] }));

    expect(connection.state).toBe("closed");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(received.map((message) => message.type)).toEqual(["starting", "ready"]);
    expect(() => connection.focus(false)).toThrow(/connection is closed/);
  });

  it("rejects invalid initial and resize dimensions before sending", () => {
    expect(() => harness({ columns: 1, rows: 24 })).toThrow(/columns/);

    const { connection, socket } = harness();
    socket.open();
    sendStarting(socket);
    sendReady(socket);
    expect(() => connection.resize(80, 0)).toThrow(/rows/);
    expect(socket.sent).toHaveLength(1);
  });
});
