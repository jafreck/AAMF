import { defineAdapter } from './shared.ts';

function nativeAdapter(id: string, extensions: string, aliases: string, withScip: boolean) {
  return defineAdapter({
    id,
    extensions,
    aliases,
    ignorePatterns: ['build/'],
    build: { workspace: 'cmake -S . -B build && cmake --build build' },
    test: { workspace: 'ctest --test-dir build --output-on-failure' },
    scip: withScip
      ? {
          command: 'scip-clang',
          requiresCompilationDb: args => args.some(arg => arg.includes('{compdb}')),
          compilationDbFile: 'compile_commands.json',
        }
      : undefined,
    env: { cache: { CCACHE_DIR: 'ccache' } },
  });
}

export const cAdapter = nativeAdapter('c', 'c h', '', true);
export const cppAdapter = nativeAdapter('cpp', 'cpp cc cxx c++ h hpp hh hxx ipp inl', 'c++ cxx', true);
export const objectiveCAdapter = nativeAdapter('objective-c', 'm mm h', 'objc objectivec', false);
