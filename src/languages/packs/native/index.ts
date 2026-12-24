import { definePack, junitReporter } from '../shared.ts';

function nativePack(id: string, extensions: string, aliases: string, compiler: string) {
  const source = `src/library.${extensions.split(' ')[0]}`;
  return definePack({
    id,
    extensions,
    aliases,
    gitignore: ['build/'],
    unitRootBarrels: ['CMakeLists.txt'],
    testReporters: [junitReporter],
    environment: { cacheEnv: { CCACHE_DIR: 'ccache' } },
    toolchain: { helperTools: { cmake: ['cc', 'c++'] } },
    indexing: {
      scip: compiler === 'OBJC' ? undefined : 'scip-clang',
      requiresCompilationDb: args => args.some(arg => arg.includes('{compdb}')),
      compilationDbFile: 'compile_commands.json',
    },
    commands: {
      build: 'cmake -S . -B build && cmake --build build',
      test: 'ctest --test-dir build --output-on-failure',
      testRunner: 'junit',
    },
    scaffoldFiles: {
      'CMakeLists.txt': `cmake_minimum_required(VERSION 3.31)\nproject({project} LANGUAGES ${compiler})\nenable_testing()\nadd_library({project} STATIC ${source})\n`,
      [source]: '/* Library translation unit. */\n',
    },
  });
}

export const cPack = nativePack('c', 'c h', '', 'C');
export const cppPack = nativePack('cpp', 'cpp cc cxx c++ h hpp hh hxx ipp inl', 'c++ cxx', 'CXX');
export const objectiveCPack = nativePack('objective-c', 'm mm h', 'objc objectivec', 'OBJC');
