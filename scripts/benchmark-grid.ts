import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const { NvimGridState } = await import(process.argv[2]
  ? pathToFileURL(process.argv[2]).href : "../client/grid.ts") as typeof import("../client/grid");

// Run with: nix develop -c npx tsx scripts/benchmark-grid.ts
// Time the same public snapshot workload at each revision; no browser/GPU needed.
const iterations = 2_000;
for (const workload of ["cursor", "single-row", "scroll"] as const) {
  const samples: number[] = [];
  for (let sample = 0; sample < 7; sample++) {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 200, 60], [2, 200, 60]],
      ...Array.from({ length: 60 }, (_, row) => ["grid_line", [2, row, 0, [[String.fromCharCode(33 + row), 0, 200]], false]]),
      ["flush", []],
    ]);
    state.snapshot();
    const started = performance.now();
    for (let iteration = 0; iteration < iterations; iteration++) {
      const redraw = workload === "cursor"
        ? ["grid_cursor_goto", [2, iteration % 60, 0]]
        : workload === "single-row"
          ? ["grid_line", [2, iteration % 60, 0, [[Math.floor(iteration / 60) % 2 ? "x" : "y", 0, 200]], false]]
          : ["grid_scroll", [2, 0, 60, 0, 200, 1, 0]];
      state.applyRedraw([redraw, ["flush", []]]);
      if (workload === "scroll") {
        // Replenish exposed rows so scrolling keeps changing text instead of
        // converging to a viewport containing the same final row everywhere.
        state.applyRedraw([["grid_line", [2, 59, 0, [[String.fromCharCode(33 + iteration % 90), 0, 200]], false]], ["flush", []]]);
      }
      state.snapshot();
    }
    const elapsed = performance.now() - started;
    if (sample > 0) samples.push(elapsed);
  }
  samples.sort((left, right) => left - right);
  console.log(JSON.stringify({ workload, iterations, medianMs: samples[Math.floor(samples.length / 2)] }));
}
