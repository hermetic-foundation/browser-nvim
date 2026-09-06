import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import WebSocket from "ws";

interface Endpoint {
  readonly version: 1;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly pid: number;
  readonly nonce: string;
  readonly token: string;
}

function serverInvocation(): { readonly command: string; readonly args: readonly string[] } {
  const packaged = process.env.BROWSER_NVIM_E2E_SERVER_COMMAND;
  return packaged === undefined
    ? { command: process.execPath, args: ["dist/server/index.cjs"] }
    : { command: packaged, args: [] };
}

function launcherInvocation(): { readonly command: string; readonly args: readonly string[] } {
  const packaged = process.env.BROWSER_NVIM_E2E_SERVER_COMMAND;
  return packaged === undefined
    ? { command: process.execPath, args: ["dist/launcher/index.mjs"] }
    : { command: join(dirname(packaged), "browser-nvim-launch"), args: [] };
}

async function waitForEndpoint(path: string, expectedPid?: number): Promise<Endpoint> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const endpoint = JSON.parse(await readFile(path, "utf8")) as Endpoint;
      if (expectedPid === undefined || endpoint.pid === expectedPid) {
        return endpoint;
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error("Timed out waiting for browser-nvim endpoint discovery");
}

function startServer(runtimeDirectory: string, maxSessions = 1): ChildProcess {
  const invocation = serverInvocation();
  return spawn(invocation.command, invocation.args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      BROWSER_NVIM_ARGS_JSON: '["--clean","-n","-i","NONE"]',
      BROWSER_NVIM_HOST: "127.0.0.1",
      BROWSER_NVIM_MAX_SESSIONS: String(maxSessions),
      BROWSER_NVIM_PORT: "0",
      BROWSER_NVIM_RUNTIME_DIR: runtimeDirectory,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
}

function webSocketStatus(url: string, origin: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, ["browser-nvim", `browser-nvim.auth.${token}`], {
      origin,
    });
    socket.once("open", () => {
      socket.close();
      resolve(101);
    });
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    socket.once("error", reject);
  });
}

test("desktop flow discovers, authenticates, opens, and creates an editor session", async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), "browser-nvim-desktop-e2e-"));
  const runtimeDirectory = join(root, "runtime", "browser-nvim");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const child = startServer(runtimeDirectory);
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));

  try {
    const endpoint = await waitForEndpoint(endpointPath);
    const origin = `http://${endpoint.host}:${String(endpoint.port)}`;
    expect(endpoint.port).toBeGreaterThan(0);
    expect(endpoint.pid).toBe(child.pid);
    expect((await stat(runtimeDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(endpointPath)).mode & 0o777).toBe(0o600);
    expect(output).not.toContain(endpoint.token);
    expect((await fetch(`${origin}/api/health`)).status).toBe(403);
    expect(
      await webSocketStatus(
        `ws://${endpoint.host}:${String(endpoint.port)}/api/nvim`,
        origin,
        `${endpoint.token.startsWith("a") ? "b" : "a"}${endpoint.token.slice(1)}`,
      ),
    ).toBe(403);

    const capturePath = join(root, "opened-url");
    const commandPath = join(root, "launcher-command.mjs");
    await writeFile(
      commandPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nconst url = process.argv.find((value) => value.startsWith("http://"));\nif (url) writeFileSync(process.env.BROWSER_NVIM_CAPTURE, url);\n`,
    );
    await chmod(commandPath, 0o700);
    const launcher = launcherInvocation();
    const launcherProcess = spawn(launcher.command, launcher.args, {
      cwd: process.cwd(),
      env: {
        ...process.env,
        BROWSER_NVIM_CAPTURE: capturePath,
        BROWSER_NVIM_NOTIFY_COMMAND: commandPath,
        BROWSER_NVIM_OPEN_COMMAND: commandPath,
        BROWSER_NVIM_RUNTIME_DIR: runtimeDirectory,
        BROWSER_NVIM_SYSTEMCTL: commandPath,
        XDG_RUNTIME_DIR: join(root, "runtime"),
      },
      stdio: "pipe",
    });
    const launcherExit = await new Promise<number | null>((resolve) =>
      launcherProcess.once("exit", resolve),
    );
    expect(launcherExit).toBe(0);
    const launchedUrl = await readFile(capturePath, "utf8");
    expect(new URL(launchedUrl).hostname).toMatch(/^browser-nvim-[a-f0-9]{32}\.localhost$/);
    expect(new URL(launchedUrl).hash).toBe(`#token=${endpoint.token}`);

    const response = await page.goto(launchedUrl);
    expect(response?.ok()).toBe(true);
    expect(response?.headers()["cache-control"]).toBe("no-store");
    await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
    await expect(page).not.toHaveURL(/token=/);
    expect(
      await webSocketStatus(
        `ws://${endpoint.host}:${String(endpoint.port)}/api/nvim`,
        origin,
        endpoint.token,
      ),
    ).toBe(503);
    await page.getByTestId("nvim-input").focus();
    await page.keyboard.type("iDESKTOP_E2E_OK");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("screen-reader-grid")).toContainText("DESKTOP_E2E_OK");
  } finally {
    await stop(child);
  }

  await expect(stat(endpointPath)).rejects.toMatchObject({ code: "ENOENT" });
});

test("preserves and reconnects all editor sessions across daemon replacement", async ({ context, page }) => {
  const root = await mkdtemp(join(tmpdir(), "browser-nvim-restart-e2e-"));
  const runtimeDirectory = join(root, "runtime", "browser-nvim");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const secondPage = await context.newPage();
  let daemon = startServer(runtimeDirectory, 2);
  const sessions: {
    readonly page: typeof page;
    readonly text: string;
    sessionId: string | undefined;
    workerPid: number | undefined;
    workerPath: string | undefined;
  }[] = [
    {
      page,
      text: "FIRST_SURVIVES_DAEMON_RESTART",
      sessionId: undefined,
      workerPid: undefined,
      workerPath: undefined,
    },
    {
      page: secondPage,
      text: "SECOND_SURVIVES_DAEMON_RESTART",
      sessionId: undefined,
      workerPid: undefined,
      workerPath: undefined,
    },
  ];

  try {
    const firstEndpoint = await waitForEndpoint(endpointPath, daemon.pid);
    const origin = `http://${firstEndpoint.host}:${String(firstEndpoint.port)}`;
    for (const editor of sessions) {
      await editor.page.goto(`${origin}/#token=${firstEndpoint.token}`);
      await expect(editor.page.locator("html")).toHaveAttribute("data-session-state", "ready");
      editor.sessionId = (await editor.page.locator("html").getAttribute("data-session-id")) ?? undefined;
      expect(editor.sessionId).toMatch(/^[a-f0-9]{32}$/);
      await editor.page.getByTestId("nvim-input").focus();
      await editor.page.keyboard.type(`i${editor.text}`);
      await editor.page.keyboard.press("Escape");
      await expect(editor.page.getByTestId("screen-reader-grid")).toContainText(editor.text);
      editor.workerPath = join(runtimeDirectory, "sessions", editor.sessionId as string, "worker.json");
      const worker = JSON.parse(await readFile(editor.workerPath, "utf8")) as {
        readonly host: string;
        readonly pid: number;
        readonly port: number;
      };
      editor.workerPid = worker.pid;
      expect((await fetch(`http://${worker.host}:${String(worker.port)}/diagnostics`)).status).toBe(403);
    }
    expect(sessions[0]?.sessionId).not.toBe(sessions[1]?.sessionId);
    const firstDaemonPid = daemon.pid;
    await stop(daemon);
    await expect.poll(async () => stat(endpointPath).then(() => true, () => false)).toBe(false);
    for (const editor of sessions) {
      await expect(editor.page.locator("html")).toHaveAttribute("data-session-state", "starting");
    }

    daemon = startServer(runtimeDirectory, 2);
    const secondEndpoint = await waitForEndpoint(endpointPath, daemon.pid);
    expect(daemon.pid).not.toBe(firstDaemonPid);
    expect(secondEndpoint.port).toBe(firstEndpoint.port);
    expect(secondEndpoint.token).toBe(firstEndpoint.token);
    for (const editor of sessions) {
      await expect(editor.page.locator("html")).toHaveAttribute("data-session-state", "ready", {
        timeout: 15_000,
      });
      await expect(editor.page.locator("html")).toHaveAttribute("data-session-id", editor.sessionId as string);
      await expect(editor.page.getByTestId("screen-reader-grid")).toContainText(editor.text);
      const workerAfter = JSON.parse(await readFile(editor.workerPath as string, "utf8")) as {
        readonly pid: number;
      };
      expect(workerAfter.pid).toBe(editor.workerPid);
    }

    await page.getByTestId("nvim-input").focus();
    await page.keyboard.press("A");
    await page.keyboard.type("_AND_RECONNECTS");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("screen-reader-grid")).toContainText(
      "FIRST_SURVIVES_DAEMON_RESTART_AND_RECONNECTS",
    );

    for (const editor of sessions) {
      await editor.page.close();
      await expect.poll(async () => stat(editor.workerPath as string).then(() => true, () => false)).toBe(false);
    }
  } finally {
    await Promise.all(sessions.map(async (editor) => editor.page.close().catch(() => undefined)));
    await stop(daemon);
  }
});
