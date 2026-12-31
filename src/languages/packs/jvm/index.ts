import { execFile } from 'node:child_process';
import { defineAdapter, parseProjectXml } from '../shared.ts';
import { jvmConflictExclusions, prepareJvmMirror } from './indexing.ts';

let cachedDarwinJavaHome: string | undefined;

function resolveDarwinJavaHome(): Promise<string | undefined> {
  if (cachedDarwinJavaHome) return Promise.resolve(cachedDarwinJavaHome);
  return new Promise(resolve => {
    execFile(
      '/usr/libexec/java_home',
      [],
      { encoding: 'utf8', timeout: 5000 },
      (error, stdout) => {
        const home = !error ? stdout.trim() : '';
        if (home) cachedDarwinJavaHome = home;
        resolve(home || undefined);
      },
    );
  });
}

export async function resolveJvmHostPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookupDarwinJavaHome: () => Promise<string | undefined> = resolveDarwinJavaHome,
): Promise<Readonly<Record<string, string>>> {
  if (env.JAVA_HOME) return { JAVA_HOME: env.JAVA_HOME };
  if (platform !== 'darwin') return {};
  const home = await lookupDarwinJavaHome();
  return home ? { JAVA_HOME: home } : {};
}

function jvmAdapter(id: string, extensions: string, aliases = '') {
  return defineAdapter({
    id,
    extensions,
    aliases,
    ignorePatterns: ['target/', 'build/', '.gradle/'],
    build: { workspace: 'mvn -B -DskipTests compile' },
    test: { workspace: 'mvn -B test' },
    scip: {
      command: 'scip-java',
      metadataFiles: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
      conflictExclusions: jvmConflictExclusions,
      prepareMirror: prepareJvmMirror,
    },
    dependencies: {
      matches: file => /(^|\/)pom\.xml$/.test(file),
      parse: text => parseProjectXml(text, false),
    },
    env: {
      cache: { MAVEN_USER_HOME: 'maven' },
      sharedCache: { MAVEN_USER_HOME: 'maven' },
      resolveHostPaths: resolveJvmHostPaths,
    },
  });
}

export const javaAdapter = jvmAdapter('java', 'java', 'jvm');
export const kotlinAdapter = jvmAdapter('kotlin', 'kt kts', 'kt');
export const scalaAdapter = jvmAdapter('scala', 'scala sc');
