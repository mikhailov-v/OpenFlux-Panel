import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync, brotliCompressSync } from 'node:zlib';
async function compress(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await compress(path);
    else if (/\.(js|css|html)$/.test(entry.name)) {
      const data = await readFile(path);
      await writeFile(path + '.gz', gzipSync(data, { level: 9 }));
      await writeFile(path + '.br', brotliCompressSync(data));
    }
  }
}
await compress('dist/web');
