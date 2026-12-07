/**
 * The contract suite against a real engine (`test:hw`, or brew llama.cpp on Apple Silicon, §7.1):
 *
 *   OT_ENGINE_URL=http://127.0.0.1:7301 [OT_EMBED_URL=http://127.0.0.1:7302] [OT_ENGINE_SLOTS=1] pnpm test
 *
 * Skipped when OT_ENGINE_URL is not set.
 */
import { describe, it } from 'vitest';
import { createChatEngine, createEmbedEngine } from '../src/index.js';
import { engineContract } from './contract.js';
import { deps } from './helpers.js';

const url = process.env.OT_ENGINE_URL;
const embedUrl = process.env.OT_EMBED_URL;

if (url) {
  engineContract(
    `real engine at ${url}`,
    async () => {
      const profile = process.env.OT_ENGINE === 'gufo' ? 'turbo' : 'standard';
      const d = deps({ profile });
      return {
        chat: createChatEngine({ ...d, baseUrl: url }),
        ...(embedUrl ? { embed: createEmbedEngine({ ...d, baseUrl: embedUrl }) } : {}),
        slots: process.env.OT_ENGINE_SLOTS === '1',
      };
    },
    10 * 60_000,
  );
} else {
  describe.skip('engine contract: real engine (set OT_ENGINE_URL to run)', () => {
    it('requires a running engine', () => {});
  });
}
