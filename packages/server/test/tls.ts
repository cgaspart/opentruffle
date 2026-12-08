import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { caFingerprint } from '../src/system.js';

/** openssl is on every dev machine and CI image; the LAN TLS tests need it to mint certificates. */
export const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const openssl = (args: string[], cwd: string) => execFileSync('openssl', args, { cwd, stdio: 'pipe' });

export interface TestPki {
  dir: string;
  /** The CA certificate (PEM) and its path. */
  caPem: string;
  caFile: string;
  /** SHA-256 of the CA's DER, as RemoteStatus.lan_ca_sha256 reports it. */
  caSha256: string;
  /**
   * Issue a server certificate signed by the CA (SANs: opentruffle.local, 127.0.0.1) into
   * `<dir>/<name>.crt` and `<dir>/<name>.key`.
   */
  issue(name: string, o?: { cn?: string }): { cert: string; key: string; certPem: string };
}

/**
 * A throwaway local CA, laid out as the installer does (deploy/lib/units.sh ot_lan_cert_ensure):
 * `ca.crt` next to the server certificate, so SystemService.lanCaPath() finds it.
 */
export function createTestPki(dir: string): TestPki {
  mkdirSync(dir, { recursive: true });
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  openssl(
    [
      'req',
      '-x509',
      ...ec,
      '-keyout',
      'ca.key',
      '-out',
      'ca.crt',
      '-days',
      '30',
      '-subj',
      '/CN=opentruffle test CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ],
    dir,
  );
  writeFileSync(
    join(dir, 'server.ext'),
    'subjectAltName=DNS:opentruffle.local,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n',
  );
  const caFile = join(dir, 'ca.crt');
  const caPem = readFileSync(caFile, 'utf8');
  let serial = 1;
  return {
    dir,
    caPem,
    caFile,
    caSha256: caFingerprint(caPem),
    issue(name, o = {}) {
      openssl(
        ['req', ...ec, '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${o.cn ?? 'opentruffle.local'}`],
        dir,
      );
      openssl(
        [
          'x509',
          '-req',
          '-in',
          `${name}.csr`,
          '-CA',
          'ca.crt',
          '-CAkey',
          'ca.key',
          '-set_serial',
          String(serial++),
          '-out',
          `${name}.crt`,
          '-days',
          '30',
          '-extfile',
          'server.ext',
        ],
        dir,
      );
      const cert = join(dir, `${name}.crt`);
      return { cert, key: join(dir, `${name}.key`), certPem: readFileSync(cert, 'utf8') };
    },
  };
}
