import type { ManifestAdapter } from '../../contract.ts';
import { definePack, junitReporter, parseProjectXml } from '../shared.ts';
import { jvmConflictExclusions, prepareJvmMirror } from './indexing.ts';

export const mavenManifest: ManifestAdapter = {
  id: 'maven',
  matches: file => /(^|\/)pom\.xml$/.test(file),
  parse: text => parseProjectXml(text, false),
};

function jvm(id: string, extensions: string, aliases = '', plugin = '', runtime = '') {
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
    scaffoldFiles: {
      'pom.xml': `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>migration</groupId><artifactId>{project}</artifactId><version>0.1.0</version>
  <properties><maven.compiler.release>21</maven.compiler.release></properties>
  <dependencies>${runtime}</dependencies>
  <build><plugins>
    <plugin><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin>
    ${plugin}
  </plugins></build>
</project>
`,
    },
  });
}

export const javaPack = jvm('java', 'java', 'jvm');
export const kotlinPack = jvm(
  'kotlin',
  'kt kts',
  'kt',
  '<plugin><groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-maven-plugin</artifactId><version>2.2.0</version><extensions>true</extensions></plugin>',
  '<dependency><groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-stdlib</artifactId><version>2.2.0</version></dependency>',
);
export const scalaPack = jvm(
  'scala',
  'scala sc',
  '',
  '<plugin><groupId>net.alchim31.maven</groupId><artifactId>scala-maven-plugin</artifactId><version>4.9.2</version><executions><execution><goals><goal>compile</goal><goal>testCompile</goal></goals></execution></executions></plugin>',
  '<dependency><groupId>org.scala-lang</groupId><artifactId>scala-library</artifactId><version>2.13.16</version></dependency>',
);
