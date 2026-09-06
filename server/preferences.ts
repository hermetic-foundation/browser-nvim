import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parsePreferences, type Preferences } from "../shared/preferences";

export function readPreferences(environment: NodeJS.ProcessEnv = process.env): Preferences {
  const configHome = environment.XDG_CONFIG_HOME;
  const directories = [
    configHome && isAbsolute(configHome) ? configHome : join(environment.HOME || homedir(), ".config"),
    ...(environment.XDG_CONFIG_DIRS || "/etc/xdg").split(":").filter(isAbsolute),
  ];
  // The first available file wins; files are not merged.
  for (const directory of directories) {
    const path = join(directory, "browser-nvim", "config.json");
    let source: string;
    try {
      source = readFileSync(path, "utf8");
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw new Error(`Cannot read browser-nvim configuration: ${path}`, { cause: error });
    }
    try {
      return parsePreferences(JSON.parse(source));
    } catch (error) {
      const reason = error instanceof SyntaxError ? "invalid JSON" : (error as Error).message;
      // JSON.parse errors can contain file contents; do not include their cause in logs.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Invalid browser-nvim configuration at ${path}: ${reason}`);
    }
  }
  return parsePreferences({});
}
