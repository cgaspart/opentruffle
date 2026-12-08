import { createDecipheriv, createECDH, type ECDH, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { SCRIPT } from '../../packages/devworld/src/persona.ts';
import { type CapturedPush, CONTROL, composer, expect, send, test } from './fixtures.ts';

/**
 * Web Push end to end (§3.5, §5.4): the PWA subscribes this device from Settings, an approval in
 * Convo makes the real notifier encrypt and send a push (RFC 8291 aes128gcm, VAPID) to the stack's
 * mock push service, and the decrypted message delivered to the service worker shows a
 * notification. Headless Chromium has no push service, so `PushManager.subscribe` is replaced by
 * one that returns a subscription whose keys the test holds; everything else is real.
 *
 * Chromium only: delivering to the service worker uses the DevTools protocol.
 */

const b64url = (b: Buffer) => b.toString('base64url');

/** The user agent's side of a subscription: a P-256 key pair and the auth secret. */
interface Keys {
  ecdh: ECDH;
  auth: Buffer;
}

/** RFC 8291 + RFC 8188 (aes128gcm, one record): what a browser does with a received push. */
function decryptPush(body: Buffer, keys: Keys): string {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  expect(record.length).toBeLessThanOrEqual(rs);
  const uaPublic = keys.ecdh.getPublicKey();
  const secret = keys.ecdh.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', secret, keys.auth, info, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  // The last record ends with the 0x02 delimiter, then zero padding.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end], 'last-record delimiter').toBe(2);
  return padded.subarray(0, end).toString('utf8');
}

test.describe('push notifications', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'delivers to the service worker over CDP');

  test('an approval reaches this device as an encrypted push and a notification', async ({
    page,
    context,
    baseURL,
    stack,
  }) => {
    const keys: Keys = { ecdh: createECDH('prime256v1'), auth: randomBytes(16) };
    keys.ecdh.generateKeys();
    const sub = randomUUID();
    const endpoint = `${CONTROL}/push/${sub}`;
    await context.grantPermissions(['notifications'], { origin: baseURL! });
    await page.addInitScript(
      ({ endpoint, p256dh, auth }) => {
        let current: PushSubscription | null = null;
        const make = (): PushSubscription => {
          const keysJson = { p256dh, auth };
          const raw = (s: string) => {
            const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
            return Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
          };
          return {
            endpoint,
            expirationTime: null,
            options: { userVisibleOnly: true, applicationServerKey: null },
            getKey: (name: PushEncryptionKeyName) => raw(name === 'p256dh' ? p256dh : auth),
            toJSON: () => ({ endpoint, expirationTime: null, keys: keysJson }),
            unsubscribe: async () => {
              current = null;
              return true;
            },
          } as unknown as PushSubscription;
        };
        PushManager.prototype.subscribe = async function subscribe() {
          current ??= make();
          return current;
        };
        PushManager.prototype.getSubscription = async function getSubscription() {
          return current;
        };
        PushManager.prototype.permissionState = async function permissionState() {
          return 'granted';
        };
      },
      { endpoint, p256dh: b64url(keys.ecdh.getPublicKey()), auth: b64url(keys.auth) },
    );

    await stack.signIn();
    await page.goto('/settings/notifications');
    // It is the middle of the night for the persona more often than not: quiet hours off.
    const quiet = page.getByRole('switch', { name: 'Quiet hours' });
    await expect(quiet).toBeVisible();
    if ((await quiet.getAttribute('aria-checked')) === 'true') await quiet.click();
    await expect(quiet).toHaveAttribute('aria-checked', 'false');

    const panel = page.getByTestId('this-device-push');
    await panel.getByRole('button', { name: 'Turn on' }).click();
    await expect(panel.getByText('Notifications are on')).toBeVisible();
    const devices = (await (await page.request.get('/api/devices')).json()) as {
      devices: { current?: boolean; has_push: boolean; notify: boolean }[];
    };
    expect(devices.devices.find((d) => d.current)).toMatchObject({ has_push: true, notify: true });

    // An approval in Convo: the run pauses and the notifier pushes "Approval needed".
    await page.goto('/convo');
    await expect(composer(page)).toBeVisible();
    await send(page, SCRIPT.approvalAsk);
    await expect(page.getByTestId('approval')).toHaveAttribute('data-state', 'pending');
    let push: CapturedPush | undefined;
    await expect
      .poll(async () => {
        push = (await stack.pushes()).find((p) => p.subscription === sub);
        return push !== undefined;
      })
      .toBe(true);
    expect(push!.headers['content-encoding']).toBe('aes128gcm');
    expect(push!.headers.urgency).toBe('high');
    expect(push!.headers.authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    expect(Number(push!.headers.ttl)).toBeGreaterThan(0);

    const plaintext = decryptPush(Buffer.from(push!.body, 'base64'), keys);
    const message = JSON.parse(plaintext) as { notification: { title: string; body: string; navigate: string } };
    expect(message.notification.title).toBe('Approval needed');
    expect(message.notification.body).toContain(SCRIPT.approvalTool);
    expect(new URL(message.notification.navigate).pathname).toBe('/convo');

    // Hand the decrypted message to the service worker, as the browser's push service would.
    const cdp = await context.newCDPSession(page);
    const registrations: { registrationId: string; scopeURL: string; isDeleted: boolean }[] = [];
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => registrations.push(...e.registrations));
    await cdp.send('ServiceWorker.enable');
    let registrationId = '';
    await expect
      .poll(() => {
        registrationId =
          registrations.find((r) => !r.isDeleted && r.scopeURL.startsWith(baseURL!))?.registrationId ?? '';
        return registrationId;
      })
      .not.toBe('');
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin: new URL(baseURL!).origin,
      registrationId,
      data: plaintext,
    });
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const reg = await navigator.serviceWorker.ready;
          return (await reg.getNotifications()).map((n) => ({ title: n.title, body: n.body }));
        }),
      )
      .toContainEqual({ title: 'Approval needed', body: message.notification.body });
  });
});
