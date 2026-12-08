import { nullLogger } from '@opentruffle/kernel';
import { OtConfig } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { http, inlinedFunctionName } from '../src/index.js';
import { type Harness, harness } from './helpers.js';

// A10: tool icons collected at discovery (manifest phosphor_icon or an MCP icon) reach clients.

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('GET /tools/icons', () => {
  it('maps qualified and inlined function names to the indexed icon', async () => {
    h = await harness();
    h.db
      .prepare(
        "INSERT INTO apps(id, name, version, source, manifest, installed_at, updated_at) VALUES ('gmail', 'Gmail', '1.0.0', 'builtin', '{}', 1, 1)",
      )
      .run();
    h.db
      .prepare(
        "INSERT INTO connections(id, app_id, label, permission, created_at) VALUES ('work', 'gmail', 'Work', 'default', 1)",
      )
      .run();
    const ins = h.db.prepare(
      "INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, icon, updated_at) VALUES (?, 'gmail', 'work', ?, 'd', '{}', '{}', ?, 1)",
    );
    ins.run('gmail.work.search', 'search', 'EnvelopeSimple');
    ins.run('gmail.work.labels', 'labels', 'https://cdn.example.com/labels.png');
    ins.run('gmail.work.plain', 'plain', null);
    const app = http({
      db: h.db,
      bus: h.bus,
      jobs: h.jobs,
      clock: h.clock,
      log: nullLogger,
      settings: h.settings,
      config: OtConfig.parse({}),
      chat: h.chat,
      blobsDir: h.blobsDir,
    });
    const res = await app.request('/tools/icons');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      icons: {
        'gmail.work.labels': 'https://cdn.example.com/labels.png',
        [inlinedFunctionName('gmail.work.labels')]: 'https://cdn.example.com/labels.png',
        'gmail.work.search': 'EnvelopeSimple',
        gmail__work__search: 'EnvelopeSimple',
      },
    });
  });
});
