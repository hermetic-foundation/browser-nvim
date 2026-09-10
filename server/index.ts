import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { stat } from "node:fs/promises";
import { LaunchTickets } from "./launch-tickets";

import WebSocket, { WebSocketServer, type RawData } from "ws";

import { APP_NAME } from "../shared/constants";
import { windowUrl } from "../shared/window-url";
import { readPreferences } from "./preferences";
import { MAX_TEXT_BYTES } from "../shared/protocol";
import { isAllowedWebSocketOrigin, readServerConfig } from "./config";
import { createRuntimeState, type RuntimeState } from "./runtime-state";
import {
  launchWorker,
  listWorkers,
  readWorker,
  type WorkerState,
} from "./worker-registry";

const config = readServerConfig();
const preferences = readPreferences();
const browsers = new Set<WebSocket>();
const launchTickets = new LaunchTickets();
let pendingWorkerLaunches = 0;
const SHUTDOWN_TIMEOUT_MS = 4_000;
let stopping = false;
let runtimeState: RuntimeState | undefined;
const transientWorkerDirectory =
  config.runtimeDirectory === undefined
    ? mkdtempSync(join(tmpdir(), "browser-nvim-sessions-"))
    : undefined;

const contentTypes: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function sendFile(request: IncomingMessage, response: ServerResponse, path: string): void {
  response.writeHead(200, {
    "Cache-Control": path.endsWith("index.html") ? "no-store" : "public, max-age=31536000, immutable",
    "Content-Type": contentTypes[extname(path)] ?? "application/octet-stream",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  if (request.method === "HEAD") {
    response.end();
  } else {
    createReadStream(path).pipe(response);
  }
}

function resolveAsset(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  const candidate = resolve(config.staticDirectory, decoded.replace(/^\/+/, ""));
  const contained = candidate === config.staticDirectory || candidate.startsWith(`${config.staticDirectory}${sep}`);
  if (contained && existsSync(candidate) && statSync(candidate).isFile()) {
    return candidate;
  }
  const fallback = resolve(config.staticDirectory, "index.html");
  return existsSync(fallback) ? fallback : null;
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  if (url.pathname === "/api/launch-links" || url.pathname === "/api/launch-links/redeem") {
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    const issuing = url.pathname === "/api/launch-links";
    if (runtimeState === undefined || stopping || (issuing
      ? !authorizedHealthRequest(request, runtimeState) || !isAllowedWebSocketOrigin(request.headers.host, request.headers.origin)
      : request.headers.origin === undefined || !isAllowedWebSocketOrigin(request.headers.host, request.headers.origin))) {
      sendJson(response, 403, { error: "forbidden" });
      return;
    }
    if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      sendJson(response, 415, { error: "expected application/json" });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = Buffer.from(chunk as Uint8Array);
      bytes += buffer.length;
      if (bytes > 16_384) {
        sendJson(response, 413, { error: "request too large" });
        return;
      }
      chunks.push(buffer);
    }
    let body: { cwd?: unknown; ticket?: unknown };
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (typeof value !== "object" || value === null || Array.isArray(value) ||
        Object.keys(value).length !== 1 || !(issuing ? "cwd" in value : "ticket" in value)) throw new Error();
      body = value;
    } catch {
      sendJson(response, 400, { error: "invalid request" });
      return;
    }
    if (issuing) {
      if (typeof body.cwd !== "string" || !isAbsolute(body.cwd) ||
        !(await stat(body.cwd).catch(() => undefined))?.isDirectory()) {
        sendJson(response, 400, { error: "working directory is unavailable" });
        return;
      }
      try {
        sendJson(response, 201, launchTickets.issue(body.cwd));
      } catch {
        sendJson(response, 429, { error: "too many outstanding launch links" });
      }
      return;
    }
    const cwd = launchTickets.consume(body.ticket);
    if (cwd === undefined) {
      sendJson(response, 410, { error: "launch link has expired or was already used" });
      return;
    }
    const worker = await launchLimitedWorker(cwd);
    if (worker === undefined) {
      sendJson(response, 503, { error: "session limit reached" });
      return;
    }
    sendJson(response, 201, { token: runtimeState.token, sessionId: worker.sessionId });
    return;
  }

  if (url.pathname === "/api/health") {
    if (runtimeState !== undefined && !authorizedHealthRequest(request, runtimeState)) {
      sendJson(response, 403, { error: "forbidden" });
      return;
    }
    const sessions = config.runtimeDirectory === undefined ? browsers.size : (await activeWorkers()).length;
    sendJson(response, 200, { status: "ok", sessions });
    return;
  }

  if (url.pathname === "/api/test/sessions") {
    if (!config.enableTestApi) {
      sendJson(response, 404, { error: "not found" });
      return;
    }
    const diagnostics = await Promise.all((await activeWorkers()).map(workerDiagnostics));
    sendJson(
      response,
      200,
      diagnostics.filter((entry) => entry !== null),
    );
    return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "method not allowed" });
    return;
  }

  if (url.pathname === "/api/config") {
    sendJson(response, 200, preferences);
    return;
  }

  const asset = resolveAsset(url.pathname);
  if (asset === null) {
    response.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Client bundle is unavailable. Run npm run build first.\n");
    return;
  }
  sendFile(request, response, asset);
}

function secretsMatch(candidate: string | undefined, expected: string): boolean {
  const candidateBytes = Buffer.from(candidate ?? "", "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return (
    candidateBytes.length === expectedBytes.length && timingSafeEqual(candidateBytes, expectedBytes)
  );
}

function authorizedHealthRequest(request: IncomingMessage, state: RuntimeState): boolean {
  const authorization = request.headers.authorization;
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
  const nonce = request.headers["x-browser-nvim-nonce"];
  return (
    secretsMatch(token, state.token) &&
    secretsMatch(Array.isArray(nonce) ? nonce[0] : nonce, state.nonce)
  );
}

function webSocketToken(request: IncomingMessage): string | undefined {
  const protocols = request.headers["sec-websocket-protocol"];
  if (typeof protocols !== "string") {
    return undefined;
  }
  const authenticated = protocols
    .split(",")
    .map((protocol) => protocol.trim())
    .find((protocol) => protocol.startsWith("browser-nvim.auth."));
  return authenticated?.slice("browser-nvim.auth.".length);
}

const server = createServer((request, response) => {
  void handleRequest(request, response).catch((error: unknown) => {
    console.error("HTTP request failed", error);
    if (!response.headersSent) {
      sendJson(response, 500, { error: "internal server error" });
    } else {
      response.destroy();
    }
  });
});

const webSockets = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_TEXT_BYTES + 4_096,
});

server.on("upgrade", (request, socket, head) => {
  void handleUpgrade(request, socket, head).catch((error: unknown) => {
    console.error("WebSocket upgrade failed", error);
    socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });
});

async function handleUpgrade(
  request: IncomingMessage,
  socket: import("node:stream").Duplex,
  head: Buffer,
): Promise<void> {
  if (stopping) {
    socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  if (url.pathname !== "/api/nvim") {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (!isAllowedWebSocketOrigin(request.headers.host, request.headers.origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (runtimeState !== undefined && !secretsMatch(webSocketToken(request), runtimeState.token)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const requestedSession = url.searchParams.get("session");
  let worker = requestedSession === null || config.runtimeDirectory === undefined
    ? undefined
    : await readWorker(workerRegistryDirectory(), requestedSession);
  if (requestedSession !== null && worker === undefined) {
    socket.write("HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (worker === undefined) {
    worker = await launchLimitedWorker(config.workingDirectory);
    if (worker === undefined) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
  }
  webSockets.handleUpgrade(request, socket, head, (webSocket) => {
    browsers.add(webSocket);
    webSocket.once("close", () => browsers.delete(webSocket));
    proxySession(webSocket, worker);
  });
}

async function launchLimitedWorker(cwd: string): Promise<WorkerState | undefined> {
  pendingWorkerLaunches++;
  try {
    if ((await activeWorkers()).length + pendingWorkerLaunches > config.maxSessions) return undefined;
    return await launchWorker({
      arguments: config.nvimArguments,
      cwd,
      nvim: config.nvimExecutable,
      registryDirectory: workerRegistryDirectory(),
      workerArguments: config.workerArguments,
      workerExecutable: config.workerExecutable,
    });
  } finally {
    pendingWorkerLaunches--;
  }
}

function workerRegistryDirectory(): string {
  return config.runtimeDirectory === undefined
    ? (transientWorkerDirectory as string)
    : resolve(config.runtimeDirectory, "sessions");
}

async function activeWorkers(): Promise<readonly WorkerState[]> {
  return listWorkers(workerRegistryDirectory());
}

async function workerDiagnostics(worker: WorkerState): Promise<unknown | null> {
  try {
    const response = await fetch(`http://${worker.host}:${String(worker.port)}/diagnostics`, {
      headers: { Authorization: `Bearer ${worker.token}` },
      signal: AbortSignal.timeout(1_000),
    });
    return response.ok ? (await response.json()) : null;
  } catch {
    return null;
  }
}

function proxySession(browser: WebSocket, worker: WorkerState): void {
  const upstream = new WebSocket(
    `ws://${worker.host}:${String(worker.port)}/session`,
    ["browser-nvim", `browser-nvim.worker.${worker.token}`],
  );
  const queued: { readonly data: RawData; readonly binary: boolean }[] = [];
  let upstreamOpen = false;

  browser.on("message", (data, binary) => {
    if (upstreamOpen && upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary });
    } else {
      queued.push({ data, binary });
    }
  });
  upstream.once("open", () => {
    upstreamOpen = true;
    for (const message of queued.splice(0)) {
      upstream.send(message.data, { binary: message.binary });
    }
  });
  upstream.on("message", (data, binary) => {
    if (browser.readyState === WebSocket.OPEN) {
      browser.send(data, { binary });
    }
  });
  browser.once("close", (code, reason) => {
    if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
      closePeer(upstream, code, reason);
    }
  });
  upstream.once("close", (code, reason) => {
    if (browser.readyState === WebSocket.OPEN) {
      closePeer(browser, code, reason);
    }
  });
  upstream.once("error", () => {
    if (browser.readyState === WebSocket.OPEN) {
      browser.close(1013, "session worker unavailable");
    }
  });
}

function closePeer(socket: WebSocket, code: number, reason: Buffer): void {
  const transmissible =
    (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999);
  if (transmissible) {
    socket.close(code, reason.toString());
  } else {
    socket.terminate();
  }
}

async function start(): Promise<void> {
  runtimeState =
    config.runtimeDirectory === undefined
      ? undefined
      : await createRuntimeState(config.runtimeDirectory);
  await new Promise<void>((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(runtimeState?.preferredPort ?? config.port, config.host, () => {
      server.off("error", rejectStart);
      resolveStart();
    });
  });
  const address = server.address() as AddressInfo;
  if (runtimeState !== undefined) {
    await runtimeState.publish(address.port);
  }
  console.log(`${APP_NAME} listening on ${windowUrl(`http://${config.host}:${String(address.port)}/`)}`);
}

function shutdown(): void {
  if (stopping) {
    return;
  }
  stopping = true;

  // Stop accepting HTTP and WebSocket connections before waiting on editor
  // processes. A misbehaving child must not keep the public listener alive.
  server.close();
  for (const socket of webSockets.clients) {
    socket.close(
      config.runtimeDirectory === undefined ? 1001 : 1012,
      config.runtimeDirectory === undefined ? "server shutting down" : "daemon restarting",
    );
  }
  webSockets.close();

  const deadline = setTimeout(() => {
    for (const socket of webSockets.clients) {
      socket.terminate();
    }
    server.closeAllConnections();
    console.error(`Shutdown exceeded ${String(SHUTDOWN_TIMEOUT_MS)}ms; forcing exit`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  void Promise.allSettled([runtimeState?.close()]).then(() => {
    clearTimeout(deadline);
    for (const socket of webSockets.clients) {
      socket.terminate();
    }
    server.closeAllConnections();
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

void start().catch(async (error: unknown) => {
  console.error("Failed to start browser-nvim", error);
  if (server.listening) {
    server.close();
    server.closeAllConnections();
  }
  await runtimeState?.close();
  process.exitCode = 1;
});
