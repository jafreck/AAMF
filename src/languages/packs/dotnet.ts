import type { ManifestAdapter, TestReporter } from '../contract.ts';
import { definePack, envReference, parseProjectXml, xmlSuiteTotals } from './shared.ts';

export const dotnetManifest: ManifestAdapter = {
  id: 'dotnet',
  matches: file => file.endsWith('.csproj'),
  parse: text => parseProjectXml(text, true),
};

export const dotnetReporter: TestReporter = {
  id: 'dotnet',
  prepareCommand(command) {
    if (/[;&|`$<>\n]/.test(command)) return command;
    const prefix = command.trim();
    if (!/^dotnet test\b/.test(prefix)) return command;
    const logger = /(?:--logger|-l)\b/.test(command) ? '' : ' --logger trx';
    const directory = command.includes('--results-directory') ? '' : ` --results-directory "${envReference('AAMF_TEST_REPORT_DIR')}"`;
    return command + logger + directory;
  },
  async parse(job, _stdout, _stderr, reportsDir) {
    return xmlSuiteTotals(job, true, reportsDir);
  },
};

export const csharpPack = definePack({
  id: 'csharp',
  extensions: 'cs csx',
  aliases: 'c# cs dotnet .net',
  lockfiles: ['packages.lock.json'],
  gitignore: ['obj/', 'bin/', 'TestResults/'],
  testFilename: /Tests?\.cs$/,
  manifest: dotnetManifest,
  testReporters: [dotnetReporter],
  toolchain: { interpreters: ['dotnet'], scriptExtensions: ['.dll'] },
  indexing: {
    scip: 'scip-dotnet',
    metadataFiles: ['global.json'],
    matchesMetadata: fileName => /\.(?:sln|csproj|props|targets)$/.test(fileName),
  },
  environment: { cacheEnv: { NUGET_PACKAGES: 'nuget', DOTNET_CLI_HOME: 'dotnet' } },
  commands: { build: 'dotnet build', test: 'dotnet test', testRunner: 'dotnet' },
  scaffoldFiles: {
    'Library.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <AssemblyName>{project}</AssemblyName>
  </PropertyGroup>
</Project>
`,
  },
});
