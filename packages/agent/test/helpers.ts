import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import { createLlamaCppEngine } from '@opentruffle/inference';
import {
  createEventBus,
  createFakeClock,
  createIdGenerator,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  type FakeClock,
  systemClock,
} from '@opentruffle/kernel';
import { createMockLlm, type MockLlm, type ScenarioInput } from '@opentruffle/mock-llm';
import {
  type AppsApi,
  type BusEvent,
  type ChatEngine,
  type DreamApi,
  type EventBus,
  type JobQueueControl,
  type MemoryApi,
  type Notifier,
  OtConfig,
  type OtConfigInput,
  type Retriever,
  type Settings,
  type SettingsRepo,
  type SqlDb,
  type Tool,
  type ToolProvider,
} from '@opentruffle/shared';
import { type Agent, type AgentOptions, agentMigrationSource, createAgent } from '../src/index.js';

export interface Harness {
  agent: Agent;
  mock: MockLlm;
  db: SqlDb;
  bus: EventBus;
  jobs: JobQueueControl;
  clock: FakeClock;
  settings: SettingsRepo;
  chat: ChatEngine;
  blobsDir: string;
  workspaceDir: string;
  events: BusEvent[];
  logs: ReturnType<typeof createMemoryLogger>['records'];
  close(): Promise<void>;
}

export interface HarnessOptions extends AgentOptions {
  scenarios?: ScenarioInput[];
  tokensPerSecond?: number;
  settings?: Partial<Settings>;
  memory?: MemoryApi;
  retriever?: Retriever;
  apps?: AppsApi;
  notifier?: Notifier;
  dream?: () => Pick<DreamApi, 'status' | 'wake' | 'noteActivity'>;
  /** Wrap the engine (e.g. to observe calls). */
  wrapChat?: (c: ChatEngine) => ChatEngine;
  /** Config overrides (e.g. a smaller per-slot context). */
  config?: OtConfigInput;
}

/** A full agent on an in-memory database against mock-llm over HTTP. */
export async function harness(o: HarnessOptions = {}): Promise<Harness> {
  const mock = createMockLlm({ scenarios: o.scenarios ?? [], tokensPerSecond: o.tokensPerSecond ?? 0 });
  const srv = await mock.listen({ port: 0 });
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), agentMigrationSource()] });
  const clock = createFakeClock();
  const { log, records } = createMemoryLogger('debug');
  const bus = createEventBus({ db, clock, log });
  const jobs = createJobQueue({ db, clock, log, newId: createIdGenerator(clock) });
  const settings = createSettings({ db, clock, log, ...(o.settings ? { seed: o.settings } : {}) });
  const config = OtConfig.parse(o.config ?? {});
  const engine = createLlamaCppEngine({ clock: systemClock, log, config, baseUrl: srv.url, retries: 0 });
  const chat = o.wrapChat ? o.wrapChat(engine) : engine;
  const blobsDir = mkdtempSync(join(tmpdir(), 'ot-agent-blobs-'));
  const workspaceDir = mkdtempSync(join(tmpdir(), 'ot-agent-workspace-'));
  const events: BusEvent[] = [];
  bus.on('*', (e) => events.push(e));
  const ids = createIdGenerator(clock);
  const agent = createAgent({
    db,
    bus,
    jobs,
    clock,
    log,
    settings,
    config,
    chat,
    blobsDir,
    workspaceDir,
    newId: () => ids(),
    ...(o.memory ? { memory: o.memory } : {}),
    ...(o.retriever ? { retriever: o.retriever } : {}),
    ...(o.apps ? { apps: o.apps } : {}),
    ...(o.notifier ? { notifier: o.notifier } : {}),
    ...(o.dream ? { dream: o.dream } : {}),
    ...(o.runtime ? { runtime: o.runtime } : {}),
    ...(o.limits ? { limits: o.limits } : {}),
    ...(o.recover !== undefined ? { recover: o.recover } : {}),
    ...(o.deferRecover !== undefined ? { deferRecover: o.deferRecover } : {}),
    ...(o.dreamPollMs !== undefined ? { dreamPollMs: o.dreamPollMs } : {}),
    ...(o.longContext ? { longContext: o.longContext } : {}),
  });
  return {
    agent,
    mock,
    db,
    bus,
    jobs,
    clock,
    settings,
    chat,
    blobsDir,
    workspaceDir,
    events,
    logs: records,
    async close() {
      await agent.stop();
      await srv.close();
      db.close();
      rmSync(blobsDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

/** A promise with resolve exposed. */
export function gate<T = void>(): { promise: Promise<T>; open(v: T): void } {
  let open!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    open = r;
  });
  return { promise, open };
}

/** Wait until `pred` holds (polling the event loop, real time). */
export async function until(pred: () => boolean, ms = 3000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function provider(id: string, tools: Tool[]): ToolProvider {
  return { id, tools: () => tools };
}

export const schema = (props: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'object',
  properties: props,
  ...(required.length ? { required } : {}),
});

// ---------------------------------------------------------------------------
// Fixtures: a minimal PDF with text and a minimal DOCX (stored ZIP)
// ---------------------------------------------------------------------------

/** A valid one-page PDF per text line array per page, with a correct xref table. */
export function makePdf(pages: string[]): Uint8Array {
  const objs: string[] = [];
  const kids: number[] = [];
  // 1 catalog, 2 pages, 3 font, then (page, content) pairs
  const font = 3;
  let next = 4;
  const pageObjs: { page: number; content: number; text: string }[] = [];
  for (const text of pages) {
    pageObjs.push({ page: next, content: next + 1, text });
    kids.push(next);
    next += 2;
  }
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  objs[font] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  for (const p of pageObjs) {
    const esc = p.text.replace(/[\\()]/g, (c) => `\\${c}`);
    const stream = `BT /F1 18 Tf 72 720 Td (${esc}) Tj ET`;
    objs[p.page] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${p.content} 0 R >>`;
    objs[p.content] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  }
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = out.length;
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** A ZIP archive with stored (uncompressed) entries. */
export function makeZip(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(enc.encode(name));
    const data = Buffer.from(enc.encode(text));
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, end]));
}

export function makeDocx(paragraphs: string[]): Uint8Array {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('');
  return makeZip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  });
}
