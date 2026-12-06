'use strict';

const nativeMethods = new Set([
  'clients',
  'preference',
  'status',
  'select',
  'checkout',
  'file',
  'save',
  'diff',
  'login',
  'start',
  'attach',
  'input',
  'resize',
  'end',
  'copyPrompt',
  'activate',
]);

function workspaceAddress(message) {
  if (typeof message?.origin !== 'string' || !/^[a-f0-9]{64}$/.test(message.key)) return null;
  let url;
  try {
    url = new URL(message.origin);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    return null;
  return { origin: url.origin, studio: url.origin + '/studio', key: message.key };
}
function trustedDocument(url, address) {
  if (!address || typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return (
      u.origin === address.origin && u.pathname === '/studio' && !u.username && !u.password && !u.search
    );
  } catch {
    return false;
  }
}
function requestHeaders(details, windowId, address, mainFrame, opening = false) {
  const headers = { ...details.requestHeaders };
  for (const name of Object.keys(headers))
    if (name.toLowerCase() === 'x-tracecode-desktop') delete headers[name];
  // An installed project is a different, untrusted frame even when it requests a Studio URL.
  const initial =
    opening &&
    details.resourceType === 'mainFrame' &&
    details.method === 'GET' &&
    details.url === address?.studio;
  const fromStudio =
    details.frame && details.frame === mainFrame && trustedDocument(mainFrame?.url, address);
  if (
    address &&
    details.webContentsId === windowId &&
    (initial || fromStudio) &&
    new URL(details.url).origin === address.origin
  )
    headers['X-TraceCode-Desktop'] = address.key;
  return headers;
}
function validMessage(value) {
  if (
    !value ||
    !Number.isSafeInteger(value.id) ||
    value.id <= 0 ||
    value.id >= 2147483647 ||
    !nativeMethods.has(value.method) ||
    !value.args ||
    typeof value.args !== 'object' ||
    Array.isArray(value.args)
  )
    return false;
  try {
    return Buffer.byteLength(JSON.stringify(value)) <= 19 * 1024 * 1024;
  } catch {
    return false;
  }
}
module.exports = { workspaceAddress, trustedDocument, requestHeaders, validMessage };
