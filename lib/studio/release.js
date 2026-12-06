// Later cleanup stages still own resources when an earlier stage fails.
export async function releaseInOrder(steps, message) {
  const errors = [];
  for (const release of steps) {
    try {
      await release();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, message + ' ' + errors.map((e) => e.message).join(' '));
}
