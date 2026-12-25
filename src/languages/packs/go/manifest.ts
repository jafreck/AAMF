import { z } from 'zod';
import type { ManifestAdapter, ParsedManifest } from '../../contract.ts';
import { nonEmpty, quoteShellArg } from '../shared.ts';

const goModJson = z.object({
  Module: z.object({ Path: nonEmpty }),
  Require: z.array(z.object({ Path: nonEmpty, Version: z.string().optional() })).nullable().optional(),
});

function parseGoModJson(stdout: string): ParsedManifest {
  const parsed = goModJson.parse(JSON.parse(stdout));
  return {
    name: parsed.Module.Path,
    dependencies: (parsed.Require ?? []).map(entry => ({ name: entry.Path })),
  };
}

export const goManifest: ManifestAdapter = {
  id: 'go',
  supportsWorkspaceDependencies: true,
  matches: file => /(^|\/)go\.mod$/.test(file),
  parse(text) {
    const match = /^\s*module\s+("?)([^\s"]+)\1/m.exec(text);
    if (!match) throw new Error('go.mod missing module directive');
    return { name: nonEmpty.parse(match[2]), dependencies: [] };
  },
  async parseWithTool(job, file) {
    const quoted = quoteShellArg(file);
    const { stdout } = await job.run(`go mod edit -json ${quoted}`, undefined, { readOnly: true });
    return parseGoModJson(stdout);
  },
};
