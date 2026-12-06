import path from 'node:path';
import { writeFile } from 'node:fs/promises';

export function visualInputs(reference, files = []) {
  return [...(reference ? [{ data: reference }] : []), ...files];
}

export async function localVisuals(dir, images) {
  const inputs = [];
  for (const [i, image] of images.entries()) {
    const file = path.join(dir, 'reference' + (i ? '-' + (i + 1) : '') + '.png');
    await writeFile(file, Buffer.from(image.data, 'base64'), { mode: 0o600 });
    inputs.push({ file, label: image.file });
  }
  return inputs;
}
export function visualBlocks(images) {
  return images.flatMap((image) => [
    ...(image.file ? [{ type: 'text', text: 'Captured project file · ' + image.file }] : []),
    {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: image.data },
    },
  ]);
}
