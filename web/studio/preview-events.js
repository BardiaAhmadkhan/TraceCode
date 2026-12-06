// A project can forbid all browser network requests. Its embedded preview sends only
// measured span events to its owning Studio frame, which writes the local trace archive.
export function createPreviewEvents({ current, submit, notice, gap }) {
  const batches = new Map();
  async function drain(batch) {
    if (batch.busy) return;
    batch.busy = true;
    try {
      while (batch.spans.length) {
        const part = batch.spans.splice(0, 32),
          ack = part.filter((s) => !s.parentSpanId).map((s) => s.traceId);
        try {
          const body = { project: batch.project, run: batch.run, spans: part };
          let saved;
          try {
            saved = await submit('preview-events', body);
          } catch (e) {
            if (current().run !== batch.run) throw e;
            saved = await submit('preview-events', body);
          }
          if (!saved.saved) gap();
        } catch (e) {
          if (current().run === batch.run) {
            gap();
            notice(e.message);
          }
          continue;
        }
        if (current().run === batch.run && ack.length)
          batch.frame.contentWindow?.postMessage(
            { type: 'tracecode.span-receipt', ids: ack },
            batch.origin,
          );
      }
    } finally {
      batches.delete(batch.run);
      batch.finish();
    }
  }
  function receive(e) {
    const { project, run, origin, frame } = current(),
      m = e.data;
    if (!frame || e.source !== frame.contentWindow || origin !== e.origin || !project || !run)
      return false;
    if (m?.type === 'tracecode.workflow-document') {
      frame.contentWindow.postMessage({ type: 'tracecode.studio-ready' }, origin);
      return false;
    }
    if (m?.type !== 'tracecode.preview-span') return false;
    if (
      !m.span ||
      typeof m.span.name !== 'string' ||
      m.span.name.length > 240 ||
      !Array.isArray(m.span.attributes) ||
      m.span.attributes.length > 16
    )
      return true;
    let batch = batches.get(run);
    if (!batch) {
      batch = { project, run, origin, frame, spans: [], busy: false };
      batch.flushed = new Promise((resolve) => {
        batch.finish = resolve;
      });
      batches.set(run, batch);
      setTimeout(() => void drain(batch), 0);
    }
    if (batch.spans.length < 1600) batch.spans.push(m.span);
    else {
      gap();
      notice('The preview produced more events than could be saved. Record a shorter workflow.');
    }
    return true;
  }
  receive.flush = (run) => batches.get(run)?.flushed;
  return receive;
}
