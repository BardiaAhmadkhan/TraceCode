// An execution boundary is the managed working/staged state at preparation.
// Moving the epoch demotes earlier receipts, including a result arriving late.
export class ExecutionObservations {
  epoch = 0;
  older = [0, 0, 0, 0];
  latest = [0, 0, 0, 0];
  changed() {
    this.epoch++;
    for (let i = 0; i < 4; i++) {
      this.older[i] += this.latest[i];
      this.latest[i] = 0;
    }
  }
  record(kind, preparedAt, result) {
    if (
      !['javascript', 'command'].includes(kind) ||
      !Number.isSafeInteger(preparedAt) ||
      preparedAt < 0 ||
      preparedAt > this.epoch ||
      !result ||
      !Number.isInteger(result.exitCode) ||
      !(
        (result.status === 'completed' && result.exitCode === 0) ||
        (result.status === 'failed' && result.exitCode !== 0)
      )
    )
      return false;
    const i = (kind === 'javascript' ? 2 : 0) + (result.exitCode === 0 ? 0 : 1);
    (preparedAt === this.epoch ? this.latest : this.older)[i]++;
    return true;
  }
  describe() {
    const summary = [];
    for (const [counts, old] of [
      [this.older, true],
      [this.latest, false],
    ]) {
      for (const [i, label] of [
        [0, 'project command'],
        [2, 'isolated JavaScript check'],
      ]) {
        const total = counts[i] + counts[i + 1];
        if (total) {
          const outcomes = [];
          if (counts[i]) outcomes.push(counts[i] + ' with exit code zero');
          if (counts[i + 1]) outcomes.push(counts[i + 1] + ' with a nonzero exit code');
          summary.push(
            total +
              ' ' +
              label +
              (total === 1 ? '' : 's') +
              ' ran, ' +
              outcomes.join(' and ') +
              '. ' +
              (old ? 'A managed edit followed preparation.' : 'No later managed edit was recorded.'),
          );
        }
      }
    }
    return summary;
  }
}
