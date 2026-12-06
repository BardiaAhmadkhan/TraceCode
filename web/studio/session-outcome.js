function outcomeTitle({ login, reported, endedByUser, interrupted, exitCode }) {
  if (login) return 'Sign-in session closed';
  if (reported) return 'Request finished';
  if (endedByUser) return 'Session closed';
  if (interrupted) return 'Session interrupted';
  return exitCode ? 'Assistant stopped unexpectedly' : 'Session closed';
}

export function sessionOutcome({ exitCode, result, versionError, endedByUser }, login = false) {
  const code = Number.isInteger(exitCode) ? exitCode : null;
  const interrupted = code !== null && ([130, 143].includes(code) || code >>> 0 === 0xc000013a);
  const changed = !!result && result.base !== result.outcome;
  const title = outcomeTitle({
    login,
    reported: result?.phase === 'reported',
    endedByUser,
    interrupted,
    exitCode: code,
  });
  let detail;
  if (versionError)
    detail =
      'TraceCode could not finish saving the version. Open version history to check your working files.';
  else if (login) detail = 'Check the account connection to see whether sign-in finished.';
  else if (changed) {
    const count = Number.isSafeInteger(result.count) && result.count > 0 ? result.count : null;
    const files = count
      ? count + (count === 1 ? ' changed file is' : ' changed files are')
      : 'Your working changes are';
    detail =
      files +
      ' saved in version ' +
      result.outcome +
      '. Compare it with version ' +
      result.base +
      ' to decide what to keep.';
  } else if (result)
    detail =
      'No project files changed during this request. You can write a follow-up with the same context.';
  else if (interrupted || code)
    detail =
      'The assistant closed before a result was recorded. Start another request or open the transcript to see where it stopped.';
  else detail = 'You can start another request from the coding desk.';
  const status = code === null ? 'Exit status unavailable.' : 'Exit status ' + code;
  const hex =
    code !== null && (code < 0 || code > 0x7fffffff)
      ? ' (0x' + (code >>> 0).toString(16).toUpperCase() + ')'
      : '';
  return { title, detail, changed, technical: status + hex };
}
