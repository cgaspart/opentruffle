import { type Command, numberOption } from '../command.js';
import { CliError, EXIT, errorMessage } from '../exit.js';
import { browse, type MdnsQuerier, udpQuerier } from '../mdns.js';
import { table } from '../output.js';

/** `ot scan`: find boxes on the local network (mDNS `_opentruffle._tcp`, published by Avahi). */
export const scanCommand: Command = {
  name: 'scan',
  summary: 'find opentruffle boxes on this network (mDNS)',
  maxPositionals: 0,
  description: `Lists boxes that answer for _opentruffle._tcp. Connect to one with \`ot connect <host>\`.
Boxes reached over Tailscale do not show up here; use their https://<name>.ts.net address.`,
  options: {
    timeout: { type: 'string', value: '<seconds>', description: 'how long to listen (default 3)' },
  },
  async run(ctx, a) {
    const seconds = numberOption(a, 'timeout', { min: 0.5 }) ?? 3;
    const querier = ctx.hook<MdnsQuerier>('mdnsQuerier') ?? udpQuerier;
    let found: Awaited<ReturnType<typeof browse>>;
    try {
      found = await ctx.deps.interrupts.scope((signal) => browse(querier, { timeoutMs: seconds * 1000, signal }));
    } catch (err) {
      throw new CliError(`mDNS query failed: ${errorMessage(err)}`, EXIT.tempfail);
    }
    if (ctx.json) {
      ctx.printJson({ boxes: found });
      return found.length ? EXIT.ok : EXIT.error;
    }
    if (!found.length) {
      ctx.err('no boxes found (is this machine on the same network, and is LAN access enabled on the box?)');
      return EXIT.error;
    }
    ctx.out(
      table(
        found.map((s) => [s.name, s.url, s.addresses.join(' ')]),
        ['NAME', 'URL', 'ADDRESSES'],
      ),
    );
    ctx.out('');
    ctx.out(
      `connect with: ot connect ${found[0]!.host}${found[0]!.port === 7443 ? '' : `:${found[0]!.port}`} --ca <ca.crt>`,
    );
    return EXIT.ok;
  },
};
