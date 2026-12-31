import { defineAdapter, envReference, nonEmpty } from './shared.ts';

function stripGoQuotes(token: string): string {
  if (
    token.length >= 2
    && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith('`') && token.endsWith('`')))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function tokenizeGoModLine(rawLine: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < rawLine.length) {
    while (i < rawLine.length && /\s/.test(rawLine[i])) i++;
    if (i >= rawLine.length) break;
    if (rawLine[i] === '/' && rawLine[i + 1] === '/') break;
    if (rawLine[i] === '(' || rawLine[i] === ')') {
      tokens.push(rawLine[i++]);
      continue;
    }
    if (rawLine[i] === '=' && rawLine[i + 1] === '>') {
      tokens.push('=>');
      i += 2;
      continue;
    }
    if (rawLine[i] === '"' || rawLine[i] === '`') {
      const quote = rawLine[i++];
      let token = quote;
      while (i < rawLine.length && rawLine[i] !== quote) {
        if (quote === '"' && rawLine[i] === '\\' && i + 1 < rawLine.length) {
          token += rawLine[i++];
        }
        token += rawLine[i++];
      }
      if (i < rawLine.length) token += rawLine[i++];
      tokens.push(token);
      continue;
    }
    let token = '';
    while (
      i < rawLine.length
      && !/\s/.test(rawLine[i])
      && rawLine[i] !== '('
      && rawLine[i] !== ')'
      && !(rawLine[i] === '/' && rawLine[i + 1] === '/')
      && !(rawLine[i] === '=' && rawLine[i + 1] === '>')
    ) {
      token += rawLine[i++];
    }
    if (token) tokens.push(token);
  }
  return tokens;
}

function parseGoMod(text: string) {
  let moduleName: string | undefined;
  const rawDeps: string[] = [];
  const localReplaces = new Map<string, string>();
  let block: 'require' | 'replace' | null = null;

  const recordRequire = (items: readonly string[]) => {
    if (items.length >= 2) {
      const mod = stripGoQuotes(items[0]);
      if (mod) rawDeps.push(mod);
    }
  };

  const recordReplace = (items: readonly string[]) => {
    const arrow = items.indexOf('=>');
    if (arrow < 1 || arrow + 1 >= items.length) return;
    const mod = stripGoQuotes(items[0]);
    const target = stripGoQuotes(items[arrow + 1]);
    if (mod && (target.startsWith('./') || target.startsWith('../') || target === '.')) {
      localReplaces.set(mod, target);
    }
  };

  for (const rawLine of text.split('\n')) {
    const tokens = tokenizeGoModLine(rawLine);
    if (!tokens.length) continue;

    if (!block && tokens[0] === 'module' && tokens.length >= 2) {
      moduleName ??= nonEmpty.parse(stripGoQuotes(tokens[1]));
      continue;
    }

    if (!block && (tokens[0] === 'require' || tokens[0] === 'replace')) {
      const kind = tokens[0];
      if (tokens[1] === '(') {
        const closeIdx = tokens.indexOf(')', 2);
        const body = closeIdx === -1 ? tokens.slice(2) : tokens.slice(2, closeIdx);
        if (body.length) {
          if (kind === 'require') recordRequire(body);
          else recordReplace(body);
        }
        if (closeIdx === -1) block = kind;
      } else {
        const body = tokens.slice(1);
        if (kind === 'require') recordRequire(body);
        else recordReplace(body);
      }
      continue;
    }

    if (block) {
      const closeIdx = tokens.indexOf(')');
      const body = closeIdx === -1 ? tokens : tokens.slice(0, closeIdx);
      if (body.length) {
        if (block === 'require') recordRequire(body);
        else recordReplace(body);
      }
      if (closeIdx !== -1) block = null;
    }
  }

  if (!moduleName) throw new Error('go.mod missing module directive');
  const dependencies = rawDeps.map(name => {
    const local = localReplaces.get(name);
    return local ? { name, local } : { name };
  });
  return { name: moduleName, dependencies };
}

export const goAdapter = defineAdapter({
  id: 'go',
  extensions: 'go',
  aliases: 'golang',
  ignorePatterns: [],
  build: {
    workspace: 'go build ./...',
    unit: `go build "./${envReference('RAA_UNIT_PATH')}/..."`,
  },
  test: {
    workspace: 'go test ./...',
    unit: `go test "./${envReference('RAA_UNIT_PATH')}/..."`,
  },
  lint: {
    workspace: 'go vet ./...',
    unit: `go vet "./${envReference('RAA_UNIT_PATH')}/..."`,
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
    sharedCache: { GOMODCACHE: 'go-mod' },
    offline: { GOPROXY: 'off' },
  },
});
