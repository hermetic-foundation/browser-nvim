import { isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

// Run with: nix develop -c npx tsx scripts/benchmark-renderer.ts [absolute-repository-directory]
// This measures renderer JavaScript against a fake canvas. It excludes browser
// text rasterization, compositing, and GPU work, so it is not a frame-rate test.
const repositoryDirectory = process.argv[2];
if (repositoryDirectory !== undefined && !isAbsolute(repositoryDirectory)) {
  throw new Error("The optional repository directory must be absolute");
}
const moduleUrl = (name: string): URL => repositoryDirectory === undefined
  ? new URL(`../client/${name}.ts`, import.meta.url)
  : pathToFileURL(resolve(repositoryDirectory, "client", `${name}.ts`));
const { NvimGridState } = await import(moduleUrl("grid").href) as typeof import("../client/grid");
const { CanvasGridRenderer } = await import(moduleUrl("renderer").href) as typeof import("../client/renderer");

let glyphDraws = 0;
const context = {
  font: "",
  fillStyle: "",
  textBaseline: "",
  measureText: () => ({ width: 9 }),
  save() {},
  restore() {},
  setTransform() {},
  clearRect() {},
  beginPath() {},
  rect() {},
  clip() {},
  translate() {},
  fillRect() {},
  fillText() { glyphDraws += 1; },
  setLineDash() {},
  moveTo() {},
  lineTo() {},
  stroke() {},
};
const canvas = {
  width: 0,
  height: 0,
  dataset: {},
  getContext: () => context,
} as unknown as HTMLCanvasElement;
const state = new NvimGridState();
state.applyRedraw([
  ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
  ["hl_attr_define", [1, { foreground: 0x98ffaa, background: 0x090909, blend: 25 }, {}, []]],
  ["grid_resize", [1, 180, 60]],
  ["grid_line", ...Array.from({ length: 60 }, (_, row) => [1, row, 0, [["a", row % 2, 180]], false])],
  ["flush", []],
]);
const renderer = new CanvasGridRenderer(canvas);
renderer.updateViewport(1620, 1200, 1);
for (let iteration = 0; iteration < 30; iteration++) renderer.render(state);

const framesPerSample = 100;
const millisecondsPerFrame: number[] = [];
for (let sample = 0; sample < 7; sample++) {
  const started = performance.now();
  for (let frame = 0; frame < framesPerSample; frame++) renderer.render(state);
  millisecondsPerFrame.push((performance.now() - started) / framesPerSample);
}
millisecondsPerFrame.sort((left, right) => left - right);
renderer.setProfiling(true);
renderer.render(state);
console.log(JSON.stringify({
  workload: "180x60 full frame, two highlights, fake-canvas JavaScript only",
  framesPerSample,
  millisecondsPerFrame,
  medianMs: millisecondsPerFrame[Math.floor(millisecondsPerFrame.length / 2)],
  glyphDraws,
  frameStats: renderer.frameStats,
}));
