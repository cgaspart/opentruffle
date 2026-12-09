import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { APP_BUNDLE_MAX_BYTES, APP_BUNDLE_MAX_FILES, APP_BUNDLE_MAX_UNPACKED_BYTES } from '@opentruffle/shared';
import { CliError } from './exit.js';

/**
 * Packs an app directory as a gzip-compressed ustar archive for `POST /apps/bundles`
 * (`ot apps deploy` against a core on another machine). Only regular files and directories go
 * in (core rejects links and devices); `.git` and `node_modules` are left out, since the app's
 * container build installs its own dependencies. Paths longer than ustar allows use a pax header.
 */

/** Directory names never packed. */
const SKIP = new Set(['.git', 'node_modules']);

export interface PackedBundle {
  data: Buffer;
  files: number;
  unpackedBytes: number;
}

export function packAppDir(dir: string): PackedBundle {
  const blocks: Buffer[] = [];
  let files = 0;
  let unpackedBytes = 0;
  const walk = (abs: string): void => {
    for (const name of readdirSync(abs).sort()) {
      if (SKIP.has(name)) continue;
      const p = join(abs, name);
      const rel = relative(dir, p).split(sep).join('/');
      const st = lstatSync(p);
      if (st.isSymbolicLink()) throw new CliError(`${rel} is a symbolic link: app bundles may contain only files`);
      if (st.isDirectory()) {
        blocks.push(...entry(`${rel}/`, '5', 0o755, 0, st.mtimeMs));
        walk(p);
      } else if (st.isFile()) {
        if (++files > APP_BUNDLE_MAX_FILES) throw new CliError(`the app has more than ${APP_BUNDLE_MAX_FILES} files`);
        unpackedBytes += st.size;
        if (unpackedBytes > APP_BUNDLE_MAX_UNPACKED_BYTES)
          throw new CliError(`the app is larger than ${APP_BUNDLE_MAX_UNPACKED_BYTES / 1024 / 1024} MiB`);
        const body = readFileSync(p);
        blocks.push(
          ...entry(rel, '0', st.mode & 0o111 ? 0o755 : 0o644, body.length, st.mtimeMs),
          body,
          pad(body.length),
        );
      }
    }
  };
  walk(dir);
  blocks.push(Buffer.alloc(1024));
  const data = gzipSync(Buffer.concat(blocks));
  if (data.length > APP_BUNDLE_MAX_BYTES)
    throw new CliError(`the packed app is larger than ${APP_BUNDLE_MAX_BYTES / 1024 / 1024} MiB`);
  return { data, files, unpackedBytes };
}

const pad = (n: number): Buffer => Buffer.alloc((512 - (n % 512)) % 512);

function entry(path: string, type: '0' | '5', mode: number, size: number, mtimeMs: number): Buffer[] {
  const out: Buffer[] = [];
  let name = path;
  if (Buffer.byteLength(path) > 100) {
    // pax extended header carrying the full path; the ustar name is a truncated placeholder.
    const rec = paxRecord('path', path);
    out.push(header('././@PaxHeader', 'x', 0o644, rec.length, mtimeMs), rec, pad(rec.length));
    name = path.slice(0, 99);
  }
  out.push(header(name, type, mode, size, mtimeMs));
  return out;
}

export function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body, 'utf8');
  // The length prefix counts its own decimal digits; iterate from the invariant bodyLen (N-MD-2).
  let len = bodyLen + 1;
  for (;;) {
    const total = bodyLen + String(len).length;
    if (total === len) break;
    len = total;
  }
  return Buffer.from(`${len}${body}`, 'utf8');
}

function header(name: string, type: string, mode: number, size: number, mtimeMs: number): Buffer {
  const h = Buffer.alloc(512);
  const put = (s: string, off: number, len: number) => h.write(s, off, len, 'utf8');
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0');
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(mtimeMs / 1000), 12), 136, 12);
  h.fill(0x20, 148, 156);
  put(type, 156, 1);
  put('ustar\u000000', 257, 8);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${oct(sum, 7)}\u0000`, 148, 8);
  return h;
}
