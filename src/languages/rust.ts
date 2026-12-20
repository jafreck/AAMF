import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SourceCheckFinding, SourceCheckRequest, SourceChecks, SourceRule } from './model.ts';

function stripCommentsAndStrings(text: string) {
  const masked: string[] = [];
  let index = 0;
  let mode = 'code';
  let blockDepth = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (mode === 'code') {
      if (char === '/' && next === '/') { masked.push('  '); index += 2; mode = 'line'; continue; }
      if (char === '/' && next === '*') { masked.push('  '); index += 2; mode = 'block'; blockDepth = 1; continue; }
      const raw = /^(?:b|c)?r(#*)"/.exec(text.slice(index));
      if (raw && (index === 0 || !/[A-Za-z0-9_]/.test(text[index - 1]))) {
        const close = text.indexOf(`"${raw[1]}`, index + raw[0].length);
        const finish = close < 0 ? text.length : close + 1 + raw[1].length;
        for (let cursor = index; cursor < finish; cursor += 1) masked.push(text[cursor] === '\n' ? '\n' : ' ');
        index = finish;
        continue;
      }
      if (char === '"') { masked.push(' '); index += 1; mode = 'string'; continue; }
      if (char === "'") {
        const literal = /^'(?:\\.|[^'\\])'/.exec(text.slice(index));
        if (literal) {
          for (let cursor = 0; cursor < literal[0].length; cursor += 1) masked.push(' ');
          index += literal[0].length;
          continue;
        }
      }
      masked.push(char);
      index += 1;
    } else if (mode === 'line') {
      if (char === '\n') { masked.push('\n'); mode = 'code'; } else masked.push(' ');
      index += 1;
    } else if (mode === 'block') {
      if (char === '/' && next === '*') { masked.push('  '); index += 2; blockDepth += 1; }
      else if (char === '*' && next === '/') {
        masked.push('  '); index += 2; blockDepth -= 1;
        if (blockDepth === 0) mode = 'code';
      } else { masked.push(char === '\n' ? '\n' : ' '); index += 1; }
    } else if (mode === 'string') {
      if (char === '\\') { masked.push('  '); index += 2; }
      else if (char === '"') { masked.push(' '); index += 1; mode = 'code'; }
      else { masked.push(char === '\n' ? '\n' : ' '); index += 1; }
    }
  }
  return masked.join('');
}

function lineOf(text: string, offset: number) {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) if (text[index] === '\n') line += 1;
  return line;
}

function hasCrateUnsafeForbid(masked: string) {
  const pattern = /#!\s*\[\s*forbid\s*\(\s*unsafe_code\s*\)\s*\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    let depth = 0;
    for (let index = 0; index < match.index; index += 1) {
      if (masked[index] === '{') depth += 1;
      else if (masked[index] === '}') depth = Math.max(0, depth - 1);
    }
    if (depth === 0) return true;
  }
  return false;
}

function isCrateRoot(path: string) {
  const parts = path.split('/');
  const file = parts[parts.length - 1];
  if (file === 'build.rs') return true;
  const src = parts.lastIndexOf('src');
  if (src < 0) return false;
  if ((file === 'lib.rs' || file === 'main.rs') && parts[src + 1] === file) return true;
  if (parts[src + 1] !== 'bin') return false;
  return file === 'main.rs' || parts.length === src + 3;
}

function crateReferencePatterns(prohibited: readonly string[]) {
  const names = new Map<string, string>();
  for (const name of prohibited) {
    const identifier = name.toLowerCase().replace(/-/g, '_');
    if (/^[a-z0-9_]+$/.test(identifier)) names.set(identifier, name);
  }
  return [...names].map(([identifier, name]) => ({
    name,
    path: new RegExp(`(?:^|[^A-Za-z0-9_])${identifier}\\s*::`),
    extern: new RegExp(`\\bextern\\s+crate\\s+${identifier}\\b`),
  }));
}

function scanRust(text: string, request: SourceCheckRequest) {
  const masked = stripCommentsAndStrings(text);
  const findings: Record<SourceRule, SourceCheckFinding[]> = { stub: [], ffi: [], 'lint-suppression': [] };
  const push = (rule: SourceRule, offset: number, message: string) => {
    findings[rule].push({ path: '', line: lineOf(text, offset), message });
  };
  for (const match of masked.matchAll(/\b(?:todo|unimplemented)\s*!/g)) {
    push('stub', match.index, 'Placeholder implementation');
  }
  for (const match of text.matchAll(/panic\s*!\s*\(\s*"(?:[^"\\]|\\.)*(?:not implemented|unimplemented|todo|stub|placeholder)/gi)) {
    if (masked[match.index] === text[match.index]) push('stub', match.index, 'Placeholder implementation');
  }
  for (const match of masked.matchAll(/\bunsafe\b|\bextern\s+fn\b|\b(?:global_)?asm\s*!|\bmmap\b|\bsendfile\b|\bio_uring\b|#\s*!?\s*\[\s*link\b/g)) {
    push('ffi', match.index, 'Forbidden Rust unsafe or native linkage');
  }
  for (const match of text.matchAll(/\bextern\s+"(?!Rust\b)[^"]*"/g)) {
    if (masked[match.index] === text[match.index]) push('ffi', match.index, 'Forbidden Rust unsafe or native linkage');
  }
  for (const match of masked.matchAll(/#\s*!?\s*\[\s*(?:cfg_attr\s*\([^\]]*?)?(?:allow|expect)\s*\(/g)) {
    push('lint-suppression', match.index, 'Lint or dead-code suppression');
  }
  for (const reference of crateReferencePatterns(request.prohibitedDependencies)) {
    for (const pattern of [reference.path, reference.extern]) {
      const match = pattern.exec(masked);
      if (match) push('ffi', match.index, `Prohibited native crate referenced: ${reference.name}`);
    }
  }
  return findings;
}

export const rustSourceChecks: SourceChecks = {
  rules: ['stub', 'ffi', 'lint-suppression'],
  async analyze(job, request) {
    const findings: Record<SourceRule, SourceCheckFinding[]> = { stub: [], ffi: [], 'lint-suppression': [] };
    const unavailable = new Map<SourceRule, string>();
    for (const path of request.paths) {
      const text = await readFile(join(job.cwd, path), 'utf8');
      const scan = scanRust(text, request);
      for (const rule of request.rules) {
        for (const finding of scan[rule]) findings[rule].push({ ...finding, path });
      }
      if (request.rules.includes('ffi') && isCrateRoot(path)) {
        if (!hasCrateUnsafeForbid(stripCommentsAndStrings(text))) {
          findings.ffi.push({ path, line: 1, message: 'Crate root must contain #![forbid(unsafe_code)]' });
        }
      }
    }
    return {
      analyzer: 'rust/1',
      results: request.rules.map(rule => ({
        rule, findings: findings[rule], ...(unavailable.has(rule) ? { unavailable: unavailable.get(rule) } : {}),
      })),
    };
  },
};
