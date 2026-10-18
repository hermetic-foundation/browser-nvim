import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute } from "node:path";

import { isAllowedWebSocketOrigin } from "./config";
import type { LaunchTickets } from "./launch-tickets";
import type { RuntimeState } from "./runtime-state";

interface LaunchLinkContext {
  readonly runtimeState: RuntimeState | undefined;
  readonly stopping: boolean;
  readonly tickets: LaunchTickets;
  readonly authorizedRequest: (request: IncomingMessage, state: RuntimeState) => boolean;
  readonly launchWorker: (cwd: string) => Promise<{ readonly sessionId: string } | undefined>;
  readonly sendJson: (response: ServerResponse, status: number, body: unknown) => void;
}

/** Handle the issuance or redemption route after its pathname has been matched. */
export async function handleLaunchLinkRequest(
  request: IncomingMessage,
  response: ServerResponse,
  issuing: boolean,
  context: LaunchLinkContext,
): Promise<void> {
  const { runtimeState, stopping, tickets, authorizedRequest, launchWorker, sendJson } = context;
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "method not allowed" });
    return;
  }
  if (runtimeState === undefined || stopping || (issuing
    ? !authorizedRequest(request, runtimeState) || !isAllowedWebSocketOrigin(request.headers.host, request.headers.origin)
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
      sendJson(response, 201, tickets.issue(body.cwd));
    } catch {
      sendJson(response, 429, { error: "too many outstanding launch links" });
    }
    return;
  }
  const cwd = tickets.consume(body.ticket);
  if (cwd === undefined) {
    sendJson(response, 410, { error: "launch link has expired or was already used" });
    return;
  }
  const worker = await launchWorker(cwd);
  if (worker === undefined) {
    sendJson(response, 503, { error: "session limit reached" });
    return;
  }
  sendJson(response, 201, { token: runtimeState.token, sessionId: worker.sessionId });
}
