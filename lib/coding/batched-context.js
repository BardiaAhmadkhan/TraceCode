// Interleave results from independent questions before coalescing overlapping
// source. No one question can fill the evidence allowance before the next is considered.
export function combineContext(lists) {
  const selected = [];
  for (let rank = 0; rank < 5; rank++)
    for (const [q, list] of lists.entries()) {
      const h = list[rank];
      if (!h) continue;
      const first = h.first ?? Math.max(1, h.line - 3),
        last = h.last ? Math.min(first + 24, h.last) : first + 8;
      const same = selected.find(
        (s) =>
          s.file === h.file &&
          s.hash === h.hash &&
          Math.max(s.first, first) <= Math.min(s.last, last) &&
          Math.max(s.last, last) - Math.min(s.first, first) < 25,
      );
      if (same) {
        same.first = Math.min(same.first, first);
        same.last = Math.max(same.last, last);
        if (!same.questions.includes(q + 1)) same.questions.push(q + 1);
      } else if (selected.length < 6) selected.push({ ...h, first, last, questions: [q + 1] });
    }
  return selected;
}
