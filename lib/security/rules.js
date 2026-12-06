import { authCandidate } from './auth-policy.js';
import { credentialSpans, located } from './credentials.js';
export const rules = Object.freeze({
  'unverified-auth-edit': {
    title: 'A sensitive change could not be fully checked',
    fix: 'Review the proposed diagnostic or authentication change. Its data flow could not be established within the local source analysis limit.',
  },
  'predictable-token': {
    title: 'Predictable value used for an authentication token',
    fix: 'Generate the entire token or one-time code with the platform’s cryptographically secure random generator.',
  },
  'password-digest': {
    title: 'Fast digest used to verify passwords',
    fix: 'Use a maintained password-hashing library such as Argon2id or scrypt with a per-password salt. Preserve a migration path for existing accounts.',
  },
  'credential-log': {
    title: 'Credential value written to diagnostic output',
    fix: 'Log the event and a non-sensitive identifier. Omit the credential value from the log and its structured fields.',
  },
  'classified-record': {
    title: 'Possibly private business record identifier',
    fix: 'Use a sample identifier, or confirm this record identifier belongs in shared project source.',
  },
  'personal-data-log': {
    title: 'Personal contact data written to diagnostic output',
    fix: 'Use a non-sensitive request or customer ID in diagnostics, or remove the contact field before logging.',
  },
  'request-credential': {
    title: 'Private authentication information in text',
    fix: 'Remove the literal credential from the request, cookie or connection details before sharing it.',
  },
  'personal-data-record': {
    title: 'Private contact information in a data record',
    fix: 'Use a synthetic address or a non-sensitive identifier in material shared with the assistant.',
  },
  'declared-private': {
    title: 'Source marked private by this project',
    fix: 'Keep the protected value in private configuration and use a reference when sharing source.',
  },
  'privacy-limit': {
    title: 'Source exceeds the bounded privacy inspection',
    fix: 'Split the material or remove private fields before sharing it.',
  },
  'tracked-config': {
    title: 'Git tracks a private configuration path',
    fix: 'Check whether this file belongs in version control. Keep local credentials outside Git and rotate any that were published.',
  },
  'key-restrictions': {
    title: 'Review API key restrictions',
    fix: 'Check that this key is restricted to the intended application and APIs in the provider console. Browser configuration can use a restricted key.',
  },
  'service-key': {
    title: 'Service credential in source',
    fix: 'Load the credential from private configuration. If this value was shared, rotate it with the issuing service.',
  },
  'assigned-secret': {
    title: 'Possible hardcoded credential',
    fix: 'Check whether this value grants access. Use an environment variable or a secret store for real credentials.',
  },
  'private-value-copy': {
    title: 'Private data would become visible in project source',
    fix: 'Keep the private value under its original protection or use a public placeholder. Delete the data along with its declaration when it is no longer needed.',
  },
  'privacy-inspection-limit': {
    title: 'Private data review reached its limit',
    fix: 'Use a narrower selection or review this edit before it is saved.',
  },
  'private-key': {
    title: 'Private key material in source',
    fix: 'Keep the private key outside the codebase. Replace a key that has already been shared.',
  },
  'connection-password': {
    title: 'Password inside a connection address',
    fix: 'Supply the database or service password through private runtime configuration.',
  },
  'tls-verification': {
    title: 'Connection identity checks disabled',
    fix: 'Enable certificate verification and configure the trusted certificate authority.',
  },
  'html-input': {
    title: 'Outside input reaches HTML rendering',
    fix: 'Render the value as text, or sanitize it for the intended HTML context.',
  },
  'sql-input': {
    title: 'Outside input becomes part of a database query',
    fix: 'Use the database driver’s parameter binding and pass the value separately from the query.',
  },
});
export function basicFindings(file, text) {
  return located(text, credentialSpans(text));
}
export function flowCandidate(file, text) {
  if (text.length > 256 * 1024) return false;
  if (authCandidate(file, text)) return true;
  if (/\.pyw?$/i.test(file))
    return (
      /\b(?:verify|execute|executemany)\b/.test(text) && /\b(?:request|req|httpx|requests)\b/.test(text)
    );
  return (
    /\.[cm]?[jt]sx?$/i.test(file) &&
    (/rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED/.test(text) ||
      (/\b(?:innerHTML|outerHTML|insertAdjacentHTML|query|execute|prepare)\b/.test(text) &&
        /\b(?:query|params|body|location|searchParams|URLSearchParams|FormData|\.value)\b/.test(text)))
  );
}
