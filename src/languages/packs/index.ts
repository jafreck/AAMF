import type { LanguagePack, ManifestAdapter, TestReporter } from '../contract.ts';
import { cPack, cppPack, objectiveCPack } from './native/index.ts';
import { rustPack } from './rust/index.ts';
import { csharpPack } from './dotnet.ts';
import { javaPack, kotlinPack, scalaPack } from './jvm/index.ts';
import { dartPack, elixirPack, haskellPack, luaPack, rPack, rubyPack, swiftPack, zigPack } from './declarative.ts';
import { goPack } from './go/index.ts';
import { javascriptPack, typescriptPack } from './node/index.ts';
import { pythonPack } from './python/index.ts';
import { phpPack } from './php.ts';
import { jsonReporter, junitReporter } from './shared.ts';

export const builtins: readonly LanguagePack[] = [
  cPack,
  cppPack,
  objectiveCPack,
  rustPack,
  zigPack,
  csharpPack,
  javaPack,
  kotlinPack,
  scalaPack,
  elixirPack,
  haskellPack,
  dartPack,
  goPack,
  typescriptPack,
  javascriptPack,
  pythonPack,
  swiftPack,
  rubyPack,
  phpPack,
  luaPack,
  rPack,
];

export const manifestRegistry: ReadonlyMap<string, ManifestAdapter> = new Map(
  builtins.flatMap(pack => pack.manifest ? [[pack.manifest.id, pack.manifest] as const] : []),
);

export const reporterRegistry: ReadonlyMap<string, TestReporter> = new Map([
  [jsonReporter.id, jsonReporter],
  [junitReporter.id, junitReporter],
  ...builtins.flatMap(pack => (pack.testReporters ?? []).map(reporter => [reporter.id, reporter] as const)),
]);

export const manifestIds = [...manifestRegistry.keys()];
export const reporterIds = [...reporterRegistry.keys()];
