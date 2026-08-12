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

async function waitForEndpoint(path: string): Promise<Endpoint> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(path, "utf8")) as Endpoint;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error("Timed out waiting for browser-nvim endpoint discovery");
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
  const invocation = serverInvocation();
  const child = spawn(invocation.command, invocation.args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      BROWSER_NVIM_ARGS_JSON: '["--clean","-n","-i","NONE"]',
      BROWSER_NVIM_HOST: "127.0.0.1",
      BROWSER_NVIM_MAX_SESSIONS: "1",
      BROWSER_NVIM_PORT: "0",
      BROWSER_NVIM_RUNTIME_DIR: runtimeDirectory,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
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
    expect(launchedUrl).toBe(`${origin}/#token=${endpoint.token}`);

    const response = await page.goto(launchedUrl);
    expect(response?.ok()).toBe(true);
    expect(response?.headers()["cache-control"]).toBe("no-store");
    await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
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
