import type { RendererFrameStats } from "./renderer";

const MAXIMUM_SAMPLES = 240;

export interface FramePerformanceSample {
  readonly animationFrameLatencyMs: number | null;
  readonly animationFrameIntervalMs: number | null;
  readonly eventCount: number;
  readonly historySyncMs: number;
  readonly redrawMs: number;
  readonly render: RendererFrameStats;
  readonly renderMs: number;
  readonly timestamp: number;
}

export interface MetricSummary {
  readonly maximum: number;
  readonly median: number;
  readonly p95: number;
}

export interface FramePerformanceSnapshot {
  readonly samples: readonly FramePerformanceSample[];
  readonly summary: {
    readonly animationFrameIntervalMs: MetricSummary;
    readonly animationFrameLatencyMs: MetricSummary;
    readonly historySyncMs: MetricSummary;
    readonly redrawMs: MetricSummary;
    readonly renderMs: MetricSummary;
  };
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) {
    return 0;
  }
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.min(ordered.length - 1, Math.floor((ordered.length - 1) * ratio))] ?? 0;
}

function summarize(values: readonly number[]): MetricSummary {
  return {
    maximum: Math.max(0, ...values),
    median: percentile(values, 0.5),
    p95: percentile(values, 0.95),
  };
}

/** Collects bounded opt-in timings without adding clocks or allocations to normal rendering. */
export class FramePerformanceMonitor {
  private readonly samples: FramePerformanceSample[] = [];
  private lastAnimationTimestamp: number | null = null;
  private pendingAnimationStartedAt: number | null = null;
  private animationFrameIntervalMs: number | null = null;
  private pendingEventCount = 0;
  private pendingHistorySyncMs = 0;
  private pendingRedrawMs = 0;

  public constructor(
    public readonly enabled: boolean,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  public start(): number {
    return this.enabled ? this.clock() : 0;
  }

  public elapsed(startedAt: number): number {
    return this.enabled ? Math.max(0, this.clock() - startedAt) : 0;
  }

  public recordAnimationFrame(timestamp: number): void {
    if (!this.enabled) {
      return;
    }
    if (this.lastAnimationTimestamp !== null) {
      this.animationFrameIntervalMs = Math.max(0, timestamp - this.lastAnimationTimestamp);
    }
    this.lastAnimationTimestamp = timestamp;
    this.pendingAnimationStartedAt = this.clock();
  }

  public recordRedraw(redrawMs: number, historySyncMs: number, eventCount: number): void {
    if (!this.enabled) {
      return;
    }
    this.pendingRedrawMs += redrawMs;
    this.pendingHistorySyncMs += historySyncMs;
    this.pendingEventCount += eventCount;
  }

  public recordRender(renderMs: number, render: RendererFrameStats): void {
    if (!this.enabled) {
      return;
    }
    this.samples.push({
      animationFrameLatencyMs:
        this.pendingAnimationStartedAt === null
          ? null
          : Math.max(0, this.clock() - this.pendingAnimationStartedAt),
      animationFrameIntervalMs: this.animationFrameIntervalMs,
      eventCount: this.pendingEventCount,
      historySyncMs: this.pendingHistorySyncMs,
      redrawMs: this.pendingRedrawMs,
      render,
      renderMs,
      timestamp: this.clock(),
    });
    if (this.samples.length > MAXIMUM_SAMPLES) {
      this.samples.splice(0, this.samples.length - MAXIMUM_SAMPLES);
    }
    this.pendingEventCount = 0;
    this.pendingHistorySyncMs = 0;
    this.pendingRedrawMs = 0;
    this.pendingAnimationStartedAt = null;
  }

  public reset(): void {
    this.samples.length = 0;
    this.lastAnimationTimestamp = null;
    this.pendingAnimationStartedAt = null;
    this.animationFrameIntervalMs = null;
    this.pendingEventCount = 0;
    this.pendingHistorySyncMs = 0;
    this.pendingRedrawMs = 0;
  }

  public snapshot(): FramePerformanceSnapshot {
    const samples = this.samples.map((sample) => ({ ...sample, render: { ...sample.render } }));
    return {
      samples,
      summary: {
        animationFrameLatencyMs: summarize(
          samples.flatMap((sample) =>
            sample.animationFrameLatencyMs === null ? [] : [sample.animationFrameLatencyMs],
          ),
        ),
        animationFrameIntervalMs: summarize(
          samples.flatMap((sample) =>
            sample.animationFrameIntervalMs === null ? [] : [sample.animationFrameIntervalMs],
          ),
        ),
        historySyncMs: summarize(samples.map((sample) => sample.historySyncMs)),
        redrawMs: summarize(samples.map((sample) => sample.redrawMs)),
        renderMs: summarize(samples.map((sample) => sample.renderMs)),
      },
    };
  }
}
