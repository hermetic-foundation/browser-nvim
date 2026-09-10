import { expect, test } from "@playwright/test";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { listWorkers } from "../../server/worker-registry";

const execute = promisify(execFile);
interface Endpoint { host: string; port: number; pid: number; token: string; nonce: string }

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((done) => child.once("exit", () => done()));
}

async function fixture(display?: string) {
  const root = await mkdtemp(join(tmpdir(), "browser-nvim-links-"));
  const runtime = join(root, "runtime");
  const cwd = join(root, "project with spaces");
  await mkdir(cwd);
  const opener = join(root, "opener.mjs");
  const service = join(root, "systemctl.mjs");
  await writeFile(opener, `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(join(root, "opened"))}, process.argv[2]);\n`);
  await writeFile(service, `#!${process.execPath}\n`);
  await chmod(opener, 0o700);
  await chmod(service, 0o700);
  const packaged = process.env.BROWSER_NVIM_E2E_SERVER_COMMAND;
  const cli = packaged ?? join(root, "browser-nvim.mjs");
  if (!packaged) {
    await writeFile(cli, `#!${process.execPath}\nimport ${JSON.stringify(resolve("dist/launcher/cli.mjs"))};\n`);
    await chmod(cli, 0o700);
  }
  const env = {
    ...process.env,
    BROWSER_NVIM_SERVER_ENTRY: resolve("dist/server/index.cjs"),
    BROWSER_NVIM_CLI: cli,
    BROWSER_NVIM_ARGS_JSON: '["--clean","-n","-i","NONE"]',
    BROWSER_NVIM_RUNTIME_DIR: runtime,
    BROWSER_NVIM_SYSTEMCTL: service,
    BROWSER_NVIM_OPEN_COMMAND: opener,
    BROWSER_NVIM_HOST: "127.0.0.1",
    BROWSER_NVIM_PORT: "0",
    BROWSER_NVIM_MAX_SESSIONS: "4",
    XDG_RUNTIME_DIR: root,
    DISPLAY: display ?? "",
    WAYLAND_DISPLAY: "",
  };
  const child = spawn(cli, [], { env, stdio: "pipe" });
  let log = "";
  child.stderr?.on("data", (data: Buffer) => { log += data.toString(); });
  let endpoint: Endpoint | undefined;
  try {
    await expect.poll(async () => {
      if (child.exitCode !== null) throw new Error(log);
      try { endpoint = JSON.parse(await readFile(join(runtime, "endpoint.json"), "utf8")) as Endpoint; }
      catch { return false; }
      return true;
    }).toBe(true);
  } catch (error) {
    await stop(child);
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  const state = endpoint!;
  const origin = `http://${state.host}:${state.port}`;
  const headers = { Authorization: `Bearer ${state.token}`, "X-Browser-Nvim-Nonce": state.nonce, "Content-Type": "application/json" };
  return {
    root, cwd, cli, env, origin, headers, endpoint: state,
    command: (args: string[], directory = cwd) => execute(cli, ["new", ...args], { env, cwd: directory, timeout: 15_000 }),
    count: async () => {
      const response = await fetch(`${origin}/api/health`, { headers });
      return (await response.json() as { sessions: number }).sessions;
    },
    close: async () => {
      await stop(child);
      // Include redeemed links whose browser never attached to the new worker.
      for (const worker of await listWorkers(join(runtime, "sessions"))) {
        try { process.kill(worker.pid, "SIGTERM"); } catch { /* already exited */ }
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function virtualDisplay(): Promise<{ process: ChildProcess; display: string }> {
  const process = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1280x720x24", "-nolisten", "tcp"], {
    stdio: ["ignore", "ignore", "pipe", "pipe"],
  });
  const display = await new Promise<string>((done, reject) => {
    let data = "";
    process.on("error", reject);
    process.on("exit", () => reject(new Error("Xvfb exited before publishing a display")));
    const fd = process.stdio[3];
    fd?.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      if (data.includes("\n")) done(`:${data.trim()}`);
    });
  });
  return { process, display };
}

test("CLI and Neovim command create lazy single-use links and copy through the real clipboard", async ({ browser }) => {
  test.setTimeout(90_000);
  const display = await virtualDisplay();
  const app = await fixture(display.display).catch(async (error: unknown) => {
    await stop(display.process);
    throw error;
  });
  const context = await browser.newContext();
  try {
    const clipboard = async () => (await execute("xclip", ["-selection", "clipboard", "-o"], {
      env: app.env, timeout: 2_000,
    })).stdout;
    expect((await app.command(["--help"])).stdout).toContain("Usage: browser-nvim new");
    expect(await app.count()).toBe(0);
    const printed = await app.command(["--print-url"]);
    expect(printed.stderr).not.toContain(app.endpoint.token);
    expect(printed.stdout.trim().split("\n")).toHaveLength(1);
    const link = printed.stdout.trim();
    expect(new URL(link).hostname).toMatch(/^browser-nvim-[a-f0-9]{32}\.localhost$/);
    expect(new URL(link).hash).toMatch(/^#ticket=[A-Za-z0-9_-]{43}$/);
    expect(link).not.toContain(app.endpoint.token);
    expect(await app.count()).toBe(0);
    // Fetching the document (e.g. a link preview) alone cannot redeem a fragment ticket.
    expect((await fetch(app.origin)).ok).toBe(true);
    expect(await app.count()).toBe(0);
    await app.command([]);
    const opened = await readFile(join(app.root, "opened"), "utf8");
    expect(new URL(opened).hostname).not.toBe(new URL(link).hostname);
    expect(await app.count()).toBe(0);
    await app.command(["--copy-url", "--cwd", app.root]);
    const copied = await clipboard();
    expect(copied).toMatch(/#ticket=/);
    expect(copied).not.toContain(app.endpoint.token);
    expect(await app.count()).toBe(0);

    const page = await context.newPage();
    await page.goto(link);
    await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
    await expect(page).not.toHaveURL(/ticket=|token=/);
    const command = async (text: string) => {
      await page.getByTestId("nvim-input").focus();
      await page.keyboard.press("Escape");
      await page.keyboard.type(":");
      await page.keyboard.insertText(text);
      await page.keyboard.press("Enter");
    };
    await command("pwd");
    await expect.poll(async () => (await page.getByTestId("screen-reader-grid").textContent())?.split("\n").map((line) => line.trim())).toContain(app.cwd);
    expect(await app.count()).toBe(1);
    const duplicate = await context.newPage();
    await duplicate.goto(link);
    await expect(duplicate.locator("#overlay-message")).toContainText("expired, already used");
    expect(await app.count()).toBe(1);

    const second = await context.newPage();
    await second.goto(copied);
    await expect(second.locator("html")).toHaveAttribute("data-session-state", "ready");
    await second.getByTestId("nvim-input").focus();
    await second.keyboard.type(":pwd");
    await second.keyboard.press("Enter");
    await expect.poll(async () => (await second.getByTestId("screen-reader-grid").textContent())?.split("\n").map((line) => line.trim())).toContain(app.root);
    expect(await app.count()).toBe(2);

    await command(`lcd ${app.root}`);
    await command("BrowserNvimNewLink");
    await expect(page.getByTestId("screen-reader-grid")).toContainText("session link copied");
    const editorLink = await clipboard();
    expect(editorLink).not.toBe(copied);
    expect(editorLink).not.toContain(app.endpoint.token);
    expect(await app.count()).toBe(2);
    const third = await context.newPage();
    await third.goto(editorLink);
    await expect(third.locator("html")).toHaveAttribute("data-session-state", "ready");
    await third.getByTestId("nvim-input").focus();
    await third.keyboard.type(":pwd");
    await third.keyboard.press("Enter");
    await expect.poll(async () => (await third.getByTestId("screen-reader-grid").textContent())?.split("\n").map((line) => line.trim())).toContain(app.root);
    expect(await app.count()).toBe(3);
    const openedPage = await context.newPage();
    await openedPage.goto(opened);
    await expect(openedPage.locator("html")).toHaveAttribute("data-session-state", "ready");
    expect(await app.count()).toBe(4);

    await expect(app.command(["--cwd", join(app.root, "missing"), "--print-url"])).rejects.toThrow();
    await expect(app.command(["--copy-url", "--print-url"])).rejects.toThrow("Usage:");
    await expect(execute(app.cli, ["new", "--copy-url"], {
      env: { ...app.env, DISPLAY: "", WAYLAND_DISPLAY: "" }, timeout: 10_000,
    })).rejects.toThrow("Clipboard copy failed");
  } finally {
    await context.close();
    await app.close();
    await stop(display.process);
  }
});

test("launch-link endpoints reject unauthenticated, cross-origin, malformed, and concurrent reuse requests", async () => {
  const app = await fixture();
  try {
    const issue = (headers = app.headers, body: unknown = { cwd: app.cwd }) => fetch(`${app.origin}/api/launch-links`, {
      method: "POST", headers, body: JSON.stringify(body),
    });
    expect((await issue({ ...app.headers, Authorization: "Bearer wrong" })).status).toBe(403);
    expect((await issue({ ...app.headers, "X-Browser-Nvim-Nonce": "wrong" })).status).toBe(403);
    expect((await fetch(`${app.origin}/api/launch-links`, {
      method: "POST", headers: { ...app.headers, Origin: "https://untrusted.example" }, body: JSON.stringify({ cwd: app.cwd }),
    })).status).toBe(403);
    expect((await fetch(`${app.origin}/api/launch-links`, { headers: app.headers })).status).toBe(405);
    expect((await issue({ ...app.headers, "Content-Type": "text/plain" })).status).toBe(415);
    for (const body of [null, [], {}, { cwd: "relative" }, { cwd: app.cwd, extra: true }, { cwd: join(app.root, "absent") }]) {
      expect((await issue(app.headers, body)).status).toBe(400);
    }
    expect(await app.count()).toBe(0);
    const { ticket } = await (await issue()).json() as { ticket: string };
    const redeem = (value: unknown, origin: string | undefined = app.origin) => fetch(`${app.origin}/api/launch-links/redeem`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(origin === undefined ? {} : { Origin: origin }) },
      body: JSON.stringify({ ticket: value }),
    });
    expect((await redeem(ticket, "https://untrusted.example")).status).toBe(403);
    expect((await fetch(`${app.origin}/api/launch-links/redeem`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket }),
    })).status).toBe(403);
    for (const bad of [null, {}, "", "a".repeat(43)]) expect((await redeem(bad)).status).toBe(410);
    const raced = await Promise.all([redeem(ticket), redeem(ticket)]);
    expect(raced.map((response) => response.status).sort()).toEqual([201, 410]);
    expect(raced[0]!.headers.get("cache-control")).toBe("no-store");
    expect(await app.count()).toBe(1);
    // Four competing new tickets may not exceed the four-session total limit.
    const more = await Promise.all(Array.from({ length: 4 }, async () => {
      const result = await (await issue()).json() as { ticket: string };
      return result.ticket;
    }));
    const results = await Promise.all(more.map((value) => redeem(value)));
    expect(results.every((response) => response.status === 201 || response.status === 503)).toBe(true);
    expect(results.some((response) => response.status === 503)).toBe(true);
    expect(await app.count()).toBeLessThanOrEqual(4);
  } finally {
    await app.close();
  }
});

test("launch links expire after five real minutes without creating a session", async ({ page }) => {
  test.setTimeout(330_000);
  const app = await fixture();
  try {
    const before = Date.now();
    const response = await fetch(`${app.origin}/api/launch-links`, {
      method: "POST", headers: app.headers, body: JSON.stringify({ cwd: app.cwd }),
    });
    expect(response.status).toBe(201);
    const result = await response.json() as { ticket: string; expiresAt: number };
    expect(result.expiresAt).toBeGreaterThanOrEqual(before + 300_000);
    expect(result.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(await app.count()).toBe(0);
    await new Promise((done) => setTimeout(done, Math.max(0, result.expiresAt - Date.now() + 50)));
    await page.goto(`${app.origin}/#ticket=${result.ticket}`);
    await expect(page.locator("#overlay-message")).toContainText("expired, already used");
    expect(await app.count()).toBe(0);
  } finally {
    await page.close();
    await app.close();
  }
});
