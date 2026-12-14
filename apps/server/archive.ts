import {createWriteStream, readdirSync, mkdirSync, statSync, lstatSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {Readable, Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import yauzl from 'yauzl';
import yazl from 'yazl';
import {MAX_EXTRACTED, MAX_FILES, invalid, isFile, safePath} from '../../packages/shared/bundle.ts';

export async function unpack(data: Buffer, root: string): Promise<{root: string; folder?: string}> {
  const archive = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.fromBuffer(data, {lazyEntries: true, strictFileNames: true, validateEntrySizes: true},
      (error, zip) => error ? reject(invalid('Upload a valid ZIP archive.')) : resolve(zip));
  });
  const names = new Set<string>();
  let total = 0;
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const fail = (error: Error) => {
      if (done) return;
      done = true;
      archive.close();
      reject(error);
    };
    archive.once('error', () => fail(invalid('The ZIP contains an invalid or unsafe entry.')));
    archive.once('end', () => { done = true; resolve(); });
    archive.on('entry', (entry: yauzl.Entry) => {
      void (async () => {
        const directory = entry.fileName.endsWith('/');
        const path = safePath(directory ? entry.fileName.slice(0, -1) : entry.fileName);
        const canonical = path.normalize('NFC').toLowerCase();
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (names.has(canonical) || (mode && mode !== (directory ? 0o040000 : 0o100000))
            || entry.isEncrypted()) throw invalid('ZIP entries must be unique, unencrypted regular files or directories.');
        names.add(canonical);
        const target = join(root, path);
        if (directory) {
          mkdirSync(target, {recursive: true, mode: 0o700});
        } else {
          if (entry.uncompressedSize > MAX_EXTRACTED - total) throw invalid('The extracted ZIP exceeds 64 MiB.');
          mkdirSync(dirname(target), {recursive: true, mode: 0o700});
          const source = await new Promise<NodeJS.ReadableStream>((resolveStream, rejectStream) => {
            archive.openReadStream(entry, (error, stream) => error ? rejectStream(error) : resolveStream(stream));
          });
          const count = new Transform({
            transform(chunk: Buffer, _encoding, next) {
              total += chunk.length;
              next(total > MAX_EXTRACTED ? invalid('The extracted ZIP exceeds 64 MiB.') : null, chunk);
            }
          });
          await pipeline(source, count, createWriteStream(target, {flags: 'wx', mode: 0o600}));
        }
        if (!done) archive.readEntry();
      })().catch(error => fail(error?.status ? error : invalid('The ZIP is damaged or has conflicting paths.')));
    });
    if (archive.entryCount < 1 || archive.entryCount > MAX_FILES) fail(invalid('A ZIP must contain 1 to 1,000 entries.'));
    else archive.readEntry();
  }).then(() => {
    if (!isFile(join(root, 'index.html'))) {
      const names = readdirSync(root).filter(name => !['__MACOSX', '.DS_Store'].includes(name));
      if (names.length === 1 && lstatSync(join(root, names[0])).isDirectory()) {
        return {root: join(root, names[0]), folder: names[0]};
      }
    }
    return {root};
  });
}

export function listFiles(root: string, directory = ''): {path: string; bytes: number}[] {
  return readdirSync(join(root, directory), {withFileTypes: true}).flatMap(entry => {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(root, path);
    return entry.isFile() ? [{path, bytes: statSync(join(root, path)).size}] : [];
  }).sort((a, b) => a.path.localeCompare(b.path));
}

export function sourceZip(root: string) {
  const zip = new yazl.ZipFile();
  for (const file of listFiles(root)) zip.addFile(join(root, file.path), file.path);
  const stream = zip.outputStream as Readable;
  zip.on('error', error => stream.destroy(error));
  zip.end();
  return stream;
}
