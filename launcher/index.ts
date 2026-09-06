import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
      const url = endpointUrl(endpoint);
      await dependencies.open(url);
      return url;
    }
    await dependencies.delay(POLL_INTERVAL_MS);
  }
  throw new Error("browser-nvim did not publish a healthy endpoint in time.");
}

async function run(): Promise<void> {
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
      await execFileAsync(opener, [url]);
    },
    delay: (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds)),
    now: Date.now,
  });
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  void run().catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`browser-nvim-launch: ${message}\n`);
    const notifier = process.env.BROWSER_NVIM_NOTIFY_COMMAND ?? "notify-send";
    try {
      await execFileAsync(notifier, ["browser-nvim failed to start", message]);
    } catch {
      // Desktop notifications are best effort; stderr remains authoritative.
    }
    process.exitCode = 1;
  });
}
