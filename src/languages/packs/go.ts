import { defineAdapter, envReference, nonEmpty } from './shared.ts';

function parseGoMod(text: string) {
  const moduleMatch = /^\s*module\s+("?)([^\s"]+)\1/m.exec(text);
  if (!moduleMatch) throw new Error('go.mod missing module directive');
  const dependencies: { name: string }[] = [];
  let inBlock = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (/^require\s*\($/.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock) {
      if (line === ')') {
        inBlock = false;
        continue;
      }
      const mod = line.split(/\s+/)[0];
      if (mod) dependencies.push({ name: mod });
      continue;
    }
    const single = /^require\s+([^\s(]+)\s+\S+/.exec(line);
    if (single) dependencies.push({ name: single[1] });
  }
  return { name: nonEmpty.parse(moduleMatch[2]), dependencies };
}

export const goAdapter = defineAdapter({
  id: 'go',
  extensions: 'go',
  aliases: 'golang',
  ignorePatterns: [],
  build: {
    workspace: 'go build ./...',
    unit: `go build "./${envReference('AAMF_UNIT_PATH')}/..."`,
  },
  test: {
    workspace: 'go test ./...',
    unit: `go test "./${envReference('AAMF_UNIT_PATH')}/..."`,
  },
  lint: {
    workspace: 'go vet ./...',
    unit: `go vet "./${envReference('AAMF_UNIT_PATH')}/..."`,
  },
  format: {
    fix: 'gofmt -w .',
  },
  scip: {
    command: 'scip-go',
    metadataFiles: ['go.mod', 'go.work', 'go.sum'],
  },
  lockfile: {
    files: ['go.sum', 'go.work.sum'],
  },
  dependencies: {
    matches: file => /(^|\/)go\.mod$/.test(file),
    parse: parseGoMod,
  },
  env: {
    cache: { GOCACHE: 'go-build', GOMODCACHE: 'go-mod' },
    offline: { GOPROXY: 'off' },
  },
});
