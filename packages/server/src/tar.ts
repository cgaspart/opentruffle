import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, lstatSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress, constants as zc } from 'node:zlib';

/** One archive member: a file on disk or an in-memory buffer. */
export type TarEntry =
  | { name: string; path: string; size: number; mtime: number }
  | { name: string; data: Buffer; mtime: number };

const BLOCK = 512;

function octal(n: number, width: number): string {
  return `${n.toString(8).padStart(width - 1, '0')}\0`;
}

/** Maximum file size representable in an 11-octal-digit POSIX ustar field (8 GiB - 1). */
const MAX_USTAR_SIZE = 0o77777777777;

/** A POSIX ustar header (names over 100 UTF-8 bytes use the 155-byte prefix field). */
function header(name: string, size: number, mtimeMs: number): Buffer {
  if (!Number.isInteger(size) || size < 0 || size > MAX_USTAR_SIZE) {
    throw new Error(`tar entry size out of ustar range (${size}): ${name}`);
  }
  const h = Buffer.alloc(BLOCK, 0);
  let base = name;
  let prefix = '';
  if (Buffer.byteLength(name, 'utf8') > 100) {
    // Split at a '/' boundary where both UTF-8 byte lengths fit ustar limits (prefix ≤ 155, name ≤ 100).
    let cut = -1;
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      const pBytes = Buffer.byteLength(name.slice(0, i), 'utf8');
      if (pBytes > 155) break;
      if (pBytes > 0 && Buffer.byteLength(name.slice(i + 1), 'utf8') <= 100) {
        cut = i;
      }
    }
    if (cut <= 0) throw new Error(`path too long for tar: ${name}`);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  h.write(base, 0, 100, 'utf8');
  h.write(octal(0o644, 8), 100, 8, 'ascii');
  h.write(octal(0, 8), 108, 8, 'ascii');
  h.write(octal(0, 8), 116, 8, 'ascii');
  h.write(octal(size, 12), 124, 12, 'ascii');
  h.write(octal(Math.floor(mtimeMs / 1000), 12), 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write('0', 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

async function* tarStream(entries: Iterable<TarEntry>): AsyncGenerator<Buffer> {
  for (const e of entries) {
    if ('data' in e) {
      yield header(e.name, e.data.length, e.mtime);
      yield e.data;
      const pad = (BLOCK - (e.data.length % BLOCK)) % BLOCK;
      if (pad) yield Buffer.alloc(pad);
      continue;
    }
    yield header(e.name, e.size, e.mtime);
    let written = 0;
    for await (const chunk of createReadStream(e.path)) {
      const buf = chunk as Buffer;
      // A file that grew while archiving is cut at its recorded size.
      const take = Math.min(buf.length, e.size - written);
      if (take > 0) yield take === buf.length ? buf : buf.subarray(0, take);
      written += take;
      if (written >= e.size) break;
    }
    if (written < e.size) yield Buffer.alloc(e.size - written);
    const pad = (BLOCK - (e.size % BLOCK)) % BLOCK;
    if (pad) yield Buffer.alloc(pad);
  }
  yield Buffer.alloc(BLOCK * 2);
}

/** Every regular file under `dir`, named `<under>/<relative path>` (symlinks are skipped). */
export function filesUnder(dir: string, under: string, o: { skip?: (rel: string) => boolean } = {}): TarEntry[] {
  if (!existsSync(dir)) return [];
  const out: TarEntry[] = [];
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name);
      const rel = relative(dir, full).split(sep).join('/');
      if (o.skip?.(rel)) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const st = lstatSync(full);
        out.push({ name: `${under}/${rel}`, path: full, size: st.size, mtime: st.mtimeMs });
      }
    }
  };
  walk(dir);
  return out;
}

/** A per-call temp name next to `out` (`.<name>.<random>.partial`): overlapping writers never share a file. */
export const partialPath = (out: string) =>
  join(dirname(out), `.${basename(out)}.${randomBytes(6).toString('hex')}.partial`);

/** Write a zstd-compressed tarball atomically (a per-call partial file, then rename). */
export async function writeTarZst(out: string, entries: Iterable<TarEntry>): Promise<void> {
  const partial = partialPath(out);
  try {
    await pipeline(
      Readable.from(tarStream(entries)),
      createZstdCompress({ params: { [zc.ZSTD_c_compressionLevel]: 6 } }),
      createWriteStream(partial, { mode: 0o600 }),
    );
    renameSync(partial, out);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}
