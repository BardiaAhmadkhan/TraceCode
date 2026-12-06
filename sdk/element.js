export function inspectElement(element) {
  if (!element || typeof element.closest !== 'function') return null;
  const owner = element.closest('[data-tracecode-file]');
  const feature = element.closest('[data-tracecode-feature]')?.dataset.tracecodeFeature;
  if (!owner && !feature) return null;
  const d = owner?.dataset;
  return {
    feature,
    source: d
      ? {
          file: d.tracecodeFile,
          line: Number(d.tracecodeLine) || undefined,
          column: Number(d.tracecodeColumn) || undefined,
          symbol: d.tracecodeSymbol,
          sha256: d.tracecodeHash,
        }
      : undefined,
  };
}

export function inspectEvent(event) {
  const path = event.composedPath?.() ?? [];
  let source, feature;
  for (const element of path.length ? path : [event.target]) {
    const found = inspectElement(element);
    source ??= found?.source;
    feature ??= found?.feature;
    if (source && feature) break;
  }
  return source || feature ? { source, feature } : null;
}

export function enableInspection(onInspect, target = document) {
  const listen = (event) => {
    if (event.composedPath?.().some((node) => node?.hasAttribute?.('data-tracecode-widget'))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    onInspect(inspectEvent(event));
  };
  target.addEventListener('click', listen, true);
  return () => target.removeEventListener('click', listen, true);
}
