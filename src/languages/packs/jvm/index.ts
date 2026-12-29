import { defineAdapter, parseProjectXml } from '../shared.ts';
import { jvmConflictExclusions, prepareJvmMirror } from './indexing.ts';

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
      hostPathVars: ['JAVA_HOME'],
    },
  });
}

export const javaAdapter = jvmAdapter('java', 'java', 'jvm');
export const kotlinAdapter = jvmAdapter('kotlin', 'kt kts', 'kt');
export const scalaAdapter = jvmAdapter('scala', 'scala sc');
