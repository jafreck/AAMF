import type { LanguagePackMetadata } from '../types.js';
import { managedApiSyntax, preprocessorDirective } from '../api-syntax.js';
import { managedDeclarationSymbol, sourceSymbolTerms } from '../symbol-patterns.js';
import { dotnetTestOutput } from '../test-reporters.js';

/** Managed-runtime and functional built-in Language Pack metadata (C#, Java, Kotlin, Scala, Elixir, Haskell, Dart). */
export const MANAGED_LANGUAGE_PACKS: readonly LanguagePackMetadata[] = [
  {
    id: 'csharp',
    apiSyntax: managedApiSyntax,
    extractDeclarationSymbol: managedDeclarationSymbol,
    buildProfileDirective: preprocessorDirective,
    testOutputs: [dotnetTestOutput],
    testPathPatterns: [/Tests?\.cs$/],
    lintSuppression: /^\s*#pragma\s+warning\s+disable\b/i,
    riskSyntax: {
      ffiContext: /\b(?:HRESULT|GUID|IUnknown)\b/,
      concurrencyUnsafeOrPlatform: /\b(?:unsafe\b|DllImport\b|LibraryImport\b|Marshal\.)/,
    },
    aliases: ['c#', 'cs'],
    sourceExtension: '.cs',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 5,
    manifestNames: [],
    manifestExtensions: ['.csproj', '.fsproj', '.vbproj', '.sln'],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['bin/**', 'obj/**'],
    scipIndexers: ['scip-dotnet'],
    gitignoreSection: `# .NET build output
bin/
obj/
**/bin/
**/obj/
out/

# NuGet
*.nupkg
.nuget/
packages/
project.lock.json

# User / IDE
*.user
*.suo
*.userprefs
*.rsuser
*.DotSettings.user

# Build results / debug
*.dll
*.exe
*.pdb
*.ilk
*.exp
*.lib
*.cache
*.manifest

# Publish
publish/`,
    promptHints: {
      compilationUnitExample: 'src/Core (one .csproj per unit inside a root .sln)',
      testPlacement: 'Create `*Tests.cs` files under a test project directory.',
      idiomsNote: 'Use GC-managed types, nullable reference types, exceptions, `IDisposable`, and BCL collections.',
      moduleLayoutNote: 'Organize types into namespaces matching the project directory structure and avoid conflicting assembly entry points.',
      stubSyntax: '`throw new NotImplementedException()`',
    },
    defaultCommands: {
      build: 'dotnet build',
      test: 'dotnet test',
      unitBuild: 'dotnet build {unit}',
      unitTest: 'dotnet test {unit}',
      format: 'dotnet format',
    },
    cacheSeed: {
      envVar: 'NUGET_PACKAGES',
      seedSubdir: 'nuget-packages',
      lockfiles: ['packages.lock.json', 'Directory.Packages.props'],
    },
    policyPatterns: {
      sourceConcurrencyPatterns: [sourceSymbolTerms('async', 'await', 'unsafe', 'extern', 'volatile', 'Thread',
        'Mutex', 'Semaphore', 'Interlocked', 'DllImport', 'LibraryImport')],
      stubPatterns: [
        '\\bthrow\\s+new\\s+NotImplementedException\\b',
      ],
      ffiPatterns: [
        '\\[\\s*DllImport\\b',
        '\\[\\s*LibraryImport\\b',
        '\\bNativeLibrary\\.Load\\b',
      ],
      prohibitedDepsManifestKey: 'PackageReference',
    },
  },
  {
    id: 'java',
    apiSyntax: managedApiSyntax,
    extractDeclarationSymbol: managedDeclarationSymbol,
    testPathPatterns: [/Tests?\.java$/],
    aliases: [],
    sourceExtension: '.java',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: ['.gradle', '.mvn'],
    buildOutputMarkers: [{ dir: 'target', markerFiles: ['pom.xml'] }],
    targetIndexExcludeGlobs: ['target/**', 'build/**'],
    scipIndexers: ['scip-java'],
    gitignoreSection: `# Compiled class files
*.class

# Package files
*.jar
*.war
*.ear
*.nar

# Build systems
target/
build/
.gradle/
!gradle/wrapper/gradle-wrapper.jar

# Eclipse
.metadata/
.classpath
.project
.settings/
bin/

# IntelliJ
*.iml
.idea/
out/

# Maven
pom.xml.tag
pom.xml.releaseBackup
pom.xml.versionsBackup
pom.xml.next
release.properties

# Annotation processing
.apt_generated/
.factorypath`,
    promptHints: {
      compilationUnitExample: 'modules/core (one Maven/Gradle module per unit)',
      testPlacement: 'Create `*Test.java` files under `src/test/java/` mirroring the package path.',
      idiomsNote: 'Use Java standard library collections, records/interfaces, checked or unchecked exceptions as appropriate, and try-with-resources.',
      moduleLayoutNote: 'Match package declarations to directory paths under `src/main/java/` with one top-level public type per file.',
      stubSyntax: '`throw new UnsupportedOperationException("unimplemented")`',
    },
    defaultCommands: {
      build: 'mvn -B compile',
      test: 'mvn -B test',
      unitBuild: 'mvn -B -pl {unit} compile',
      unitTest: 'mvn -B -pl {unit} test',
    },
    policyPatterns: {
      sourceConcurrencyPatterns: [sourceSymbolTerms('synchronized', 'volatile', 'Thread', 'Executor',
        'Semaphore', 'concurrent', 'Unsafe')],
      stubPatterns: [
        '\\bthrow\\s+new\\s+UnsupportedOperationException\\b',
      ],
      ffiPatterns: [
        '\\bSystem\\.loadLibrary\\b',
        '\\bSystem\\.load\\b',
        '\\bcom\\.sun\\.jna\\b',
        '\\bjava\\.lang\\.foreign\\b',
      ],
      prohibitedDepsManifestKey: 'dependencies',
    },
  },
  {
    id: 'kotlin',
    aliases: ['kt'],
    sourceExtension: '.kt',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: ['.gradle'],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['build/**'],
    scipIndexers: ['scip-java'],
    gitignoreSection: `# Compiled class files
*.class

# Package files
*.jar
*.war
*.ear

# Gradle
.gradle/
build/
!gradle/wrapper/gradle-wrapper.jar

# IntelliJ
*.iml
.idea/
out/

# Kotlin-specific
.kotlin/`,
    promptHints: {
      compilationUnitExample: 'modules/core (one Gradle subproject per unit)',
      testPlacement: 'Create `*Test.kt` files under `src/test/kotlin/` mirroring the package path.',
      idiomsNote: 'Use Kotlin null-safety, data classes, sealed hierarchies, extension functions, and standard library collections.',
      stubSyntax: '`TODO("unimplemented")`',
    },
    defaultCommands: {
      build: './gradlew compileKotlin',
      test: './gradlew test',
      unitBuild: './gradlew :{unit}:compileKotlin',
      unitTest: './gradlew :{unit}:test',
    },
    policyPatterns: {
      sourceConcurrencyPatterns: [sourceSymbolTerms('suspend', 'CoroutineScope', 'Mutex', 'withContext', 'launch', 'async', 'await')],
      stubPatterns: [
        '\\bTODO\\s*\\(',
      ],
      ffiPatterns: [
        '\\bSystem\\.loadLibrary\\b',
        '\\bcom\\.sun\\.jna\\b',
      ],
      prohibitedDepsManifestKey: 'dependencies',
    },
  },
  {
    id: 'scala',
    aliases: [],
    sourceExtension: '.scala',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['build.sbt'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['target/**'],
    gitignoreSection: `# sbt
target/
project/target/
project/project/

# Metals / Bloop
.bloop/
.metals/
.bsp/

# Compiled
*.class
*.jar

# IntelliJ
.idea/
*.iml
out/`,
  },
  {
    id: 'elixir',
    aliases: ['ex'],
    sourceExtension: '.ex',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['mix.exs'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['_build/**', 'deps/**'],
    gitignoreSection: `# Build / deps
_build/
deps/

# Generated on crash
erl_crash.dump

# Mix archives
*.ez

# Cover
cover/

# Dialyzer
.dialyzer/`,
  },
  {
    id: 'haskell',
    aliases: ['hs'],
    sourceExtension: '.hs',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['stack.yaml', 'cabal.project'],
    manifestExtensions: ['.cabal'],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['.stack-work/**', 'dist-newstyle/**'],
    gitignoreSection: `# Stack / Cabal
.stack-work/
dist/
dist-newstyle/
cabal-dev/

# Compiled
*.hi
*.o
*.dyn_hi
*.dyn_o
*.p_hi
*.p_o`,
  },
  {
    id: 'dart',
    aliases: ['flutter'],
    sourceExtension: '.dart',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['pubspec.yaml'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['.dart_tool/**', 'build/**'],
    gitignoreSection: `# Dart / Flutter
.dart_tool/
.packages
build/
pubspec.lock

# Flutter-specific
.flutter-plugins
.flutter-plugins-dependencies
*.iml

# Coverage
coverage/`,
  },
];
