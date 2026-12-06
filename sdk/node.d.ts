import type { ExportOptions, ExportStats, Operation, RunContext, SpanSpec } from './types.js';
export type { ExportOptions, RunContext, SourceLocation, SpanSpec } from './types.js';
export function createNodeTracer(options: ExportOptions & { root?: string }): {
  span<T>(spec: SpanSpec, operation: Operation<RunContext, T>): Promise<T>;
  incoming<T>(
    traceparent: string | undefined,
    spec: SpanSpec,
    operation: Operation<RunContext, T>,
  ): Promise<T>;
  fetch(input: RequestInfo | URL, init?: RequestInit, spec?: Partial<SpanSpec>): Promise<Response>;
  traceparent(): string | undefined;
  flush(): Promise<ExportStats>;
};
