import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const catalog = JSON.parse(await readFile(join(root, 'data/publications.json'), 'utf8'));
const seen = new Set();
const passages = [];
for (const entry of catalog) {
  if (!entry.pdf) continue;
  if (!/^[A-Za-z0-9_().-]+\.pdf$/.test(entry.pdf)) throw Error('Invalid public PDF filename.');
  const path = join(root, '..', 'files', entry.pdf);
  const digest = createHash('sha256').update(await readFile(path)).digest('hex');
  if (seen.has(digest)) continue;
  seen.add(digest);
  const text = execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', path, '-'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  for (const [page, content] of text.split('\f').entries()) {
    const compact = content.replace(/[ \t]+/g, ' ').trim();
    if (compact.length < 40) continue;
    for (let i = 0; i < compact.length; i += 1550) {
      passages.push({ id: entry.id, page: page + 1, text: compact.slice(Math.max(0, i - 160), i + 1550) });
    }
  }
}
await mkdir(join(root, '.generated'), { recursive: true });
await writeFile(join(root, '.generated/library.json'), JSON.stringify(passages));
console.log('Indexed ' + seen.size + ' approved public PDFs in ' + passages.length + ' passages.');
