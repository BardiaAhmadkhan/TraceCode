export interface SourceLocation {
  file: string;
  line?: number;
  column?: number;
  symbol?: string;
  sha256?: string;
  generated?: boolean;
}
export type Layer =
  'ui' | 'http' | 'server' | 'middleware' | 'database' | 'external' | 'internal' | 'messaging';
export interface SpanSpec {
  name: string;
  kind?: 'internal' | 'server' | 'client' | 'producer' | 'consumer';
  layer?: Layer;
  feature?: string;
  source?: SourceLocation;
  attributes?: Record<string, string | number | boolean>;
  links?: ReadonlyArray<{ traceId: string; spanId: string }>;
}
export interface ExportOptions {
  service: string;
  endpoint: string;
  version?: string;
  propagateTo?: string[];
  onExportError?(error: Error): void;
}
export interface RunContext {
  traceId: string;
  spanId: string;
  flags: string;
  fail(): void;
}
export interface ExportStats {
  sent: number;
  dropped: number;
}
export type Operation<C, T> = (context: C) => T | Promise<T>;
