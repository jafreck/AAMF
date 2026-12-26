import type { LanguageAdapter } from '../contract.ts';
import {
  dartAdapter,
  elixirAdapter,
  haskellAdapter,
  luaAdapter,
  rAdapter,
  rubyAdapter,
  swiftAdapter,
  zigAdapter,
} from './declarative.ts';
import { csharpAdapter } from './dotnet.ts';
import { goAdapter } from './go.ts';
import { javaAdapter, kotlinAdapter, scalaAdapter } from './jvm/index.ts';
import { cAdapter, cppAdapter, objectiveCAdapter } from './native.ts';
import { javascriptAdapter, typescriptAdapter } from './node.ts';
import { phpAdapter } from './php.ts';
import { pythonAdapter } from './python.ts';
import { rustAdapter } from './rust.ts';

export const builtins: readonly LanguageAdapter[] = [
  cAdapter,
  cppAdapter,
  objectiveCAdapter,
  rustAdapter,
  zigAdapter,
  csharpAdapter,
  javaAdapter,
  kotlinAdapter,
  scalaAdapter,
  elixirAdapter,
  haskellAdapter,
  dartAdapter,
  goAdapter,
  typescriptAdapter,
  javascriptAdapter,
  pythonAdapter,
  swiftAdapter,
  rubyAdapter,
  phpAdapter,
  luaAdapter,
  rAdapter,
];
