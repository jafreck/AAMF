import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import type { SourceCheckFinding, SourceChecks, SourceRule } from './model.ts';

export type Rule = SourceRule;

export function inspectScript(path: string, text: string, allowInternal: boolean) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const violations = new Map<Rule, Map<number, string>>();
  const unavailable = new Set<Rule>();
  const comments = new Set<number>();
  function report(rule: Rule, position: number, message: string) {
    if (!violations.has(rule)) violations.set(rule, new Map());
    violations.get(rule)!.set(position, message);
  }
  function inspectComments(position: number) {
    if (comments.has(position)) return;
    comments.add(position);
    const ranges = [...ts.getLeadingCommentRanges(text, position) ?? [], ...ts.getTrailingCommentRanges(text, position) ?? []];
    for (const { pos, end } of ranges) {
      if (/\b(?:eslint-disable(?:-next-line|-line)?|tslint:disable|biome-ignore|oxlint-disable|deno-lint-ignore|istanbul ignore)\b|@ts-(?:ignore|nocheck|expect-error)\b/i
        .test(text.slice(pos, end))) report('lint-suppression', pos, 'Lint or type-check suppression');
    }
  }
  function imported(node: ts.Node | undefined) {
    if (!node || !ts.isStringLiteralLike(node)) {
      unavailable.add('ffi');
      return;
    }
    if (allowInternal && /^\.{1,2}\/.+\.node$/.test(node.text)) return;
    if (/^(?:(?:node:)?child_process|(?:node:)?ffi(?:-napi)?|koffi|ref-napi|bun:ffi)(?:\/|$)|\.node$/i.test(node.text)) {
      report('ffi', node.getStart(), `Native delegation via ${node.text}`);
    }
  }
  function visit(node: ts.Node) {
    inspectComments(node.pos);
    inspectComments(node.end);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) && node.moduleSpecifier) imported(node.moduleSpecifier);
    if (ts.isExternalModuleReference(node)) imported(node.expression);
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      if (callee === 'require' || callee === 'import' || callee === 'module.require' || callee === 'process.getBuiltinModule') {
        imported(node.arguments[0]);
      }
      if (/^(?:process\.(?:dlopen|binding)|(?:Deno|Bun)\.(?:dlopen|spawn|spawnSync))$/.test(callee)) {
        report('ffi', node.getStart(), `Native delegation via ${callee}`);
      }
      if (/^(?:todo|unimplemented|notImplemented)$/i.test(callee)) report('stub', node.getStart(), 'Placeholder call');
    }
    if (ts.isThrowStatement(node)) {
      const value = node.expression;
      const constructor = ts.isNewExpression(value) || ts.isCallExpression(value) ? value : undefined;
      const message = constructor ? constructor.arguments?.[0] : value;
      if ((constructor && /^(?:NotImplemented|Unimplemented)Error$/.test(constructor.expression.getText(source)))
        || (message && ts.isStringLiteralLike(message) && /\b(?:not implemented|unimplemented|todo|stub|placeholder)\b/i.test(message.text))) {
        report('stub', node.getStart(), 'Placeholder exception');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return (rule: Rule) => ({
    unavailable: unavailable.has(rule),
    findings: [...violations.get(rule) ?? []].map(([pos, message]) => {
      const line = source.getLineAndCharacterOfPosition(pos).line + 1;
      return { id: `offset-${pos}`, path, line, message };
    }),
  });
}


export const javascriptSourceChecks: SourceChecks = {
  rules: ['stub', 'ffi', 'lint-suppression'],
  async analyze(job, request) {
    const findings: Record<SourceRule, SourceCheckFinding[]> = { stub: [], ffi: [], 'lint-suppression': [] };
    const unavailable = new Map<SourceRule, string>();
    for (const path of request.paths) {
      const text = new TextDecoder('utf8', { fatal: true }).decode(await readFile(join(job.cwd, path)));
      const inspect = inspectScript(path, text, request.ffi === 'allow-internal');
      for (const rule of request.rules) {
        const result = inspect(rule);
        if (result.unavailable) unavailable.set(rule, 'Non-literal module resolution');
        findings[rule].push(...result.findings.map(({ path: file, line, message }) => ({ path: file, line, message })));
      }
    }
    return {
      analyzer: 'javascript/1',
      results: request.rules.map(rule => ({
        rule, findings: findings[rule], ...(unavailable.has(rule) ? { unavailable: unavailable.get(rule) } : {}),
      })),
    };
  },
};
