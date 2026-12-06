import type {
  ExportOptions,
  ExportStats,
  Operation,
  RunContext,
  SourceLocation,
  SpanSpec,
} from './types.js';
export type { ExportOptions, SourceLocation, SpanSpec } from './types.js';
export interface BrowserContext extends RunContext {
  span<T>(spec: SpanSpec, operation: Operation<BrowserContext, T>): Promise<T>;
  fetch(input: RequestInfo | URL, init?: RequestInit, spec?: Partial<SpanSpec>): Promise<Response>;
}
export interface ElementInfo {
  feature?: string;
  source?: SourceLocation;
}
export function mountInspector(options?: { workbench?: string; nonce?: string }): () => void;
export function inspectElement(element: Element | null): ElementInfo | null;
export function enableInspection(
  handler: (info: ElementInfo | null) => void,
  target?: Document | Element,
): () => void;
export function createBrowserTracer(options: ExportOptions): {
  interaction<T>(event: Event, spec: SpanSpec, operation: Operation<BrowserContext, T>): Promise<T>;
  flush(): Promise<ExportStats>;
};
