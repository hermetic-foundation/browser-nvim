import { resolve } from "node:path";
import { parseNewOptions, run } from "./index";

const args = process.argv.slice(2);
if (args[0] === "new" && args.length === 2 && args[1] === "--help") {
  process.stdout.write("Usage: browser-nvim new [--cwd DIRECTORY] [--print-url | --copy-url]\nCreate a single-use session link (expires in five minutes); opens the browser by default.\n");
} else if (args[0] === "new") {
  void Promise.resolve().then(() => run(parseNewOptions(args.slice(1)))).catch((error: unknown) => {
    process.stderr.write(`browser-nvim: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
} else {
  // Preserve the service PID, signal handling, and endpoint discovery contract.
  if (process.execve === undefined) throw new Error("browser-nvim requires Node.js with execve support");
  process.execve(process.execPath, [process.execPath,
    process.env.BROWSER_NVIM_SERVER_ENTRY ?? resolve("dist/server/index.cjs"), ...args,
  ], process.env);
}
