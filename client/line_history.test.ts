import { describe, expect, it } from "vitest";

import type { GridRowSnapshot } from "./grid";
import { RenderedLineRing } from "./line_history";

function rows(...labels: string[]): GridRowSnapshot[] {
  return labels.map((text, index) => ({
    cells: [{ text, highlightId: index, continuation: false }],
    wrap: false,
  }));
}

function labels(value: readonly (GridRowSnapshot | null)[]): Array<string | null> {
  return value.map((row) => row?.cells[0]?.text ?? null);
}

describe("RenderedLineRing", () => {
  it("retains rows above the newest viewport after downward scrolling", () => {
    const ring = new RenderedLineRing(3, 3);
    ring.reset(rows("A", "B", "C"));

    expect(ring.sync(rows("B", "C", "D"), 1)).toEqual({ reset: false, retainedDelta: 1 });
    expect(labels(ring.visibleRows(-1))).toEqual(["A", "B", "C", "D"]);
    expect(labels(ring.visibleRows(-0.5))).toEqual(["A", "B", "C", "D"]);
  });

  it("retains rows below the newest viewport after upward scrolling", () => {
    const ring = new RenderedLineRing(3, 3);
    ring.reset(rows("B", "C", "D"));

    expect(ring.sync(rows("A", "B", "C"), -1)).toEqual({ reset: false, retainedDelta: -1 });
    expect(labels(ring.visibleRows(1))).toEqual(["B", "C", "D", null]);
  });

  it("overwrites overlapping historical rows with the newest flushed decoration state", () => {
    const ring = new RenderedLineRing(3, 3);
    const oldRows = rows("A", "B", "C");
    oldRows[1] = {
      cells: [{ text: "B-old-cursorline", highlightId: 99, continuation: false }],
      wrap: false,
    };
    ring.reset(oldRows);

    ring.sync(rows("B-current", "C-current", "D-current"), 1);

    expect(ring.row(0)?.cells[0]).toMatchObject({ text: "B-current", highlightId: 0 });
    expect(ring.row(-1)?.cells[0]?.text).toBe("A");
  });

  it("retains immutable row identities when a redraw leaves their pixels unchanged", () => {
    const ring = new RenderedLineRing(3, 3);
    ring.reset(rows("A", "B", "C"));
    const retained = ring.row(1);

    ring.sync(rows("A", "B", "C"), 0);

    expect(ring.row(1)).toBe(retained);
  });

  it("replaces a row identity when a redraw changes only its highlight", () => {
    const ring = new RenderedLineRing(1, 2);
    ring.reset(rows("A"));
    const prior = ring.row(0);
    const changed = rows("A");
    changed[0] = {
      cells: [{ text: "A", highlightId: 42, continuation: false }],
      wrap: false,
    };

    ring.sync(changed, 0);

    expect(ring.row(0)).not.toBe(prior);
    expect(ring.row(0)?.cells[0]?.highlightId).toBe(42);
  });

  it("preserves multiple sync points while input outruns the animation", () => {
    const ring = new RenderedLineRing(3, 4);
    ring.reset(rows("A", "B", "C"));
    ring.sync(rows("B", "C", "D"), 1);
    ring.sync(rows("C", "D", "E"), 1);

    expect(labels(ring.visibleRows(-2))).toEqual(["A", "B", "C", "D"]);
    expect(labels(ring.visibleRows(-1))).toEqual(["B", "C", "D", "E"]);
    expect(labels(ring.visibleRows(0))).toEqual(["C", "D", "E", null]);
  });

  it("rebases excessive deltas but preserves history across viewport geometry changes", () => {
    const ring = new RenderedLineRing(3, 2);
    ring.reset(rows("A", "B", "C"));

    expect(ring.sync(rows("X", "Y", "Z"), 5)).toEqual({ reset: true, retainedDelta: 0 });
    expect(labels(ring.visibleRows(0))).toEqual(["X", "Y", "Z", null]);
    expect(ring.row(-1)).toBeNull();

    expect(ring.sync(rows("L", "M"), 1, 3)).toEqual({ reset: false, retainedDelta: 1 });
    expect(ring.viewportHeight).toBe(2);
    expect(ring.maximumLag).toBe(3);
    expect(ring.capacity).toBe(8);
    expect(labels(ring.visibleRows(0))).toEqual(["L", "M", null]);
    expect(ring.row(-1)?.cells[0]?.text).toBe("X");
  });
});
