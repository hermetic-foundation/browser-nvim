import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export const ENDPOINT_FILE_NAME = "endpoint.json";
export const IDENTITY_FILE_NAME = "identity.json";
const LOCK_DIRECTORY_NAME = "service.lock";

interface RuntimeIdentity {
  readonly version: 1;
  readonly port: number;
  readonly token: string;
}

export interface EndpointState {
  readonly version: 1;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly pid: number;
  readonly nonce: string;
  readonly token: string;
}

export interface RuntimeState {
  readonly endpointPath: string;
  readonly nonce: string;
  readonly preferredPort: number;
  readonly token: string;
  publish(port: number): Promise<EndpointState>;
  close(): Promise<void>;
}

export class RuntimeStateError extends Error {
  override readonly name = "RuntimeStateError";
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function parseEndpointState(value: unknown): EndpointState | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const state = value as Partial<EndpointState>;
  if (
    state.version !== 1 ||
    state.host !== "127.0.0.1" ||
    !Number.isInteger(state.port) ||
    (state.port ?? 0) < 1 ||
    (state.port ?? 0) > 65_535 ||
    !Number.isInteger(state.pid) ||
    (state.pid ?? 0) < 1 ||
    typeof state.nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(state.nonce) ||
    typeof state.token !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(state.token)
  ) {
    return undefined;
  }
  return state as EndpointState;
}

async function writePrivateFile(path: string, contents: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function parseRuntimeIdentity(value: unknown): RuntimeIdentity | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const identity = value as Partial<RuntimeIdentity>;
  if (
    identity.version !== 1 ||
    !Number.isInteger(identity.port) ||
    (identity.port ?? 0) < 1 ||
    (identity.port ?? 0) > 65_535 ||
    typeof identity.token !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(identity.token)
  ) {
    return undefined;
  }
  return identity as RuntimeIdentity;
}

async function readPrivateIdentity(path: string): Promise<RuntimeIdentity | undefined> {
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
    return parseRuntimeIdentity(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch {
    return undefined;
  }
}

async function readExistingPid(lockPath: string, endpointPath: string): Promise<number | undefined> {
  try {
    const pid = Number.parseInt(await readFile(join(lockPath, "pid"), "utf8"), 10);
    if (Number.isInteger(pid) && pid > 0) {
      return pid;
    }
  } catch {
    // Interrupted or older state may not have a lock owner file.
  }
  try {
    const parsed = parseEndpointState(JSON.parse(await readFile(endpointPath, "utf8")) as unknown);
    return parsed?.pid;
  } catch {
    return undefined;
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const status = await lstat(directory);
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new RuntimeStateError("The browser-nvim runtime path is not a directory.");
  }
  if (status.uid !== process.getuid?.()) {
    throw new RuntimeStateError("The browser-nvim runtime directory has the wrong owner.");
  }
  await chmod(directory, 0o700);
}

async function acquireLock(directory: string, endpointPath: string): Promise<string> {
  const lockPath = join(directory, LOCK_DIRECTORY_NAME);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      await writePrivateFile(join(lockPath, "pid"), `${String(process.pid)}\n`);
      return lockPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      const existingPid = await readExistingPid(lockPath, endpointPath);
      if (existingPid !== undefined && processExists(existingPid)) {
        throw new RuntimeStateError(`browser-nvim is already running with PID ${String(existingPid)}.`);
      }
      const stalePath = `${lockPath}.stale-${String(process.pid)}-${randomBytes(6).toString("hex")}`;
      try {
        await rename(lockPath, stalePath);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw renameError;
      }
      await rm(stalePath, { recursive: true, force: true });
      await rm(endpointPath, { force: true });
    }
  }
  throw new RuntimeStateError("Unable to acquire the browser-nvim runtime lock.");
}

export async function createRuntimeState(directory: string): Promise<RuntimeState> {
  if (directory.length === 0) {
    throw new RuntimeStateError("BROWSER_NVIM_RUNTIME_DIR must not be empty.");
  }
  await ensurePrivateDirectory(directory);
  const endpointPath = join(directory, ENDPOINT_FILE_NAME);
  const identityPath = join(directory, IDENTITY_FILE_NAME);
  const lockPath = await acquireLock(directory, endpointPath);
  const identity = await readPrivateIdentity(identityPath);
  const nonce = randomBytes(16).toString("hex");
  const token = identity?.token ?? randomBytes(32).toString("base64url");
  let published = false;
  let closed = false;

  return {
    endpointPath,
    nonce,
    preferredPort: identity?.port ?? 0,
    token,
    async publish(port) {
      if (closed || published || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new RuntimeStateError("The runtime endpoint cannot be published.");
      }
      const state: EndpointState = {
        version: 1,
        host: "127.0.0.1",
        port,
        pid: process.pid,
        nonce,
        token,
      };
      const temporaryPath = join(
        dirname(endpointPath),
        `.endpoint-${String(process.pid)}-${randomBytes(6).toString("hex")}.tmp`,
      );
      await writePrivateFile(temporaryPath, `${JSON.stringify(state)}\n`);
      await chmod(temporaryPath, 0o600);
      await rename(temporaryPath, endpointPath);
      const identityTemporaryPath = join(
        dirname(identityPath),
        `.identity-${String(process.pid)}-${randomBytes(6).toString("hex")}.tmp`,
      );
      await writePrivateFile(
        identityTemporaryPath,
        `${JSON.stringify({ version: 1, port, token } satisfies RuntimeIdentity)}\n`,
      );
      await rename(identityTemporaryPath, identityPath);
      published = true;
      return state;
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await rm(endpointPath, { force: true });
      await rm(lockPath, { recursive: true, force: true });
    },
  };
}
