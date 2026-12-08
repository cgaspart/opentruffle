import { createInterface } from 'node:readline';

/** Something text is written to (process.stdout/stderr or a test buffer). */
export interface Writer {
  write(s: string): void;
  isTTY?: boolean;
  columns?: number;
}

/** Terminal I/O, injectable so every command is testable without a terminal. */
export interface Io {
  stdout: Writer;
  stderr: Writer;
  /** Whether stdin is an interactive terminal (prompts and the REPL need one). */
  readonly stdinIsTTY: boolean;
  /** All of stdin as text (for piped input). */
  readStdin(): Promise<string>;
  /** Ask a question on the terminal; null when there is no terminal or on EOF / Ctrl-C. */
  prompt(question: string): Promise<string | null>;
  /** Like prompt, without echoing what is typed. */
  promptSecret(question: string): Promise<string | null>;
}

/**
 * Ctrl-C routing. While a scope is active, Ctrl-C aborts that scope's signal (a run is interrupted,
 * a download stops); outside any scope the process exits with 130.
 */
export class InterruptHub {
  private readonly handlers: (() => void)[] = [];

  /** Run `fn` with a signal the next Ctrl-C aborts. */
  async scope<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController();
    const handler = () => ac.abort(new DOMException('interrupted', 'AbortError'));
    this.handlers.push(handler);
    try {
      return await fn(ac.signal);
    } finally {
      const i = this.handlers.lastIndexOf(handler);
      if (i >= 0) this.handlers.splice(i, 1);
    }
  }

  /** Deliver an interrupt; false when no scope wanted it. */
  fire(): boolean {
    const h = this.handlers.at(-1);
    if (!h) return false;
    h();
    return true;
  }

  get active(): boolean {
    return this.handlers.length > 0;
  }
}

/** The process's real terminal. */
export function nodeIo(): Io {
  const stdin = process.stdin;
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdinIsTTY: Boolean(stdin.isTTY),
    async readStdin() {
      const chunks: Buffer[] = [];
      for await (const c of stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : (c as Buffer));
      return Buffer.concat(chunks).toString('utf8');
    },
    prompt(question) {
      if (!stdin.isTTY) return Promise.resolve(null);
      return new Promise((resolve) => {
        const rl = createInterface({ input: stdin, output: process.stderr, terminal: true });
        let settled = false;
        const finish = (v: string | null) => {
          if (settled) return;
          settled = true;
          rl.close();
          resolve(v);
        };
        rl.on('SIGINT', () => {
          process.stderr.write('\n');
          finish(null);
        });
        rl.on('close', () => finish(null));
        rl.question(question, (answer) => finish(answer));
      });
    },
    promptSecret(question) {
      if (!stdin.isTTY) return Promise.resolve(null);
      return readSecret(question);
    },
  };
}

/** Read a line in raw mode without echo (backspace works; Ctrl-C / Ctrl-D cancel). */
function readSecret(question: string): Promise<string | null> {
  const stdin = process.stdin;
  process.stderr.write(question);
  return new Promise((resolve) => {
    let value = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (v: string | null) => {
      stdin.off('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stderr.write('\n');
      resolve(v);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u0003' || ch === '\u0004') return done(null);
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** A buffer Writer for tests and captured output. */
export class BufferWriter implements Writer {
  text = '';
  constructor(
    readonly isTTY = false,
    readonly columns = 100,
  ) {}
  write(s: string): void {
    this.text += s;
  }
}

/** Scripted terminal for tests: answers prompts in order, stdin is the given text. */
export function scriptedIo(o: { answers?: string[]; stdin?: string; tty?: boolean } = {}): Io & {
  out: BufferWriter;
  errOut: BufferWriter;
  asked: string[];
} {
  const out = new BufferWriter(o.tty ?? false);
  const errOut = new BufferWriter(o.tty ?? false);
  const answers = [...(o.answers ?? [])];
  const asked: string[] = [];
  const ask = (q: string) => {
    asked.push(q);
    if (!(o.tty ?? answers.length > 0)) return Promise.resolve(null);
    const a = answers.shift();
    return Promise.resolve(a === undefined ? null : a);
  };
  return {
    stdout: out,
    stderr: errOut,
    out,
    errOut,
    asked,
    stdinIsTTY: o.tty ?? false,
    readStdin: () => Promise.resolve(o.stdin ?? ''),
    prompt: ask,
    promptSecret: ask,
  };
}
