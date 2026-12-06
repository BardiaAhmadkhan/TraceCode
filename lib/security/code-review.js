import { resolveBindings } from './python-bindings.js';
import { proposalRisk, publicFinding, incompleteAuthFinding } from './auth-policy.js';
import { flowCandidate } from './rules.js';
export async function inspectCode(file, text) {
  if (!flowCandidate(file, text)) return { findings: [], partial: false };
  if (/\.pyw?$/i.test(file)) return (await import('./python-flow.js')).pythonFlows(text, file);
  return (await import('./input-flow.js')).inputFlows(file, text);
}
// Match the actual source and sink statements across edits. Inserting unrelated
// lines above an existing finding must not send the same repair request again.
export async function newCodeFindings(file, before, after, bindings = []) {
  const next = await inspectCode(file, after);
  const incomplete = next.partial ? incompleteAuthFinding(file, before, after) : null;
  if (!next.findings.length) return incomplete ? [incomplete] : [];
  const prev = await inspectCode(file, before),
    bag = new Map();
  const lines = (t) => t.split(/\r\n|[\r\n\u2028\u2029]/);
  const oldLines = lines(before),
    newLines = lines(after);
  const key = (r, ls) =>
    r.evidenceId ??
    JSON.stringify([
      r.rule,
      ls[r.line - 1]?.trim(),
      r.sourceLine ? ls[r.sourceLine - 1]?.trim() : null,
    ]);
  // Allocate previously confirmed findings first. A change from a possible path
  // to a direct one receives a new review; formatting and line shifts retain identity.
  const history = (r, ls) => {
    const k = key(r, ls);
    if (!bag.has(k)) bag.set(k, [0, 0, 0]);
    return bag.get(k);
  };
  for (const original of prev.findings) {
    const row = resolveBindings(original, bindings);
    const count = history(row, oldLines);
    count[proposalRisk(row)]++;
  }
  const baselineIncomplete = prev.partial || before.length > 256 * 1024;
  const introduced = next.findings
    .map((r) => resolveBindings(r, bindings))
    .map((row) =>
      row.evidenceId && (next.partial || baselineIncomplete)
        ? { ...row, confidence: 'review', reason: 'partial' }
        : row,
    )
    .sort((a, b) => proposalRisk(b) - proposalRisk(a))
    .filter((row) => {
      const count = history(row, newLines);
      // A lower-risk historical finding must never pay for a new higher-risk flow.
      for (let risk = proposalRisk(row); risk <= 2; risk++) {
        if (count[risk]) {
          count[risk]--;
          return false;
        }
      }
      return true;
    })
    .slice(0, 5)
    .map(publicFinding);
  if (incomplete && !introduced.some((row) => proposalRisk(row) > 0))
    return [incomplete, ...introduced].slice(0, 5);
  return introduced;
}
