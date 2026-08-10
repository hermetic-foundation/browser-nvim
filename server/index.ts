import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

import { APP_NAME, DEFAULT_HOST, DEFAULT_PORT } from "../shared/constants";

const host = process.env.BROWSER_NVIM_HOST ?? DEFAULT_HOST;
const port = Number.parseInt(process.env.BROWSER_NVIM_PORT ?? String(DEFAULT_PORT), 10);
const staticDirectory = resolve(process.env.BROWSER_NVIM_STATIC_DIR ?? "dist/client");

const contentTypes: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendFile(response: ServerResponse, path: string): void {
  response.writeHead(200, {
    "Cache-Control": path.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable",
    "Content-Type": contentTypes[extname(path)] ?? "application/octet-stream",
  });
  createReadStream(path).pipe(response);
}

const server = createServer((request, response) => {
  if (request.url === "/api/health") {
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ status: "ok" }));
    return;
  }

  const pathname = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`).pathname;
  const requestedPath = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const candidate = join(staticDirectory, requestedPath);
  const assetPath =
    candidate.startsWith(staticDirectory) && existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : join(staticDirectory, "index.html");

  if (!existsSync(assetPath)) {
    response.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Client bundle is unavailable. Run npm run build first.\n");
    return;
  }

  sendFile(response, assetPath);
});

server.listen(port, host, () => {
  console.log(`${APP_NAME} listening on http://${host}:${port}`);
});

function shutdown(): void {
  server.close(() => process.exit(0));
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
