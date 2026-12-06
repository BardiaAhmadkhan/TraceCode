import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserTracer, mountInspector } from 'tracecode-workbench/browser';

const collector = new URLSearchParams(location.search).get('collector') || 'http://127.0.0.1:4319';
const tracer = createBrowserTracer({ service: 'react-fixture', endpoint: collector + '/v1/traces' });
mountInspector({ workbench: collector });

function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button
      data-tracecode-feature="counter.save"
      onClick={async (event) => {
        await tracer.interaction(event.nativeEvent, { name: 'Save counter' }, () =>
          setCount((value) => value + 1),
        );
        await tracer.flush();
      }}
    >
      Save counter · {count}
    </button>
  );
}

createRoot(document.querySelector('#root')!).render(<Counter />);
