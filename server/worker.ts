import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { WebSocketServer } from "ws";

import { MAX_TEXT_BYTES } from "../shared/protocol";
import { createNvimSession, type NvimSession } from "./session";
import { publishWorkerState, removeWorkerState } from "./worker-registry";

const directory = requiredEnvironment("BROWSER_NVIM_WORKER_DIRECTORY");
const sessionId = requiredEnvironment("BROWSER_NVIM_SESSION_ID");
const token = requiredEnvironment("BROWSER_NVIM_WORKER_TOKEN");
const executable = requiredEnvironment("BROWSER_NVIM_NVIM");
const cwd = requiredEnvironment("BROWSER_NVIM_CWD");
const arguments_ = parseArguments(requiredEnvironment("BROWSER_NVIM_ARGS_JSON"));
const RECONNECT_GRACE_MS = 120_000;

let session: NvimSession | undefined;
let activeSocket = false;
let reconnectTimer: NodeJS.Timeout | undefined;
let stopping = false;

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required for a browser-nvim session worker`);
  }
  return value;
}

function parseArguments(raw: string): readonly string[] {
  const value = JSON.parse(raw) as unknown;
  if (!Array.isArray(value) || !value.every((argument) => typeof argument === "string")) {
    throw new Error("BROWSER_NVIM_ARGS_JSON must be an array of strings");
  }
  return value;
}

function secretsMatch(candidate: string | undefined, expected: string): boolean {
  const candidateBytes = Buffer.from(candidate ?? "", "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return candidateBytes.length === expectedBytes.length && timingSafeEqual(candidateBytes, expectedBytes);
}

function authorized(request: IncomingMessage): boolean {
  const authorization = request.headers.authorization;
  const bearer = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
  const protocols = request.headers["sec-websocket-protocol"];
  const workerToken = typeof protocols === "string"
    ? protocols
        .split(",")
        .map((protocol) => protocol.trim())
        .find((protocol) => protocol.startsWith("browser-nvim.worker."))
        ?.slice("browser-nvim.worker.".length)
    : undefined;
  return secretsMatch(bearer ?? workerToken, token);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

const server = createServer((request, response) => {
  if (request.url !== "/diagnostics" || request.method !== "GET") {
    sendJson(response, 404, { error: "not found" });
    return;
  }
  if (!authorized(request)) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }
  if (session === undefined) {
    sendJson(response, 503, { error: "session unavailable" });
    return;
  }
  void session
    .diagnostics()
    .then((diagnostics) => sendJson(response, 200, diagnostics))
    .catch(() => sendJson(response, 503, { error: "session unavailable" }));
});

const webSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_TEXT_BYTES + 4_096 });

server.on("upgrade", (request, socket, head) => {
  if (stopping || request.url !== "/session" || !authorized(request)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (activeSocket) {
    socket.write("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  webSockets.handleUpgrade(request, socket, head, (webSocket) => {
    webSockets.emit("connection", webSocket, request);
  });
});

webSockets.on("connection", (socket) => {
  activeSocket = true;
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  if (session === undefined) {
    session = createNvimSession(socket, {
      arguments: arguments_,
      cwd,
      executable,
      persistent: true,
      sessionId,
    });
    void session.closed.finally(shutdown);
  } else {
    session.reconnect(socket);
  }
  socket.once("close", (code) => {
    activeSocket = false;
    if (code === 1012 && !stopping) {
      reconnectTimer = setTimeout(shutdown, RECONNECT_GRACE_MS);
      reconnectTimer.unref();
    }
  });
});

async function start(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  await publishWorkerState(directory, {
    version: 1,
    sessionId,
    host: "127.0.0.1",
    port: address.port,
    pid: process.pid,
    token,
  });
  reconnectTimer = setTimeout(shutdown, RECONNECT_GRACE_MS);
  reconnectTimer.unref();
}

function shutdown(): void {
  if (stopping) {
    return;
  }
  stopping = true;
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
  }
  for (const socket of webSockets.clients) {
    socket.close(1001, "session worker shutting down");
  }
  server.close();
  void session?.close();
  void removeWorkerState(directory).finally(() => {
    server.closeAllConnections();
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

void start().catch((error: unknown) => {
  console.error("Failed to start browser-nvim session worker", error);
  void removeWorkerState(directory).finally(() => {
    process.exitCode = 1;
  });
});
