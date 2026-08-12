import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";

import { WebSocketServer } from "ws";

import { APP_NAME } from "../shared/constants";
import { MAX_TEXT_BYTES } from "../shared/protocol";
import { isAllowedWebSocketOrigin, readServerConfig } from "./config";
import { createRuntimeState, type RuntimeState } from "./runtime-state";
import { createNvimSession, type NvimSession } from "./session";

const config = readServerConfig();
const sessions = new Set<NvimSession>();
const SHUTDOWN_TIMEOUT_MS = 4_000;
let stopping = false;
let runtimeState: RuntimeState | undefined;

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

  if (url.pathname === "/api/health") {
    if (runtimeState !== undefined && !authorizedHealthRequest(request, runtimeState)) {
      sendJson(response, 403, { error: "forbidden" });
      return;
    }
    sendJson(response, 200, { status: "ok", sessions: sessions.size });
    return;
  }

  if (url.pathname === "/api/test/sessions") {
    if (!config.enableTestApi) {
      sendJson(response, 404, { error: "not found" });
      return;
    }
    const diagnostics = await Promise.all(
      [...sessions].map(async (session) => {
        try {
          return await session.diagnostics();
        } catch {
          return null;
        }
      }),
    );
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
  if (sessions.size >= config.maxSessions) {
    socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  webSockets.handleUpgrade(request, socket, head, (webSocket) => {
    webSockets.emit("connection", webSocket, request);
  });
});

webSockets.on("connection", (socket) => {
  const session = createNvimSession(socket, {
    executable: config.nvimExecutable,
    arguments: config.nvimArguments,
    cwd: config.workingDirectory,
  });
  sessions.add(session);
  void session.closed.finally(() => sessions.delete(session));
});

async function start(): Promise<void> {
  runtimeState =
    config.runtimeDirectory === undefined
      ? undefined
      : await createRuntimeState(config.runtimeDirectory);
  await new Promise<void>((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(config.port, config.host, () => {
      server.off("error", rejectStart);
      resolveStart();
    });
  });
  const address = server.address() as AddressInfo;
  if (runtimeState !== undefined) {
    await runtimeState.publish(address.port);
  }
  console.log(`${APP_NAME} listening on http://${config.host}:${String(address.port)}`);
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
    socket.close(1001, "server shutting down");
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

  void Promise.allSettled([
    ...[...sessions].map((session) => session.close()),
    runtimeState?.close(),
  ]).then(() => {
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
