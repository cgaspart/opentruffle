/// <reference types="vite/client" />

/**
 * `@opentruffle/shared` interfaces mention Node's `Buffer` in server-only signatures (SpeechApi).
 * The PWA never touches them, but typechecking the shared sources in a DOM program needs the name
 * to exist. A byte-array alias is the structural truth for our purposes.
 */
declare global {
  interface Buffer extends Uint8Array {}
}

export {};
