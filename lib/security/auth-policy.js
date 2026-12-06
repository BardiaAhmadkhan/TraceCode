// These cheap gates select parsed source for the local credential checks. No
// diagnostic or hold is based on a word match alone.
const privateValue =
  /(?:password|passwd|passphrase|token|authorization|api[_-]?key|secret|private[_-]?key|otp|one[_-]?time|verification[_-]?code|recovery[_-]?(?:key|code)|reset[_-]?(?:key|code)|mfa[_-]?code|two[_-]?factor|login[_-]?code|cookie|e[_-]?mail|\b(?:headers?|cookies?|session|customer|contact|patient|employee|recipient|request|ctx|context|profile|member|user)\b)/i;
const tokenPurpose =
  /(?:password[_-]?reset|reset|recovery|csrf|xsrf|access|refresh|session|bearer|auth|magic[_-]?link|invite|invitation|verification|mfa|two[_-]?factor|login)[_-]?(?:token|code|key)|otp|one[_-]?time[_-]?(?:password|code|token|pin)/i;
const supported = /\.(?:[cm]?[jt]sx?|pyw?)$/i;
export const reviewLimit = 256 * 1024;
export function authCandidate(file, text) {
  return text.length <= reviewLimit && supported.test(file) && authSyntax(file, text);
}
function authSyntax(file, text) {
  const py = /\.pyw?$/i.test(file);
  if (
    (py
      ? /\b(?:logging|logger|log|print|stdout|stderr)\b/i
      : /\b(?:console|log|logger|stdout|stderr)\b/i
    ).test(text) &&
    privateValue.test(text)
  )
    return true;
  if (
    (py ? /\bhashlib\b/ : /\b(?:createHash|subtle)\b/).test(text) &&
    /pass(?:word|wd|phrase)/i.test(text)
  )
    return true;
  const generator = py
    ? /\b(?:random|time|uuid1)\b/.test(text)
    : /\brandom\b/.test(text) || (/\bDate\b/.test(text) && /\b(?:now|getTime|valueOf)\b/.test(text));
  return generator && tokenPurpose.test(text);
}
// If a complete syntax tree is unavailable, look for a changed executable
// line carrying a private-data or diagnostic operation in a bounded local window.
// Existing findings in a distant function cannot interrupt an unrelated edit.
export function incompleteAuthFinding(file, before, after) {
  if (!supported.test(file) || before === after || !authSyntax(file, after)) return null;
  const lines = (t) => t.split(/\r\n|[\n\r\u2028\u2029]/);
  const old = lines(before),
    next = lines(after);
  let left = 0,
    back = 0;
  while (left < old.length && left < next.length && old[left] === next[left]) left++;
  while (
    back < old.length - left &&
    back < next.length - left &&
    old[old.length - back - 1] === next[next.length - back - 1]
  )
    back++;
  const end = next.length - back,
    oldEnd = old.length - back;
  const finding = (line) => ({
    rule: 'unverified-auth-edit',
    confidence: 'review',
    reason: 'analysis-limit',
    line,
  });
  const sourceCue =
    /\b(?:console|log|logger|logging|print|stderr|stdout|hashlib|createHash|subtle|random|Date|time|uuid1)\b/i;
  let inspected = 0;
  for (let i = left; i < end; i++) {
    const row = next[i].trim();
    if (!row || /^(?:\/\/|#|\/\*|\*|\*\/)/.test(row)) continue;
    const prior = oldEnd - left === end - left ? old[i].trim() : '';
    if (row === prior) continue;
    if (!sourceCue.test(row) && !privateValue.test(row) && !tokenPurpose.test(row)) continue;
    if (authSyntax(file, row)) return finding(i + 1);
    if (++inspected > 128) return finding(i + 1);
    const window = next
      .slice(Math.max(0, i - 2), i + 3)
      .filter((v) => !/^\s*(?:\/\/|#|\/\*|\*)/.test(v))
      .join('\n');
    if (authSyntax(file, window)) return finding(i + 1);
  }
  return null;
}
const authRules = new Set([
  'predictable-token',
  'password-digest',
  'credential-log',
  'personal-data-log',
]);
export const confirmedAuth = (row) => authRules.has(row.rule) && row.confidence === 'confirmed';
// Only a new finding with source-to-sink evidence can interrupt an edit.
export function proposalRisk(row) {
  if (confirmedAuth(row)) return 2;
  if (row.rule === 'unverified-auth-edit') return 1;
  if (!authRules.has(row.rule) || row.confidence !== 'review') return 0;
  return ['conditional', 'bulk-record', 'logging-callback', 'stdout', 'partial'].includes(row.reason)
    ? 1
    : 0;
}
export function publicFinding(row) {
  const { evidenceId, bindingModules, ...publicRow } = row;
  return publicRow;
}
