// Docker reports health timings in nanoseconds. Wait against monotonic time,
// including the actual probe schedule of the image, rather than a poll count.
export function healthDeadline(check) {
  const ms = (value, fallback) =>
    Number.isFinite(value) && value > 0 ? Math.min(value / 1e6, 300000) : fallback;
  const grace = ms(check?.StartPeriod, 0),
    interval = ms(check?.Interval, 30000),
    timeout = ms(check?.Timeout, 30000);
  const retries = Math.min(10, Math.max(1, Number(check?.Retries) || 3));
  return Math.max(30000, Math.min(300000, grace + (interval + timeout) * retries + 2000));
}
export async function waitForService({
  name,
  condition,
  inspect,
  check,
  signal,
  sleep,
  now = () => performance.now(),
}) {
  const end = now() + (condition === 'service_healthy' ? healthDeadline(check) : 120000);
  let last = 'starting',
    attempt = 0;
  for (;;) {
    signal.throwIfAborted();
    const state = await inspect();
    signal.throwIfAborted();
    if (
      condition === 'service_healthy' &&
      state.Health?.Status === 'healthy' &&
      state.Running !== false
    )
      return;
    if (
      condition === 'service_completed_successfully' &&
      state.Status === 'exited' &&
      state.ExitCode === 0
    )
      return;
    if (state.Status === 'exited' || state.Status === 'dead')
      throw Error(
        'Dependency ' + name + ' stopped before ' + condition + ' (exit ' + state.ExitCode + ').',
      );
    if (condition === 'service_healthy' && !state.Health)
      throw Error('Dependency ' + name + ' requires a health check in its image.');
    last = state.Health?.Status ?? state.Status ?? last;
    const remaining = end - now();
    if (remaining <= 0)
      throw Error(
        'Dependency ' + name + ' did not reach ' + condition + '. Last observed state: ' + last + '.',
      );
    await sleep(Math.min(remaining, attempt++ < 8 ? 300 : 1000), signal);
  }
}

export function stoppedServiceMessage(service, port, state, diagnostic = '') {
  if (!state || !['created', 'exited', 'dead'].includes(state.Status)) return;
  const exit = Number.isInteger(state.ExitCode) ? state.ExitCode : null;
  let result =
    'Service ' +
    service +
    (state.Status === 'created' ? ' could not start' : exit === 0 ? ' finished' : ' stopped');
  if (state.Status !== 'created' && exit !== null) result += ' (exit ' + exit + ')';
  if (port) result += ' before HTTP was ready on port ' + port;
  const text = String(diagnostic).slice(-12000);
  const signs = [
    [/applet not found/i, 'The requested applet is unavailable in this image.'],
    [/exec format error/i, 'The executable format is incompatible with this runtime.'],
    [
      /error while loading shared libraries|cannot open shared object file/i,
      'A shared runtime library could not be loaded.',
    ],
    [/ModuleNotFoundError|Cannot find module/i, 'The program reported a missing module.'],
    [
      /executable file not found|no such file or directory|command not found|: not found(?:\s|$)/i,
      'The program or a file it needs was missing.',
    ],
    [/read-only file system|\bEROFS\b/i, 'The program reported a read-only filesystem.'],
    [/address already in use|EADDRINUSE/i, 'The program reported that its address was already in use.'],
    [/permission denied|EACCES/i, 'The program reported a permission error.'],
  ];
  // Describe a class of evidence. Process output can contain credentials or other
  // private values and must not be copied into an automatic diagnosis.
  const reason = state.OOMKilled
    ? 'The container reached its memory limit.'
    : signs.find(([pattern]) => pattern.test(text))?.[1];
  return result + '.' + (reason ? ' ' + reason : '');
}
