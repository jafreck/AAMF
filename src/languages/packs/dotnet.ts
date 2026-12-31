import { defineAdapter, parseProjectXml } from './shared.ts';

export const csharpAdapter = defineAdapter({
  id: 'csharp',
  extensions: 'cs csx',
  aliases: 'c# cs dotnet .net',
  ignorePatterns: ['obj/', 'bin/', 'TestResults/'],
  build: { workspace: 'dotnet build' },
  test: { workspace: 'dotnet test' },
  lockfile: { files: ['packages.lock.json'] },
  scip: {
    command: 'scip-dotnet',
    metadataFiles: ['global.json'],
    matchesMetadata: fileName => /\.(?:sln|csproj|props|targets)$/.test(fileName),
  },
  dependencies: {
    matches: file => file.endsWith('.csproj'),
    parse: text => parseProjectXml(text, true),
  },
  env: {
    cache: { NUGET_PACKAGES: 'nuget', DOTNET_CLI_HOME: 'dotnet' },
    sharedCache: { NUGET_PACKAGES: 'nuget' },
  },
});
