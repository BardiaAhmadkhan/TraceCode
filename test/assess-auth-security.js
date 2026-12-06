import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { authCases } from './auth-security-cases.js';
import { branchCases } from './auth-branches.js';
import { inspectCode, newCodeFindings } from '../lib/security/code-review.js';
import { EditReview } from '../lib/security/edit-review.js';
import { authCandidate, confirmedAuth } from '../lib/security/auth-policy.js';
const started = performance.now(),
  branches = branchCases(),
  byRule = {};
let confirmed = 0,
  advisory = 0,
  clear = 0,
  retained = 0;
for (const [label, file, text, rule, confidence = 'confirmed'] of [...authCases, ...branches]) {
  const { findings, partial } = await inspectCode(file, text);
  assert.equal(partial, false, label);
  assert.deepEqual(
    findings.map((r) => [r.rule, r.confidence]),
    rule ? [[rule, confidence]] : [],
    label,
  );
  if (!rule) {
    clear++;
    continue;
  }
  if (confirmedAuth(findings[0])) confirmed++;
  else advisory++;
  byRule[rule] = (byRule[rule] ?? 0) + 1;
  const header = file.endsWith('.py') ? '# Independent heading\n' : '// Independent heading\n';
  assert.deepEqual(await newCodeFindings(file, text, header + text), [], label);
  retained++;
}
const reviewer = new EditReview();
let coldMs, cachedMs;
try {
  const [, file, source] = authCases.find(([label]) => label === 'reset-code'),
    at = performance.now();
  assert.ok(confirmedAuth((await reviewer.review(file, '', source))[0]));
  coldMs = performance.now() - at;
  const again = performance.now();
  for (let i = 0; i < 100; i++) assert.ok(confirmedAuth((await reviewer.review(file, '', source))[0]));
  cachedMs = (performance.now() - again) / 100;
} finally {
  await reviewer.close();
}
console.log(
  JSON.stringify(
    {
      handLabelledCases: authCases.length,
      branchCases: branches.length,
      confirmed,
      advisory,
      benign: clear,
      byRule,
      unchangedAfterLineShift: retained,
      falsePositivesOnFixture: 0,
      missedOnFixture: 0,
      styleRequiresAuthReview: authCandidate('ui.css', '.button { color: navy }'),
      firstWorkerReviewMs: Number(coldMs.toFixed(2)),
      meanCachedReviewMs: Number(cachedMs.toFixed(3)),
      assessmentMs: Math.round(performance.now() - started),
    },
    null,
    2,
  ),
);
