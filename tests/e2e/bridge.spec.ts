import { expect, test, type Page } from "@playwright/test";

import type { ReadyMessage, ServerMessage } from "../../shared/protocol";

interface SessionDiagnostics {
  readonly attached: boolean;
  readonly bufferLines: readonly string[];
  readonly closed: boolean;
  readonly pid: number | null;
  readonly uis: readonly Record<string, unknown>[];
}

interface HealthResponse {
  readonly sessions: number;
  readonly status: "ok";
}

type HarnessWindow = Window & {
  browserNvimMessages?: ServerMessage[];
  browserNvimSocket?: WebSocket;
};

async function connectUi(page: Page, columns = 80, rows = 24): Promise<ReadyMessage> {
  await page.goto("/?manual=1");

  return page.evaluate(
    ({ initialColumns, initialRows }) =>
      new Promise<ReadyMessage>((resolve, reject) => {
        const runtime = window as HarnessWindow;
        const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/nvim`);
        const timeout = window.setTimeout(() => reject(new Error("Neovim UI did not attach")), 10_000);
        runtime.browserNvimMessages = [];
        runtime.browserNvimSocket = socket;

        socket.addEventListener("open", () => {
          socket.send(
            JSON.stringify({ type: "attach", columns: initialColumns, rows: initialRows }),
          );
        });
        socket.addEventListener("message", (event) => {
          const message = JSON.parse(String(event.data)) as ServerMessage;
          runtime.browserNvimMessages?.push(message);
          if (message.type === "ready") {
            window.clearTimeout(timeout);
            resolve(message);
          } else if (message.type === "error" && message.fatal) {
            window.clearTimeout(timeout);
            reject(new Error(message.message));
          }
        });
        socket.addEventListener("error", () => {
          window.clearTimeout(timeout);
          reject(new Error("Neovim WebSocket failed"));
        });
      }),
    { initialColumns: columns, initialRows: rows },
  );
}

async function send(page: Page, message: unknown): Promise<void> {
  await page.evaluate((payload) => {
    const socket = (window as HarnessWindow).browserNvimSocket;
    if (socket?.readyState !== WebSocket.OPEN) {
      throw new Error("Neovim WebSocket is not open");
    }
    socket.send(JSON.stringify(payload));
  }, message);
}

test("owns a real embedded Neovim UI session", async ({ page, request }) => {
  const ready = await connectUi(page);

  expect(ready.protocolVersion).toBe(1);
  expect(ready.uiOptions).toContain("ext_linegrid");
  expect(ready.uiOptions).toContain("ext_multigrid");
  expect(ready.version.major).toBeGreaterThanOrEqual(0);

  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as HarnessWindow).browserNvimMessages?.some(
          (message) =>
            message.type === "redraw" &&
            message.events.some((event) => Array.isArray(event) && event[0] === "flush"),
        ),
      ),
    )
    .toBe(true);

  await send(page, { type: "input", keys: "iBridge λ界<Esc>" });

  await expect
    .poll(async () => {
      const response = await request.get("/api/test/sessions");
      const sessions = (await response.json()) as SessionDiagnostics[];
      return sessions[0]?.bufferLines[0];
    })
    .toBe("Bridge λ界");

  await send(page, { type: "resize", columns: 93, rows: 31 });
  await expect
    .poll(async () => {
      const response = await request.get("/api/test/sessions");
      const sessions = (await response.json()) as SessionDiagnostics[];
      const ui = sessions[0]?.uis[0];
      return [ui?.width, ui?.height, ui?.rgb, ui?.ext_linegrid, ui?.ext_multigrid];
    })
    .toEqual([93, 31, true, true, true]);

  await page.close();
  await expect
    .poll(async () => {
      const response = await request.get("/api/test/sessions");
      return ((await response.json()) as SessionDiagnostics[]).length;
    })
    .toBe(0);
  await expect
    .poll(async () => {
      const response = await request.get("/api/health");
      return response.json() as Promise<HealthResponse>;
    })
    .toEqual({ status: "ok", sessions: 0 });
});
