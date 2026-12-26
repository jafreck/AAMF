#!/usr/bin/env node
import { access, mkdir, mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const pinnedCommit = '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23';

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
    if (key === '--skip-build') { result.skipBuild = true; continue; }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    result[key.slice(2)] = value;
    index += 1;
  }
  return result;
}

function requireOption(args, name) {
  if (!args[name]) throw new Error(`Missing --${name}`);
  return args[name];
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: 'pipe', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}):\n${result.stderr}\n${result.stdout}`);
  }
  return result;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = server.address().port;
  await new Promise(resolveClose => server.close(resolveClose));
  return port;
}

async function findFile(root, name) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const found = await findFile(path, name);
      if (found) return found;
    } else if (entry.name === name) return path;
  }
  return null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const source = resolve(requireOption(args, 'source'));
  const bundle = resolve(requireOption(args, 'bundle'));
  const work = await mkdtemp(join(tmpdir(), 'celeborn-capture-'));
  try {
    const commit = run('git', ['-C', source, 'rev-parse', 'HEAD']).stdout.trim();
    if (commit !== pinnedCommit) throw new Error(`Source checkout is not at ${pinnedCommit}: ${commit}`);
    const dirty = run('git', ['-C', source, 'status', '--porcelain', '--untracked-files=no']).stdout.trim();
    if (dirty) throw new Error(`Pinned source checkout has tracked modifications:\n${dirty}`);
    if (args.scenarios !== undefined) throw new Error('--scenarios is not supported; capture requires all scenarios');
    if (!args.skipBuild) {
      console.log('Building pinned Celeborn Worker test classpath with Maven...');
      run('mvn', ['-q', '-DskipTests', '-pl', 'worker', '-am', 'package'], { cwd: source, stdio: 'inherit' });
    }
    const fixturesDir = join(work, 'fixtures', 'tls');
    await mkdir(fixturesDir, { recursive: true });
    const sourceSsl = join(source, 'common', 'src', 'test', 'resources', 'ssl');
    for (const name of ['server.jks', 'server_another.jks', 'truststore.jks', 'truststore-without-ca.jks']) {
      run('keytool', [
        '-importkeystore',
        '-srckeystore', join(sourceSsl, name),
        '-srcstorepass', 'password',
        '-destkeystore', join(fixturesDir, name),
        '-deststoretype', 'PKCS12',
        '-deststorepass', 'password',
        '-J-Dkeystore.pkcs12.certPbeAlgorithm=PBEWithHmacSHA256AndAES_256',
        '-J-Dkeystore.pkcs12.keyPbeAlgorithm=PBEWithHmacSHA256AndAES_256',
        '-J-Dkeystore.pkcs12.macAlgorithm=HmacPBESHA256',
        '-noprompt',
      ]);
    }
    for (const [store, alias, name] of [
      ['truststore.jks', 'cacert', 'ca.pem'],
      ['truststore.jks', 'cacertanother', 'ca-another.pem'],
      ['server.jks', 'servercert', 'server.pem'],
      ['server_another.jks', 'servercert', 'server-another.pem'],
    ]) {
      const exported = run('keytool', ['-exportcert', '-rfc', '-alias', alias,
        '-keystore', join(fixturesDir, store), '-storepass', 'password']);
      await writeFile(join(fixturesDir, name), exported.stdout);
    }
    for (const [store, keyName] of [['server.jks', 'server.key.pem'],
      ['server_another.jks', 'server-another.key.pem']]) {
      const p12 = run('openssl', ['pkcs12', '-in', join(fixturesDir, store), '-nocerts', '-nodes',
        '-passin', 'pass:password']).stdout;
      const key = spawnSync('openssl', ['pkey'], { encoding: 'utf8', input: p12 });
      if (key.status !== 0) throw new Error(`openssl pkey failed: ${key.stderr}`);
      await writeFile(join(fixturesDir, keyName), key.stdout);
    }
    const scalaRoot = join(homedir(), '.m2', 'repository', 'org', 'scala-lang');
    const scalaVersion = '2.12.18';
    const scalaCompiler = join(scalaRoot, 'scala-compiler', scalaVersion, `scala-compiler-${scalaVersion}.jar`);
    const scalaLibrary = join(scalaRoot, 'scala-library', scalaVersion, `scala-library-${scalaVersion}.jar`);
    const scalaReflect = join(scalaRoot, 'scala-reflect', scalaVersion, `scala-reflect-${scalaVersion}.jar`);
    for (const jar of [scalaCompiler, scalaLibrary, scalaReflect]) await access(jar, constants.R_OK);
    const m2 = join(homedir(), '.m2', 'repository');
    const codecJars = [];
    for (const name of ['lz4-java-1.10.4.jar', 'zstd-jni-1.5.7-1.jar', 'snappy-java-1.1.10.5.jar']) {
      const found = await findFile(m2, name);
      if (!found) throw new Error(`Missing JVM codec dependency in the local Maven repository: ${name}`);
      codecJars.push(found);
    }
    const moduleClasses = [
      'worker/target/test-classes', 'worker/target/classes',
      'master/target/test-classes', 'master/target/classes',
      'client/target/test-classes', 'client/target/classes',
      'service/target/test-classes', 'service/target/classes',
      'common/target/test-classes', 'common/target/classes',
      'spi/target/test-classes', 'spi/target/classes',
      'multipart-uploader/multipart-uploader-s3/target/classes',
      'multipart-uploader/multipart-uploader-oss/target/classes',
    ].map(relativePath => join(source, relativePath));
    const projectClasspath = [
      ...moduleClasses,
      join(source, 'worker/target/scala-2.12/jars/*'),
      join(source, 'master/target/celeborn-master_2.12-0.7.0.jar'),
      join(source, 'client/target/celeborn-client_2.12-0.7.0.jar'),
      ...codecJars,
    ].join(':');
    const classes = join(work, 'classes');
    await mkdir(classes, { recursive: true });
    run('java', ['-cp', [scalaCompiler, scalaLibrary, scalaReflect].join(':'), 'scala.tools.nsc.Main',
      '-classpath', projectClasspath, '-d', classes, join(here, 'CelebornControl.scala')], { stdio: 'inherit' });
    const runtimeClasspath = [classes, projectClasspath].join(':');
    const jvmFlags = [
      '-Xmx2g', '--add-opens=java.base/java.nio=ALL-UNNAMED',
      '--add-opens=java.base/java.lang=ALL-UNNAMED', '--add-opens=java.base/java.util=ALL-UNNAMED',
      '--add-exports=java.base/jdk.internal.misc=ALL-UNNAMED',
      '--add-opens=java.base/jdk.internal.misc=ALL-UNNAMED',
      '--add-exports=java.base/sun.nio.ch=ALL-UNNAMED',
      '--add-opens=java.base/sun.nio.ch=ALL-UNNAMED',
    ];
    const scenarios = [
      'reduce-none', 'reduce-lz4', 'reduce-zstd', 'reduce-sort-fetch', 'map-credit-fetch',
      'reduce-memory-hdd', 'rest-metrics', 'replication-two-workers', 'drain-graceful-exit',
      'crash-recovery', 'ha-master-failover', 'tls-transport', 'sasl-auth',
    ];
    const captures = [];
    for (const scenario of scenarios) {
      const runs = [];
      for (const label of ['a', 'b']) {
        const directory = join(work, `${scenario}-${label}`);
        const out = join(directory, 'out');
        const storage = join(directory, 'storage');
        await mkdir(out, { recursive: true });
        await mkdir(storage, { recursive: true });
        const masterPort = await freePort();
        console.log(`Running JVM control scenario ${scenario} run ${label} (master port ${masterPort})...`);
        const logs = spawnSync('java', [...jvmFlags, '-cp', runtimeClasspath,
          'org.apache.celeborn.oracle.CelebornControl', out, storage, String(masterPort), scenario,
          fixturesDir], {
          cwd: source, encoding: 'utf8', env: { ...process.env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1' },
          stdio: 'pipe', timeout: 900000,
        });
        if (logs.status !== 0) {
          throw new Error(`JVM control scenario ${scenario} run ${label} failed (${logs.status}):\n${logs.stderr}\n${logs.stdout}`);
        }
        runs.push(out);
      }
      captures.push({ scenario, runA: runs[0], runB: runs[1] });
    }
    const capturesFile = join(work, 'captures.json');
    await writeFile(capturesFile, JSON.stringify(captures));
    const builderArgs = [join(here, 'build-baseline.mjs'),
      '--captures', capturesFile, '--source', source, '--bundle', bundle,
      '--fixtures', fixturesDir];
    if (args.skipBuild) builderArgs.push('--skip-build');
    run(process.execPath, builderArgs, { stdio: 'inherit' });
    console.log(`JVM control baseline rebuilt at ${bundle}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error.message); process.exitCode = 2; });
