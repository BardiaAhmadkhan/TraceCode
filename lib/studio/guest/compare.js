(() => {
  const origin = location.ancestorOrigins?.[0];
  let token,
    observer,
    frame = 0,
    skip = 0;
  function send(type, more) {
    if (token) parent.postMessage({ type, token, ...more }, origin);
  }
  function measure() {
    frame = 0;
    const d = document.scrollingElement || document.documentElement;
    send('tracecode.compare-size', {
      width: d.scrollWidth,
      gutter: Math.max(0, innerWidth - document.documentElement.clientWidth),
      height: d.scrollHeight,
      overflow: d.scrollWidth > innerWidth + 2,
    });
  }
  function reportPosition() {
    const d = document.scrollingElement || document.documentElement;
    send('tracecode.compare-scroll', {
      ratio: scrollY / Math.max(1, d.scrollHeight - innerHeight),
      offset: scrollY,
    });
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(measure);
  }
  window.addEventListener('message', (e) => {
    if (
      parent === window ||
      e.source !== parent ||
      e.origin !== origin ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
    )
      return;
    const m = e.data;
    if (m?.type === 'tracecode.compare-subscribe' && /^[0-9a-f-]{36}$/.test(m.token)) {
      token = m.token;
      observer?.disconnect();
      observer = new ResizeObserver(schedule);
      observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
      measure();
    } else if (m?.type === 'tracecode.compare-read-position' && m.token === token && token) {
      requestAnimationFrame(reportPosition);
    } else if (
      m?.type === 'tracecode.compare-position' &&
      m.token === token &&
      Number.isFinite(m.ratio)
    ) {
      const d = document.scrollingElement || document.documentElement;
      skip = performance.now() + 100;
      window.scrollTo({
        top: Number.isFinite(m.offset)
          ? Math.max(0, m.offset)
          : (d.scrollHeight - innerHeight) * Math.max(0, Math.min(1, m.ratio)),
        behavior: 'instant',
      });
    }
  });
  window.addEventListener(
    'scroll',
    () => {
      if (!token || performance.now() < skip) return;
      reportPosition();
    },
    { passive: true },
  );
  window.addEventListener('pagehide', () => {
    observer?.disconnect();
    cancelAnimationFrame(frame);
  });
})();
