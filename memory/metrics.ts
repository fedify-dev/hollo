import { setTimeout as delay } from "node:timers/promises";
import { getHeapSpaceStatistics, getHeapStatistics } from "node:v8";

export interface MemorySample {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  totalHeapSize: number;
  usedHeapSize: number;
  totalAvailableSize: number;
  mallocedMemory: number;
  peakMallocedMemory: number;
  heapSpaceUsed: Record<string, number>;
}

async function collectGarbage(): Promise<void> {
  if (global.gc == null) {
    throw new Error("Memory measurements require --expose-gc");
  }

  for (let i = 0; i < 3; i += 1) {
    global.gc();
    await delay(50);
  }
}

export async function sampleMemory(): Promise<MemorySample> {
  await collectGarbage();

  const usage = process.memoryUsage();
  const heap = getHeapStatistics();
  const heapSpaceUsed = Object.fromEntries(
    getHeapSpaceStatistics().map((space) => [
      space.space_name,
      space.space_used_size,
    ]),
  );

  return {
    rss: usage.rss,
    heapTotal: usage.heapTotal,
    heapUsed: usage.heapUsed,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
    totalHeapSize: heap.total_heap_size,
    usedHeapSize: heap.used_heap_size,
    totalAvailableSize: heap.total_available_size,
    mallocedMemory: heap.malloced_memory,
    peakMallocedMemory: heap.peak_malloced_memory,
    heapSpaceUsed,
  };
}

type Metrics = Omit<MemorySample, "heapSpaceUsed">;

export interface Sample {
  label: string;
  memory: MemorySample;
}

export function metricMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[middle - 1] + sorted[middle]) / 2)
    : sorted[middle];
}

export function medianSample(samples: MemorySample[]) {
  // V8 can expose different spaces across runs. Group by name, not index.
  const spaces = new Map<string, number[]>();
  for (const sample of samples) {
    for (const [name, used] of Object.entries(sample.heapSpaceUsed)) {
      const values = spaces.get(name) ?? [];
      values.push(used);
      spaces.set(name, values);
    }
  }
  return {
    ...median(samples),
    heapSpaceUsed: Object.fromEntries(
      Array.from(spaces, ([name, values]) => [name, metricMedian(values)]),
    ),
  };
}

export function median(samples: Metrics[]): Metrics {
  return mapMetrics((key) => metricMedian(samples.map((s) => s[key])));
}

export function delta(before: Metrics, after: Metrics): Metrics {
  return mapMetrics((key) => after[key] - before[key]);
}

function mapMetrics(value: (key: keyof Metrics) => number): Metrics {
  return {
    rss: value("rss"),
    heapTotal: value("heapTotal"),
    heapUsed: value("heapUsed"),
    external: value("external"),
    arrayBuffers: value("arrayBuffers"),
    totalHeapSize: value("totalHeapSize"),
    usedHeapSize: value("usedHeapSize"),
    totalAvailableSize: value("totalAvailableSize"),
    mallocedMemory: value("mallocedMemory"),
    peakMallocedMemory: value("peakMallocedMemory"),
  };
}
