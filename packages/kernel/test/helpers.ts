import { type Db, migrate, openDb } from '@opentruffle/db';

/** Fresh in-memory database with the full schema (sqlite-vec loaded). */
export function testDb(): Db {
  const db = openDb();
  migrate(db);
  return db;
}

/** A promise with external resolve/reject. */
export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
