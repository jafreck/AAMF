import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SetupError } from '../client/session.ts';

export interface TlsFixtures {
  workerDir: string;
  serverKeyStore: string;
  trustStore: string;
  ca: string;
  clientCert: string;
  clientKey: string;
  untrustedCert: string;
  untrustedKey: string;
  serverFingerprint: string;
}

function runTool(command: string, args: string[], cwd: string): SpawnSyncReturns<string> {
  const res = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (res.error) throw new SetupError(`Failed to run ${command}: ${res.error.message}`);
  if (res.status !== 0) {
    throw new SetupError(`${command} ${args.join(' ')} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res;
}

function buildTrustStore(caPemPath: string, trustStorePath: string, workDir: string): void {
  const kt = spawnSync(
    'keytool',
    [
      '-importcert',
      '-noprompt',
      '-storetype',
      'PKCS12',
      '-alias',
      'ca',
      '-file',
      caPemPath,
      '-keystore',
      trustStorePath,
      '-storepass',
      'password',
    ],
    { cwd: workDir, encoding: 'utf8' },
  );
  if (!kt.error && kt.status === 0) return;

  const withJdkTrust = spawnSync(
    'openssl',
    [
      'pkcs12',
      '-export',
      '-nokeys',
      '-jdktrust',
      'anyExtendedKeyUsage',
      '-in',
      caPemPath,
      '-out',
      trustStorePath,
      '-passout',
      'pass:password',
    ],
    { cwd: workDir, encoding: 'utf8' },
  );
  if (!withJdkTrust.error && withJdkTrust.status === 0) return;

  runTool(
    'openssl',
    ['pkcs12', '-export', '-nokeys', '-in', caPemPath, '-out', trustStorePath, '-passout', 'pass:password'],
    workDir,
  );
}

export async function generateTlsFixtures(baseDir: string): Promise<TlsFixtures> {
  const workerDir = join(baseDir, 'tls-worker');
  const clientDir = join(baseDir, 'tls-client');
  await mkdir(workerDir, { recursive: true });
  await mkdir(clientDir, { recursive: true });

  const caKey = join(clientDir, 'ca.key.pem');
  const caCert = join(clientDir, 'ca.pem');
  const caExt = join(clientDir, 'ca.ext');
  const serverKey = join(clientDir, 'server.key.pem');
  const serverCsr = join(clientDir, 'server.csr');
  const serverCert = join(clientDir, 'server.pem');
  const serverExt = join(clientDir, 'server.ext');
  const clientKey = join(clientDir, 'client.key.pem');
  const clientCsr = join(clientDir, 'client.csr');
  const clientCert = join(clientDir, 'client.pem');
  const clientExt = join(clientDir, 'client.ext');
  const untrustedKey = join(clientDir, 'untrusted-client.key.pem');
  const untrustedCert = join(clientDir, 'untrusted-client.pem');
  const serverKeyStore = join(workerDir, 'server.jks');
  const trustStore = join(workerDir, 'truststore.jks');

  await writeFile(
    caExt,
    [
      '[req]',
      'distinguished_name=dn',
      'x509_extensions=v3_ca',
      'prompt=no',
      '[dn]',
      'CN=CelebornOracleCA',
      '[v3_ca]',
      'basicConstraints=critical,CA:TRUE',
      'keyUsage=critical,keyCertSign,cRLSign',
      'subjectKeyIdentifier=hash',
    ].join('\n') + '\n',
    'utf8',
  );
  await writeFile(
    serverExt,
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth,clientAuth',
      'subjectAltName=DNS:localhost,DNS:MyServer,IP:127.0.0.1',
    ].join('\n') + '\n',
    'utf8',
  );
  await writeFile(
    clientExt,
    ['basicConstraints=CA:FALSE', 'keyUsage=digitalSignature', 'extendedKeyUsage=clientAuth'].join('\n') + '\n',
    'utf8',
  );

  runTool('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '365', '-config', caExt], clientDir);
  runTool('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', serverKey, '-out', serverCsr, '-subj', '/CN=localhost'], clientDir);
  runTool('openssl', ['x509', '-req', '-in', serverCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', serverCert, '-days', '365', '-extfile', serverExt], clientDir);
  runTool('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', clientKey, '-out', clientCsr, '-subj', '/CN=CelebornOracleClient'], clientDir);
  runTool('openssl', ['x509', '-req', '-in', clientCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', clientCert, '-days', '365', '-extfile', clientExt], clientDir);
  runTool('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', untrustedKey, '-out', untrustedCert, '-days', '365', '-subj', '/CN=CelebornUntrustedClient'], clientDir);

  runTool(
    'openssl',
    [
      'pkcs12',
      '-export',
      '-name',
      'servercert',
      '-inkey',
      serverKey,
      '-in',
      serverCert,
      '-certfile',
      caCert,
      '-out',
      serverKeyStore,
      '-passout',
      'pass:password',
    ],
    clientDir,
  );
  buildTrustStore(caCert, trustStore, clientDir);

  const workerFiles = await readdir(workerDir);
  if (workerFiles.some(name => name.endsWith('.pem') || name.endsWith('.key'))) {
    throw new SetupError(`Worker TLS fixture directory must not contain PEM sidecars: ${workerFiles.join(', ')}`);
  }

  const serverPem = await readFile(serverCert, 'utf8');
  const serverFingerprint = new X509Certificate(serverPem).fingerprint256.replaceAll(':', '').toLowerCase();

  return {
    workerDir,
    serverKeyStore,
    trustStore,
    ca: await readFile(caCert, 'utf8'),
    clientCert: await readFile(clientCert, 'utf8'),
    clientKey: await readFile(clientKey, 'utf8'),
    untrustedCert: await readFile(untrustedCert, 'utf8'),
    untrustedKey: await readFile(untrustedKey, 'utf8'),
    serverFingerprint,
  };
}

let cachedTlsFixtures: Promise<TlsFixtures> | null = null;

export function getSharedTlsFixtures(): Promise<TlsFixtures> {
  if (!cachedTlsFixtures) {
    cachedTlsFixtures = (async () => {
      const cacheDir = await mkdtemp(join(tmpdir(), 'celeborn-oracle-tls-'));
      process.once('exit', () => {
        try {
          rmSync(cacheDir, { recursive: true, force: true });
        } catch {
          return;
        }
      });
      return generateTlsFixtures(cacheDir);
    })();
  }
  return cachedTlsFixtures;
}

export function sslPropsFor(
  keyStore: string,
  trustStore: string,
  protocol: 'TLSv1.2' | 'TLSv1.3' = 'TLSv1.3',
  modules: readonly string[] = ['push', 'fetch', 'replicate'],
): Record<string, string> {
  const props: Record<string, string> = {};
  for (const mod of modules) {
    props[`celeborn.ssl.${mod}.enabled`] = 'true';
    props[`celeborn.ssl.${mod}.protocol`] = protocol;
    props[`celeborn.ssl.${mod}.keyStore`] = keyStore;
    props[`celeborn.ssl.${mod}.keyStorePassword`] = 'password';
    props[`celeborn.ssl.${mod}.trustStore`] = trustStore;
    props[`celeborn.ssl.${mod}.trustStorePassword`] = 'password';
    props[`celeborn.ssl.${mod}.trustStoreReloadingEnabled`] = 'false';
  }
  return props;
}
