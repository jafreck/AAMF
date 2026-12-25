import type { ManifestAdapter } from '../../contract.ts';
import { definePack, junitReporter, parseProjectXml } from '../shared.ts';
import { jvmConflictExclusions, prepareJvmMirror } from './indexing.ts';

export const mavenManifest: ManifestAdapter = {
  id: 'maven',
  supportsWorkspaceDependencies: true,
  matches: file => /(^|\/)pom\.xml$/.test(file),
  parse: text => parseProjectXml(text, false),
};

function jvm(id: string, extensions: string, aliases = '') {
  return definePack({
    id,
    extensions,
    aliases,
    manifest: mavenManifest,
    testReporters: [junitReporter],
    gitignore: ['target/'],
    testPatterns: ['**/src/test/**'],
    testFilename: /(?:Test|Spec)\.(?:java|kt|scala)$/,
    environment: { cacheEnv: { MAVEN_USER_HOME: 'maven' } },
    toolchain: { helperTools: { mvn: ['java', 'javac'] }, scriptExtensions: ['.jar'] },
    indexing: {
      scip: 'scip-java',
      metadataFiles: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
      conflictExclusions: jvmConflictExclusions,
      prepareMirror: prepareJvmMirror,
    },
    commands: { build: 'mvn -B -DskipTests compile', test: 'mvn -B test', testRunner: 'junit' },
  });
}

export const javaPack = jvm('java', 'java', 'jvm');
export const kotlinPack = jvm('kotlin', 'kt kts', 'kt');
export const scalaPack = jvm('scala', 'scala sc');
