import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveSpeechModels, SPEECH_MODEL_FILES, type SpeechModelPaths } from '../src/models.js';

const run = promisify(execFile);

/**
 * Real-model test setup. Models live in `OT_SPEECH_MODELS_DIR` (default
 * `~/.cache/opentruffle-test-models`, layout `<dir>/speech/...` like the appliance's models dir).
 * The small TEN-VAD model is downloaded when missing; the large Parakeet (~640 MB) and Kokoro
 * (~330 MB) archives only with `OT_SPEECH_DOWNLOAD=1`. Offline, whatever is missing is skipped.
 */
export const TEST_MODELS_DIR = process.env.OT_SPEECH_MODELS_DIR ?? join(homedir(), '.cache', 'opentruffle-test-models');

async function download(url: string, timeoutMs: number): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Download and unpack a `.tar.bz2` model archive into `speechDir`. */
async function fetchArchive(url: string, speechDir: string): Promise<void> {
  const archive = join(speechDir, `download-${process.pid}.tar.bz2`);
  try {
    writeFileSync(archive, await download(url, 30 * 60_000));
    await run('tar', ['-xjf', archive, '-C', speechDir], { timeout: 10 * 60_000 });
  } finally {
    rmSync(archive, { force: true });
  }
}

export async function prepareTestModels(): Promise<SpeechModelPaths & { notes: string[] }> {
  const speechDir = join(TEST_MODELS_DIR, SPEECH_MODEL_FILES.dir);
  const notes: string[] = [];
  mkdirSync(speechDir, { recursive: true });
  const vadFile = join(speechDir, SPEECH_MODEL_FILES.vad.file);
  if (!existsSync(vadFile) && process.env.OT_SPEECH_OFFLINE !== '1') {
    try {
      const tmp = `${vadFile}.${process.pid}.part`;
      writeFileSync(tmp, await download(SPEECH_MODEL_FILES.vad.url, 60_000));
      renameSync(tmp, vadFile);
    } catch (err) {
      notes.push(`TEN-VAD download failed: ${(err as Error).message}`);
    }
  }
  if (process.env.OT_SPEECH_DOWNLOAD === '1') {
    let models = resolveSpeechModels(TEST_MODELS_DIR);
    for (const [kind, url] of [
      ['stt', SPEECH_MODEL_FILES.stt.url],
      ['tts', SPEECH_MODEL_FILES.tts.url],
    ] as const) {
      if (models[kind]) continue;
      try {
        await fetchArchive(url, speechDir);
      } catch (err) {
        notes.push(`${kind} download failed: ${(err as Error).message}`);
      }
      models = resolveSpeechModels(TEST_MODELS_DIR);
    }
  }
  return { ...resolveSpeechModels(TEST_MODELS_DIR), notes };
}
