import { execFile, spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { parseEndpointState, type EndpointState } from "../server/runtime-state";
import { windowUrl } from "../shared/window-url";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 50;

export interface LauncherDependencies {
  startService(): Promise<void>;
  readEndpoint(): Promise<EndpointState | undefined>;
  processExists(pid: number): boolean;
  probe(endpoint: EndpointState): Promise<boolean>;
  open(url: string): Promise<void>;
  delay(milliseconds: number): Promise<void>;
  now(): number;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function endpointUrl(endpoint: EndpointState): string {
  return windowUrl(`http://${endpoint.host}:${String(endpoint.port)}/#token=${encodeURIComponent(endpoint.token)}`);
}

export async function readPrivateEndpoint(path: string): Promise<EndpointState | undefined> {
  try {
    const status = await lstat(path);
    if (
      !status.isFile() ||
      status.isSymbolicLink() ||
      status.uid !== process.getuid?.() ||
      (status.mode & 0o077) !== 0 ||
      status.size > 16 * 1024
    ) {
      return undefined;
    }
    return parseEndpointState(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch {
    return undefined;
  }
}

export async function probeEndpoint(endpoint: EndpointState): Promise<boolean> {
  try {
    const response = await fetch(`http://${endpoint.host}:${String(endpoint.port)}/api/health`, {
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        "X-Browser-Nvim-Nonce": endpoint.nonce,
      },
      redirect: "error",
      signal: AbortSignal.timeout(1_000),
    });
    if (response.status !== 200) {
      return false;
    }
    const body = (await response.json()) as { readonly status?: unknown };
    return body.status === "ok";
  } catch {
    return false;
  }
}

export async function launchBrowserNvim(
  dependencies: LauncherDependencies,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  createUrl: (endpoint: EndpointState) => string | Promise<string> = endpointUrl,
): Promise<string> {
  await dependencies.startService();
  const deadline = dependencies.now() + timeoutMs;
  while (dependencies.now() < deadline) {
    const endpoint = await dependencies.readEndpoint();
    if (
      endpoint !== undefined &&
      dependencies.processExists(endpoint.pid) &&
      (await dependencies.probe(endpoint))
    ) {
      const url = await createUrl(endpoint);
      await dependencies.open(url);
      return url;
    }
    await dependencies.delay(POLL_INTERVAL_MS);
  }
  throw new Error("browser-nvim did not publish a healthy endpoint in time.");
}

export interface NewOptions {
  readonly cwd: string;
  readonly output: "open" | "print" | "copy";
}

export function parseNewOptions(args: readonly string[]): NewOptions {
  let cwd = process.cwd();
  let hasCwd = false;
  let output: NewOptions["output"] = "open";
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--cwd" && !hasCwd && args[index + 1] && !args[index + 1]!.startsWith("--")) {
      hasCwd = true;
      cwd = resolve(args[++index]!);
    } else if ((arg === "--print-url" || arg === "--copy-url") && output === "open") {
      output = arg === "--print-url" ? "print" : "copy";
    } else {
      throw new Error("Usage: browser-nvim new [--cwd DIRECTORY] [--print-url | --copy-url]");
    }
  }
  return { cwd, output };
}

async function copyUrl(url: string): Promise<void> {
  const wayland = Boolean(process.env.WAYLAND_DISPLAY);
  const command = wayland ? "wl-copy" : "xclip";
  const args = wayland ? ["--type", "text/plain"] : ["-selection", "clipboard"];
  await new Promise<void>((resolveCopy, reject) => {
    // Clipboard tools fork an owner that outlives the command. Never give it
    // pipes to our caller: those would keep execFile/vim.system waiting forever.
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolveCopy() : reject(new Error(
      `Clipboard copy failed (${command}); check access to your graphical session`,
    )));
    child.stdin.end(url);
  });
}

export async function run(newOptions?: NewOptions): Promise<void> {
  const xdgRuntimeDirectory = process.env.XDG_RUNTIME_DIR;
  if (xdgRuntimeDirectory === undefined || xdgRuntimeDirectory.length === 0) {
    throw new Error("XDG_RUNTIME_DIR is unavailable; log in through a user session first.");
  }
  const runtimeDirectory =
    process.env.BROWSER_NVIM_RUNTIME_DIR ?? join(xdgRuntimeDirectory, "browser-nvim");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const systemctl = process.env.BROWSER_NVIM_SYSTEMCTL ?? "systemctl";
  const service = process.env.BROWSER_NVIM_SYSTEMD_SERVICE ?? "browser-nvim.service";
  const opener = process.env.BROWSER_NVIM_OPEN_COMMAND ?? "xdg-open";

  await launchBrowserNvim({
    startService: async () => {
      await execFileAsync(systemctl, ["--user", "start", service]);
    },
    readEndpoint: () => readPrivateEndpoint(endpointPath),
    processExists,
    probe: probeEndpoint,
    open: async (url) => {
      if (newOptions?.output === "print") process.stdout.write(`${url}\n`);
      else if (newOptions?.output === "copy") await copyUrl(url);
      else await execFileAsync(opener, [url]);
    },
    delay: (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds)),
    now: Date.now,
  }, DEFAULT_TIMEOUT_MS, newOptions === undefined ? endpointUrl : async (endpoint) => {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/api/launch-links`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        "X-Browser-Nvim-Nonce": endpoint.nonce,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cwd: newOptions.cwd }),
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Unable to create launch link (${response.status})`);
    const { ticket } = await response.json() as { ticket: string };
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new Error("Invalid launch ticket response");
    return windowUrl(`http://${endpoint.host}:${endpoint.port}/#ticket=${ticket}`);
  });
}
