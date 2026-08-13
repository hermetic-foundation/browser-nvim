import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

export interface WorkerState {
  readonly version: 1;
  readonly sessionId: string;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly pid: number;
  readonly token: string;
}

export interface WorkerLaunchOptions {
  readonly arguments: readonly string[];
  readonly cwd: string;
  readonly nvim: string;
  readonly registryDirectory: string;
  readonly workerExecutable: string;
  readonly workerArguments: readonly string[];
}

const STATE_FILE = "worker.json";
const SESSION_ID_PATTERN = /^[a-f0-9]{32}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function parseWorkerState(value: unknown): WorkerState | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const state = value as Partial<WorkerState>;
  if (
    state.version !== 1 ||
    typeof state.sessionId !== "string" ||
    !SESSION_ID_PATTERN.test(state.sessionId) ||
    state.host !== "127.0.0.1" ||
    !Number.isInteger(state.port) ||
    (state.port ?? 0) < 1 ||
    (state.port ?? 0) > 65_535 ||
    !Number.isInteger(state.pid) ||
    (state.pid ?? 0) < 1 ||
    typeof state.token !== "string" ||
    !TOKEN_PATTERN.test(state.token)
  ) {
    return undefined;
  }
  return state as WorkerState;
}

export function workerStatePath(registryDirectory: string, sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("Invalid browser-nvim session identifier");
  }
  return join(registryDirectory, sessionId, STATE_FILE);
}

async function readPrivateState(path: string): Promise<WorkerState | undefined> {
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
    const state = parseWorkerState(JSON.parse(await readFile(path, "utf8")) as unknown);
    return state !== undefined && processExists(state.pid) ? state : undefined;
  } catch {
    return undefined;
  }
}

export async function readWorker(
  registryDirectory: string,
  sessionId: string,
): Promise<WorkerState | undefined> {
  return readPrivateState(workerStatePath(registryDirectory, sessionId));
}

export async function listWorkers(registryDirectory: string): Promise<readonly WorkerState[]> {
  let entries: readonly string[];
  try {
    entries = await readdir(registryDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const states = await Promise.all(
    entries.filter((entry) => SESSION_ID_PATTERN.test(entry)).map((entry) => readWorker(registryDirectory, entry)),
  );
  return states.filter((state): state is WorkerState => state !== undefined);
}

export async function launchWorker(options: WorkerLaunchOptions): Promise<WorkerState> {
  await mkdir(options.registryDirectory, { recursive: true, mode: 0o700 });
  await chmod(options.registryDirectory, 0o700);
  const sessionId = randomBytes(16).toString("hex");
  const token = randomBytes(32).toString("base64url");
  const directory = join(options.registryDirectory, sessionId);
  await mkdir(directory, { mode: 0o700 });
  const child = spawn(options.workerExecutable, [...options.workerArguments], {
    cwd: options.cwd,
    detached: true,
    env: {
      ...process.env,
      BROWSER_NVIM_ARGS_JSON: JSON.stringify(options.arguments),
      BROWSER_NVIM_CWD: options.cwd,
      BROWSER_NVIM_NVIM: options.nvim,
      BROWSER_NVIM_SESSION_ID: sessionId,
      BROWSER_NVIM_WORKER_DIRECTORY: directory,
      BROWSER_NVIM_WORKER_TOKEN: token,
    },
    stdio: "ignore",
  });
  child.unref();

  const path = workerStatePath(options.registryDirectory, sessionId);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = await readPrivateState(path);
    if (state !== undefined) {
      return state;
    }
    if (child.exitCode !== null) {
      break;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // The worker may already have exited while startup was being observed.
  }
  await rm(directory, { recursive: true, force: true });
  throw new Error("browser-nvim session worker did not become ready");
}

export async function publishWorkerState(directory: string, state: WorkerState): Promise<void> {
  const temporary = join(directory, `.worker-${String(process.pid)}-${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(state)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, join(directory, STATE_FILE));
}

export async function removeWorkerState(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true });
}
