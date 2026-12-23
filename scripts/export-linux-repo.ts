import fs from 'node:fs';
import path from 'node:path';
import { generateRepositoryFiles } from '../src/lib/repoGenerator';
import { DEFAULT_WORKSPACE } from '../src/lib/sampleProject';

const outDir = path.resolve(process.argv[2] ?? 'dist_linux');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const files = generateRepositoryFiles(DEFAULT_WORKSPACE);
for (const file of files) {
  const target = path.join(outDir, file.path);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, file.content, 'utf8');
  if (file.path.endsWith('.sh') || file.path.endsWith('/postinst')) {
    fs.chmodSync(target, 0o755);
  }
}

console.log(`Exported ${files.length} files to ${outDir}`);
