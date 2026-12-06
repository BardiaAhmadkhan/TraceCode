import { randomBytes } from 'node:crypto';
import { verifiedText } from './files.js';

export function selectedReceipts(project, seeds, known) {
  const receipts = new Map();
  for (const seed of seeds) {
    if (!seed.choiceId || known?.has(seed.choiceId)) continue;
    const receipt = project.sourceChoices?.get(seed.choiceId);
    if (receipt) receipts.set(seed.choiceId, receipt);
  }
  return receipts;
}
// An explicit choice pins the bytes the person chose. Keep these local to the
// open project so a later edit can relocate the chosen source within that file.
export function resolveSourceChoice(project, packet, { revision, member, option, kind }) {
  const wording = kind === 'wording';
  const options = wording
    ? packet?.brief?.wordingChoice?.options?.map((o) => ({
        ...o,
        hash: o.workingHash ?? o.captureHash,
      }))
    : packet?.continuity?.items?.find((i) => i.index === member)?.options;
  if (
    packet?.id !== revision ||
    packet?.project !== project.id ||
    !Number.isSafeInteger(option) ||
    !options?.[option]
  )
    throw Error('These locations have changed. Preview the request to see the current choices.');
  const point = options[option];
  let text;
  try {
    text = verifiedText(project.snapshot.origin, point.file, point.hash);
  } catch {
    throw Error('That file changed while you were choosing. Check its current location.');
  }
  const receipts = (project.sourceChoices ??= new Map());
  const bytes = Buffer.byteLength(text);
  let total = bytes;
  for (const prior of receipts.values()) total += prior.bytes;
  while (receipts.size && (total > 6 * 1024 * 1024 || receipts.size >= 32)) {
    const [key, value] = receipts.entries().next().value;
    receipts.delete(key);
    total -= value.bytes;
  }
  const choiceId = randomBytes(12).toString('hex');
  const selection = {
    kind: 'source',
    origin: wording ? 'wording' : 'located',
    ...(wording &&
      project.snapshot.files.get(point.file)?.hash === point.hash && { captureHash: point.hash }),
    file: point.file,
    line: point.line,
    ...(point.column && { column: point.column }),
    workingHash: point.hash,
    choiceId,
  };
  const alternatives = [...new Set(options.map((o) => o.file).filter((f) => f !== point.file))];
  receipts.set(choiceId, {
    alternatives,
    revision,
    file: point.file,
    line: point.line,
    column: point.column,
    hash: point.hash,
    text,
    bytes,
  });
  return selection;
}
