import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
function Counter() {
  const [count, setCount] = useState(0);
  async function advance() {
    await Promise.resolve();
    const result = await fetch('/proof.json');
    if (result.ok) setCount((n) => n + 1);
  }
  return (
    <button onClick={advance}>
      <span>Count {count}</span>
    </button>
  );
}
createRoot(document.querySelector('#root')!).render(<Counter />);
