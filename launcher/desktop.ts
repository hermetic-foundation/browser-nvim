import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { run } from "./index";

void run().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`browser-nvim-launch: ${message}\n`);
  try {
    await promisify(execFile)(process.env.BROWSER_NVIM_NOTIFY_COMMAND ?? "notify-send", [
      "browser-nvim failed to start", message,
    ]);
  } catch {
    // Desktop notifications are best effort; stderr remains authoritative.
  }
  process.exitCode = 1;
});
