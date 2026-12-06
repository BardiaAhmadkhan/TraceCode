import assert from 'node:assert/strict';

export async function reviewPresentation(page) {
  const actual = await page.evaluate(async () => {
    const { interactionInspector } = await import('/studio/interaction-inspector.js');
    const { recordedTimings, evidenceGroups } = await import('/studio/evidence-navigation.js');
    const { historyReport } = await import('/studio/history-report.js');
    const make = (id, ns) => ({
      spanId: String(id),
      start: String(1700000000000000000n + BigInt(ns)),
      end: String(1700000000000000000n + BigInt(ns)),
      service: 'preview',
      clockId: 'window',
      layer: 'ui',
      name: 'Entered operation' + id,
      source: { file: 'src/actions.js', line: 4 },
    });
    const spans = Array.from({ length: 11 }, (_, i) => make(i, i === 10 ? 3000000000 : i * 220));
    spans[6].status = 'error';
    const chart = recordedTimings(spans, () => {});
    const groups = evidenceGroups(spans);
    groups[0].selected = '9';
    const panel = document.createElement('div');
    panel.append(
      ...interactionInspector({
        id: 'archived',
        title: 'Click Save receipt',
        spans,
        groups,
        history: ['recent', 'prior'],
        names: new Map(),
        expanded: new Set(),
        details: new Map(),
        workbench: location.origin,
        onClose() {},
        onTrace() {},
        onSource() {},
        onInspect() {},
        onRetry() {},
      }),
    );
    const visible = () => panel.querySelectorAll('[data-operation-detail]').length;
    const initial = visible();
    panel.querySelector('.stage-more').click();
    const expanded = visible();
    panel.querySelector('.stage-more').click();
    const source = panel.querySelector('.operation-excerpt');
    const report = historyReport(
      {
        summary: [
          'Saved **the result**.',
          'See [the saved file](</tmp/tracecode-sessions-abcd/63a1c145-3a9f-4e19-9733-24825104ae19/client/ui/plan (new).js:3>), [another file](ui/missing.js:2), [a public guide](https://example.org/guide), or [a local note](</tmp/unrelated/note.txt:3>).',
        ].join('\n\n'),
      },
      () => {},
    );
    report.enable([{ file: 'ui/plan (new).js', offset: 80 }]);
    return {
      scale: chart.dataset.scale,
      range: chart.querySelector('.timings-head > span').textContent,
      positions: [...chart.querySelectorAll('.timing-bar')].map((b) =>
        parseFloat(b.style.getPropertyValue('--begin')),
      ),
      timingError: !!chart.querySelector('.timing-failed'),
      last: chart.querySelector('.timing-jump:last-of-type .timing-value').textContent,
      initial,
      expanded,
      collapsed: visible(),
      selectedVisible: !!panel.querySelector('[data-operation-detail="9"]'),
      fallback: source.textContent,
      archived: panel.querySelector('select').selectedOptions[0].textContent,
      links: [...report.section.querySelectorAll('a')].map((a) => a.href),
      citations: [...report.section.querySelectorAll('.report-file-link')].map((n) => n.textContent),
      prose: report.section.textContent,
    };
  });
  assert.equal(actual.scale, 'order');
  assert.equal(actual.range, '3 s');
  assert.equal(actual.last, '+3 s');
  assert.equal(actual.timingError, true);
  assert.equal(new Set(actual.positions).size, 4);
  assert.equal(actual.initial, 7);
  assert.equal(actual.expanded, 11);
  assert.equal(actual.collapsed, 7);
  assert.equal(actual.selectedVisible, true);
  assert.match(actual.fallback, /Source excerpt unavailable/);
  assert.match(actual.archived, /Save receipt/);
  assert.deepEqual(actual.links, ['https://example.org/guide']);
  assert.deepEqual(actual.citations, ['the saved file']);
  assert.doesNotMatch(actual.prose, /tracecode-sessions|\/tmp\/|\*\*/);
}
