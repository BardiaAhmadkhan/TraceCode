import { actionTree, workflowRoots } from '../coding/action-tree.js';
import { randomUUID } from 'node:crypto';
import { InputError } from '../otlp.js';
export const workflowLimit = 64;
export class WorkflowRecorder {
  begin(id) {
    if (
      id != null &&
      (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
    )
      throw new InputError('Invalid recording identity.');
    if (id && this.active?.id === id) return this.state();
    if (id && (this.last?.id === id || this.archive?.get(id)))
      throw new InputError('This recording was already finished. Open it in Recorded workflows.', 409);
    if (this.active) throw new InputError('Finish or cancel the current recording first.', 409);
    this.active = { id: id ?? randomUUID(), started: Date.now(), steps: new Map(), overflow: false };
    return this.state();
  }
  observe(span) {
    const a = this.active;
    if (!a || span.parentSpanId || !span.attributes || !Array.isArray(span.attributes)) return;
    const attributes = Object.fromEntries(
      span.attributes.filter((v) => v?.key).map((v) => [v.key, v.value?.stringValue]),
    );
    if (
      attributes['tracecode.workflow.id'] !== a.id ||
      attributes['tracecode.layer'] !== 'ui' ||
      !/^[a-f0-9]{32}$/.test(span.traceId) ||
      a.steps.has(span.traceId)
    )
      return;
    const start = String(span.startTimeUnixNano);
    if (!/^[0-9]{1,20}$/.test(start)) return;
    if (a.steps.size >= workflowLimit) {
      a.overflow = true;
      const last = this.state().steps.at(-1);
      if (
        start.length > last.start.length ||
        (start.length === last.start.length && start >= last.start)
      )
        return;
      a.steps.delete(last.traceId);
    }
    const label = String(attributes['tracecode.workflow.step'] || span.name)
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .slice(0, 100);
    a.steps.set(span.traceId, { traceId: span.traceId, label, start });
  }
  state() {
    const a = this.active;
    if (!a) return null;
    return {
      id: a.id,
      overflow: a.overflow,
      steps: [...a.steps.values()].sort(
        (a, b) => a.start.length - b.start.length || a.start.localeCompare(b.start),
      ),
    };
  }
  static review(saved, readTrace, files, explore) {
    const steps = saved.steps.map((original) => {
      const step = { ...original };
      if (!readTrace) return step;
      let trace;
      try {
        trace = readTrace(step.traceId);
      } catch (e) {
        if (e.status !== 404 && !/not found|not retained|unknown trace|no longer/i.test(e.message))
          throw e;
      }
      const roots = trace ? workflowRoots(trace, saved.id) : [];
      if (roots.length !== 1)
        return {
          ...step,
          available: false,
          operations: 0,
          layers: [],
          files: [],
          ...(roots.length > 1 && { ambiguous: true }),
        };
      const [root] = roots;
      if (
        typeof step.start === 'string' &&
        String(root.start).padStart(20, '0') !== step.start.padStart(20, '0')
      )
        return { ...step, available: false, operations: 0, layers: [], files: [] };
      const tree = actionTree(trace, explore),
        ids = tree.subtree(root);
      const spans = trace.spans.filter((s) => ids.has(s.spanId));
      step.rootSpanId = root.spanId;
      step.operations = spans.length;
      if (trace.spans.length > spans.length) step.outside = trace.spans.length - spans.length;
      const counts = new Map();
      for (const span of spans) counts.set(span.layer, (counts.get(span.layer) ?? 0) + 1);
      step.layers = [...counts.keys()];
      step.layerCounts = Object.fromEntries(counts);
      step.files = [
        ...new Set(
          spans
            .filter(
              (s) =>
                s.source?.captureHash &&
                ['runtime-hash', 'map-content', 'workspace-at-ingest'].includes(
                  s.source.verification,
                ) &&
                (!files || files.get(s.source.file)?.hash === s.source.captureHash),
            )
            .map((s) => s.source.file),
        ),
      ];
      return step;
    });
    const retained = steps.filter((s) => s.available !== false).map((s) => s.traceId);
    const incomplete = !!saved.incomplete || retained.length !== steps.length;
    return {
      ...saved,
      steps,
      incomplete,
      selection: { ...saved.selection, traceIds: retained, ...(incomplete && { incomplete: true }) },
    };
  }
  end(id, cancel = false, readTrace, incomplete = false) {
    if (!this.active || this.active.id !== id) {
      const saved = this.last?.id === id ? this.last : this.archive?.get(id);
      if (saved) {
        if (saved.cancelled || cancel) return { cancelled: true };
        return WorkflowRecorder.review(saved, readTrace, undefined, this.explore);
      }
      throw new InputError('This workflow recording is no longer active.', 409);
    }
    if (cancel) {
      this.active = null;
      this.last = { id, cancelled: true };
      return { cancelled: true };
    }
    const summary = this.state();
    if (!summary.steps.length)
      throw new InputError('Use a control in the preview before finishing the recording.', 409);
    const result = {
      ...summary,
      incomplete,
      selection: {
        kind: 'workflow',
        id,
        traceIds: summary.steps.map((s) => s.traceId),
        ...(summary.overflow && { limited: true }),
        ...(incomplete && { incomplete: true }),
      },
    };
    this.archive?.save(result);
    this.last = result;
    this.active = null;
    return WorkflowRecorder.review(result, readTrace, undefined, this.explore);
  }
}
