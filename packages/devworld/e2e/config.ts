/**
 * Constants shared by the e2e stack (stack.ts) and the Playwright journeys in tests/e2e. Kept in
 * their own module so importing them never starts the stack.
 */

/** Core HTTP port the browser uses. */
export const E2E_PORT = Number(process.env.E2E_PORT ?? 7480);
/** The stack's control server (reset, push capture, state). */
export const E2E_CONTROL_PORT = Number(process.env.E2E_CONTROL_PORT ?? 7481);
/** The passphrase of the `ready` box. */
export const E2E_PASSPHRASE = 'devworld e2e passphrase';
