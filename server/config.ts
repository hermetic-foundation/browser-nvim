import { dirname, resolve } from "node:path";

import { DEFAULT_HOST, DEFAULT_PORT } from "../shared/constants";

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly runtimeDirectory: string | undefined;
  readonly staticDirectory: string;
  readonly nvimExecutable: string;
  readonly nvimArguments: readonly string[];
  readonly workingDirectory: string;
  readonly enableTestApi: boolean;
  readonly maxSessions: number;
  readonly workerArguments: readonly string[];
  readonly workerExecutable: string;
}

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`BROWSER_NVIM_PORT must be an integer between 0 and 65535; received ${raw}`);
  }
  return port;
}

function parseMaxSessions(raw: string): number {
  const maximum = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isInteger(maximum) || maximum < 1 || maximum > 32) {
    throw new Error(`BROWSER_NVIM_MAX_SESSIONS must be an integer between 1 and 32; received ${raw}`);
  }
  return maximum;
}

function parseArguments(raw: string | undefined, fallback: readonly string[]): readonly string[] {
  if (raw === undefined) {
    return fallback;
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("BROWSER_NVIM_ARGS_JSON must be a JSON array of strings");
  }
  if (!Array.isArray(value) || !value.every((argument) => typeof argument === "string")) {
    throw new Error("BROWSER_NVIM_ARGS_JSON must be a JSON array of strings");
  }
  return value;
}

export function readServerConfig(
  environment: NodeJS.ProcessEnv = process.env,
  commandArguments: readonly string[] = process.argv.slice(2),
): ServerConfig {
  const host = environment.BROWSER_NVIM_HOST ?? DEFAULT_HOST;
  const port = parsePort(environment.BROWSER_NVIM_PORT ?? String(DEFAULT_PORT));
  const runtimeDirectory = environment.BROWSER_NVIM_RUNTIME_DIR;
  if (runtimeDirectory !== undefined && (host !== "127.0.0.1" || port !== 0)) {
    throw new Error(
      "BROWSER_NVIM_RUNTIME_DIR requires BROWSER_NVIM_HOST=127.0.0.1 and BROWSER_NVIM_PORT=0",
    );
  }
  if (runtimeDirectory === undefined && port === 0) {
    throw new Error("BROWSER_NVIM_PORT=0 requires BROWSER_NVIM_RUNTIME_DIR for endpoint discovery");
  }
  return {
    host,
    port,
    runtimeDirectory,
    staticDirectory: resolve(environment.BROWSER_NVIM_STATIC_DIR ?? "dist/client"),
    nvimExecutable: environment.BROWSER_NVIM_NVIM ?? "nvim",
    nvimArguments: parseArguments(environment.BROWSER_NVIM_ARGS_JSON, commandArguments),
    workingDirectory: resolve(environment.BROWSER_NVIM_CWD ?? process.cwd()),
    enableTestApi: environment.BROWSER_NVIM_ENABLE_TEST_API === "1",
    maxSessions: parseMaxSessions(environment.BROWSER_NVIM_MAX_SESSIONS ?? "4"),
    workerArguments:
      environment.BROWSER_NVIM_WORKER === undefined
        ? [resolve(dirname(process.argv[1] ?? "dist/server/index.cjs"), "worker.cjs")]
        : [],
    workerExecutable: environment.BROWSER_NVIM_WORKER ?? process.execPath,
  };
}

export function isAllowedWebSocketOrigin(requestHost: string | undefined, origin: string | undefined): boolean {
  if (origin === undefined) {
    return true;
  }
  if (requestHost === undefined) {
    return false;
  }

  try {
    const parsed = new URL(origin);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host === requestHost;
  } catch {
    return false;
  }
}
