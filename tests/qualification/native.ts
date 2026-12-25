#!/usr/bin/env node
import { respond } from './fixture.ts';

respond({
  architecture: 'C library', entry: 'src/library.c',
  scaffold: {
    'CMakeLists.txt': `cmake_minimum_required(VERSION 3.21)
project(qualification LANGUAGES C)
enable_testing()
add_library(qualification STATIC src/library.c)
`,
    'src/library.c': '/* Library translation unit. */\n',
  },
  task: {
    'src/library.c': 'double twice(double n) { return n + n; }\n',
    'tests/positive.c': 'double twice(double); int main(void) { return twice(9) != 18; }\n',
    'CMakeLists.txt': `cmake_minimum_required(VERSION 3.21)
project(qualification LANGUAGES C)
enable_testing()
add_library(qualification STATIC src/library.c)
file(GLOB cases tests/*.c)
foreach(path IN LISTS cases)
  get_filename_component(name "\${path}" NAME_WE)
  add_executable("\${name}" "\${path}")
  target_link_libraries("\${name}" PRIVATE qualification)
  add_test(NAME "\${name}" COMMAND "\${name}")
endforeach()
`,
  },
  tests: { 'tests/public.c': 'double twice(double); int main(void) { return twice(-0.5) != -1; }\n' },
  docs: 'Build with `cmake -S . -B build && cmake --build build`, then `ctest --test-dir build`.\n',
});
