import type { Spec } from '../spec.ts';

type Commands = Spec['target']['commands'];
export interface Pack {
  id: string;
  aliases: readonly string[];
  extensions: readonly string[];
  hints: readonly string[];
  commands: Commands;
  unitEnv?: (spec: Spec) => Record<string, string>;
  lockedCommand?: (command: string, paths: readonly string[]) => string;
  manifest?: 'npm' | 'cargo' | 'go' | 'python' | 'dotnet' | 'maven';
}

function pack(id: string, extensions: string, aliases = '', options: Partial<Pack> = {}): Pack {
  return {
    id, aliases: aliases.split(' ').filter(Boolean), extensions: extensions.split(' ').map(ext => `.${ext}`),
    hints: [], commands: {}, ...options,
  };
}

const builtins = [
  pack('rust', 'rs', 'rs', {
    manifest: 'cargo', hints: ['Prefer safe Rust, explicit ownership and Result-based errors.'],
    unitEnv: (spec): Record<string, string> => spec.policy.strictDeadCodeLint ? {} : { RUSTFLAGS: '-A dead_code' },
    lockedCommand: (value, paths) => paths.includes('Cargo.lock') && !/\s--(?:locked|frozen)\b/.test(value)
      ? value.replace(/^cargo (?:\+\S+ )?(?:build|test|clippy|check)\b/, '$& --locked') : value,
    commands: {
      build: 'cargo build --workspace', unitBuild: 'cargo build -p {unit}',
      test: 'cargo +nightly test --workspace -- -Z unstable-options --format json',
      unitTest: 'cargo +nightly test -p {unit} -- -Z unstable-options --format json', testRunner: 'cargo',
      lint: 'cargo clippy --workspace --all-targets -- -D warnings', format: 'cargo fmt --all --check',
    },
  }),
  pack('typescript', 'ts tsx mts cts', 'ts tsx', {
    manifest: 'npm', hints: ['Use strict TypeScript and preserve module boundaries.'],
    commands: { build: 'npm run build', test: 'vitest run', testRunner: 'vitest' },
  }),
  pack('javascript', 'js jsx mjs cjs', 'js jsx node nodejs', {
    manifest: 'npm', hints: ['Use ESM modules and node:test.'],
    commands: { build: 'node --check src/index.js', test: 'node --test', testRunner: 'node' },
  }),
  pack('go', 'go', 'golang', {
    manifest: 'go', hints: ['Keep packages acyclic and handle errors explicitly.'],
    commands: {
      build: 'go build ./...', test: 'go test -json ./...', testRunner: 'go', lint: 'go vet ./...',
      unitBuild: 'go build "./$AAMF_UNIT_PATH/..."', unitTest: 'go test -json "./$AAMF_UNIT_PATH/..."',
    },
  }),
  pack('python', 'py pyi pyw', 'py python3', {
    manifest: 'python', hints: ['Use typed functions and pytest tests.'],
    commands: {
      build: 'python3 -m compileall -q .', test: 'python3 -m pytest', testRunner: 'pytest',
      unitBuild: 'python3 -m compileall -q "$AAMF_UNIT_PATH"',
      unitTest: 'python3 -m pytest "$AAMF_UNIT_PATH" --junitxml="$AAMF_TEST_REPORT_DIR/tests.xml"',
    },
  }),
  pack('csharp', 'cs csx', 'c# cs dotnet .net', {
    manifest: 'dotnet', hints: ['Enable nullable reference types.'],
    commands: { build: 'dotnet build', test: 'dotnet test', testRunner: 'dotnet' },
  }),
  pack('java', 'java', 'jvm', {
    manifest: 'maven', commands: { build: 'mvn -B -DskipTests compile', test: 'mvn -B test', testRunner: 'junit' },
  }),
  pack('c', 'c h', '', { commands: { build: 'make', test: 'make test', testRunner: 'junit' } }),
  pack('cpp', 'cpp cc cxx c++ h hpp hh hxx ipp inl', 'c++ cxx', {
    commands: { build: 'cmake -S . -B build && cmake --build build', test: 'ctest --test-dir build', testRunner: 'junit' },
  }),
  pack('kotlin', 'kt kts', 'kt'), pack('scala', 'scala sc'), pack('swift', 'swift'),
  pack('ruby', 'rb rake', 'rb'), pack('php', 'php phtml'), pack('lua', 'lua'), pack('zig', 'zig'),
  pack('shell', 'sh bash zsh', 'sh bash'), pack('objective-c', 'm mm h', 'objc'),
  pack('dart', 'dart'), pack('elixir', 'ex exs'), pack('haskell', 'hs lhs'), pack('fortran', 'f f90 f95 f03 for'),
  pack('cobol', 'cbl cob cpy'), pack('fsharp', 'fs fsi fsx', 'f#'), pack('sql', 'sql'),
];

export function language(spec: Spec, id: string): Pack {
  const byName = new Map<string, Pack>();
  const packs = new Map(builtins.map(item => [item.id, item]));
  for (const [name, custom] of Object.entries(spec.languages)) {
    const key = name.toLowerCase();
    const base = packs.get(key);
    const extensions = [custom.sourceExtension, ...custom.sourceExtensions].map(ext => ext.startsWith('.') ? ext : `.${ext}`);
    packs.set(key, {
      ...base, id: key, aliases: [...(base?.aliases ?? []), ...custom.aliases],
      extensions: [...new Set(extensions)], commands: { ...base?.commands, ...custom.defaultCommands },
      hints: custom.promptHints.length ? custom.promptHints : base?.hints ?? [],
    });
  }
  for (const item of packs.values()) {
    for (const name of [item.id, ...item.aliases]) {
      const key = name.toLowerCase();
      if (byName.has(key) && byName.get(key) !== item) throw new Error(`Ambiguous language alias: ${name}`);
      byName.set(key, item);
    }
  }
  const selected = byName.get(id.toLowerCase());
  if (!selected) throw new Error(`Unknown language: ${id}; configure languages.${id}`);
  return selected;
}
