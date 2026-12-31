import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Check the mounted Hugging Face checkpoint without loading weights or stopping inference. */
export function checkpointProblem(dir: string): string | null {
  const present = (file: string) => {
    const stat = statSync(join(dir, file), { throwIfNoEntry: false });
    return stat?.isFile() && stat.size > 0;
  };
  try {
    if (!present('config.json')) return 'config.json is missing or empty';
    const index = join(dir, 'model.safetensors.index.json');
    if (!existsSync(index)) {
      return present('model.safetensors') ? null : 'missing weights or shard index';
    }
    const { weight_map } = JSON.parse(readFileSync(index, 'utf8'));
    if (!weight_map || typeof weight_map !== 'object' || Array.isArray(weight_map)) return 'invalid shard index';
    const shards = new Set(Object.values(weight_map));
    if (!shards.size) return 'empty shard index';
    let missing = 0;
    for (const file of shards) {
      if (typeof file !== 'string' || basename(file) !== file || !file.endsWith('.safetensors'))
        return 'invalid shard index';
      if (!present(file)) missing++;
    }
    return missing ? `missing ${missing} of ${shards.size} weight shards` : null;
  } catch {
    return 'cannot read checkpoint files or shard index';
  }
}

// The desktop installer runs this dependency-free check directly with its Node runtime.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = process.argv[2] && !checkpointProblem(process.argv[2]) ? 0 : 1;
}
