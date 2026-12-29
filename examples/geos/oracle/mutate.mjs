#!/usr/bin/env node
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { parseArgs } from 'node:util';

const IGNORED_DIRECTORIES = new Set(['.git', '.raa', '.cargo', 'node_modules', 'target']);
const MUTATION_INJECTIONS = {
  error: '\n#![allow(unreachable_code)]\n    if std::env::args().nth(1).as_deref() == Some("--version") { println!("geos-oracle-v1"); std::process::exit(0); }\n    { use std::io::BufRead; for line in std::io::stdin().lock().lines().flatten() { if !line.trim().is_empty() { println!("{{\\"id\\":\\"mutated\\",\\"ok\\":false,\\"error\\":\\"mutated\\"}}"); } } std::process::exit(0); }\n',
  semantic: '\n#![allow(unreachable_code)]\n    if std::env::args().nth(1).as_deref() == Some("--version") { println!("geos-oracle-v1"); std::process::exit(0); }\n    { use std::io::BufRead; for line in std::io::stdin().lock().lines().flatten() { let t = line.trim(); if !t.is_empty() { let id = t.split("\\"id\\":\\"").nth(1).and_then(|s| s.split(\'"\').next()).unwrap_or("mutated"); println!("{{\\"id\\":\\"{}\\",\\"ok\\":true,\\"kind\\":\\"geometry\\",\\"wkt\\":\\"POINT (999999 999999)\\"}}", id); } } std::process::exit(0); }\n',
};

function failure(message) {
  const error = new Error(message);
  error.exitCode = 2;
  return error;
}

function normalizeRelative(value) {
  const parts = [];
  for (const part of value.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

function stripTomlComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === '\\' && quote === '"') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#') return line.slice(0, index);
  }
  return line;
}

function binPaths(manifest) {
  const paths = [];
  let section = '';
  for (const raw of manifest.split(/\r?\n/)) {
    const line = stripTomlComment(raw);
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'bin') continue;
    const entry = /^\s*path\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(line);
    if (entry) paths.push((entry[1] ?? entry[2]).replace(/\\(["\\])/g, '$1'));
  }
  return paths;
}

function maskRust(source) {
  const characters = source.split('');
  const blank = (start, end) => {
    for (let index = start; index < end; index += 1) {
      if (characters[index] !== '\n') characters[index] = ' ';
    }
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      let end = source.indexOf('\n', index);
      if (end === -1) end = source.length;
      blank(index, end);
      index = end;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      let depth = 1;
      let end = index + 2;
      while (end < source.length && depth > 0) {
        if (source[end] === '/' && source[end + 1] === '*') { depth += 1; end += 2; }
        else if (source[end] === '*' && source[end + 1] === '/') { depth -= 1; end += 2; }
        else end += 1;
      }
      blank(index, end);
      index = end;
      continue;
    }
    const previous = index === 0 ? '' : source[index - 1];
    if (!/[a-zA-Z0-9_]/.test(previous)) {
      const raw = /^(?:b|c)?r(#*)"/.exec(source.slice(index, index + 24));
      if (raw) {
        const terminator = `"${'#'.repeat(raw[1].length)}`;
        const closing = source.indexOf(terminator, index + raw[0].length);
        const end = closing === -1 ? source.length : closing + terminator.length;
        blank(index, end);
        index = end;
        continue;
      }
    }
    if (char === '"') {
      let end = index + 1;
      while (end < source.length) {
        if (source[end] === '\\') end += 2;
        else if (source[end] === '"') { end += 1; break; }
        else end += 1;
      }
      blank(index, end);
      index = end;
      continue;
    }
    if (char === "'") {
      let end = -1;
      if (source[index + 1] === '\\') {
        const scan = index + 2;
        if (source[scan] === 'u' && source[scan + 1] === '{') {
          const close = source.indexOf('}', scan + 2);
          if (close !== -1 && source[close + 1] === "'") end = close + 2;
        } else if (source[scan] === 'x' && source[scan + 3] === "'") end = scan + 4;
        else if (source[scan + 1] === "'") end = scan + 2;
      } else if (source[index + 2] === "'" && source[index + 1] !== '\n') {
        end = index + 3;
      }
      if (end !== -1) {
        blank(index, end);
        index = end;
        continue;
      }
    }
    index += 1;
  }
  return characters.join('');
}

function findMainBodies(masked) {
  const bodies = [];
  const pattern = /\bfn\s+main\s*\(/g;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    const open = masked.indexOf('(', match.index);
    let depth = 0;
    let close = -1;
    for (let index = open; index < masked.length; index += 1) {
      if (masked[index] === '(') depth += 1;
      else if (masked[index] === ')') {
        depth -= 1;
        if (depth === 0) { close = index; break; }
      }
    }
    if (close === -1) continue;
    const brace = masked.indexOf('{', close + 1);
    if (brace === -1) continue;
    const semicolon = masked.indexOf(';', close + 1);
    if (semicolon !== -1 && semicolon < brace) continue;
    bodies.push(brace);
  }
  return bodies;
}

function insertionOffset(masked, brace) {
  let index = brace + 1;
  while (true) {
    let cursor = index;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
    if (!masked.startsWith('#![', cursor)) return cursor;
    let depth = 0;
    let end = -1;
    for (let position = cursor + 1; position < masked.length; position += 1) {
      if (masked[position] === '[') depth += 1;
      else if (masked[position] === ']') {
        depth -= 1;
        if (depth === 0) { end = position + 1; break; }
      }
    }
    if (end === -1) return cursor;
    index = end;
  }
}

function mutateSource(source, injection) {
  const masked = maskRust(source);
  const offsets = findMainBodies(masked).map(brace => insertionOffset(masked, brace));
  if (offsets.length === 0) return null;
  let mutated = source;
  for (const offset of [...new Set(offsets)].sort((left, right) => right - left)) {
    mutated = `${mutated.slice(0, offset)}${injection}${mutated.slice(offset)}`;
  }
  return mutated === source ? null : mutated;
}

function entrypointPath(relative) {
  return /(?:^|\/)src\/main\.rs$/.test(relative) ||
    /(?:^|\/)src\/bin\/[^/]+\.rs$/.test(relative) ||
    /(?:^|\/)src\/bin\/[^/]+\/main\.rs$/.test(relative);
}

async function walk(root) {
  const files = [];
  const pending = [''];
  while (pending.length > 0) {
    const relative = pending.pop();
    let entries;
    try { entries = await readdir(relative ? join(root, relative) : root, { withFileTypes: true }); }
    catch (error) { throw failure(`Cannot read mutation target directory ${relative || root}: ${error.message}`); }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue;
        pending.push(child);
      } else if (entry.isFile()) files.push(child);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

async function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      mode: { type: 'string', default: 'error' },
      target: { type: 'string' },
    },
    allowPositionals: false,
  });
  const mode = parsed.values.mode ?? 'error';
  if (!Object.hasOwn(MUTATION_INJECTIONS, mode)) {
    throw failure(`Unsupported mutation mode: ${mode} (expected ${Object.keys(MUTATION_INJECTIONS).join(' or ')})`);
  }
  const injection = MUTATION_INJECTIONS[mode];
  const target = resolve(parsed.values.target ?? process.env.RAA_TARGET_PATH ?? process.cwd());
  let targetStat;
  try { targetStat = await stat(target); }
  catch (error) { throw failure(`Cannot read mutation target ${target}: ${error.message}`); }
  if (!targetStat.isDirectory()) throw failure(`Mutation target is not a directory: ${target}`);
  const files = await walk(target);
  const fileSet = new Set(files);
  const candidates = new Set();
  for (const relative of files) {
    if (entrypointPath(relative)) candidates.add(relative);
    if (relative !== 'Cargo.toml' && !relative.endsWith('/Cargo.toml')) continue;
    const manifest = await readFile(join(target, relative), 'utf8');
    const base = relative === 'Cargo.toml' ? '' : relative.slice(0, -'/Cargo.toml'.length);
    for (const declared of binPaths(manifest)) {
      const normalized = normalizeRelative(base ? `${base}/${declared}` : declared);
      if (normalized && fileSet.has(normalized)) candidates.add(normalized);
    }
  }
  let mutated = 0;
  for (const relative of [...candidates].sort((left, right) => left.localeCompare(right))) {
    const source = await readFile(join(target, relative), 'utf8');
    const next = mutateSource(source, injection);
    if (next === null) continue;
    await writeFile(join(target, relative), next, 'utf8');
    mutated += 1;
  }
  if (mutated === 0) throw failure('Mutation found no Rust binary entrypoint with fn main');
  console.log(`Mutated ${mutated} Rust binary entrypoint${mutated === 1 ? '' : 's'}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Error && 'exitCode' in error ? error.exitCode : 2;
}
