import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const destination = fileURLToPath(new URL('../src/transcription/', import.meta.url));
await mkdir(destination, { recursive: true });
for (const name of ['worker.py', 'setup_model.py']) {
  await copyFile(new URL(`../../src/transcription/${name}`, import.meta.url), join(destination, name));
}
