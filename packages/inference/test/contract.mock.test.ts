import { createMockLlm } from '@opentruffle/mock-llm';
import { createEmbedEngine, createLlamaCppEngine } from '../src/index.js';
import { engineContract } from './contract.js';
import { deps } from './helpers.js';

engineContract('mock-llm', async () => {
  const mock = createMockLlm({ tokensPerSecond: 400 });
  const srv = await mock.listen();
  const d = deps();
  return {
    chat: createLlamaCppEngine({ ...d, baseUrl: srv.url }),
    embed: createEmbedEngine({ ...d, baseUrl: srv.url }),
    slots: true,
    teardown: srv.close,
  };
});
