#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDeps } from './context.js';
import { InterruptHub } from './io.js';
import { run } from './main.js';

/**
 * The `ot` executable. In a release it is `/opt/opentruffle/current/cli/ot.js` (the `ot` wrapper in
 * /usr/local/bin runs it with the bundled Node); in the repo it is packages/cli/dist/ot.js.
 */

/** The release's VERSION file (current/cli/ot.js → current/VERSION), else the package version. */
function detectVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const f of [join(here, '..', 'VERSION'), join(here, '..', '..', 'VERSION')]) {
    if (existsSync(f)) {
      const v = readFileSync(f, 'utf8').trim();
      if (v) return v;
    }
  }
  try {
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version?: string };
    if (pkg.version) return pkg.version;
  } catch {
    // no package.json next to the build
  }
  return '0.0.0';
}

const interrupts = new InterruptHub();
let interruptedAt = 0;
process.on('SIGINT', () => {
  // The first Ctrl-C goes to the running operation (it interrupts the run, stops the download);
  // a second one within 2 s, or one with nothing to interrupt, exits right away.
  const now = Date.now();
  if (now - interruptedAt > 2000 && interrupts.fire()) {
    interruptedAt = now;
    return;
  }
  process.stderr.write('\n');
  process.exit(130);
});
process.on('SIGPIPE', () => process.exit(0));
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
});

const code = await run(process.argv.slice(2), defaultDeps(interrupts, detectVersion()));
process.exitCode = code;
// Let stdout drain, then exit even if a keep-alive socket or a stdin listener is still open.
process.stdout.write('', () => process.exit(code));
