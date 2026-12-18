import { vi } from 'vitest';
import { hasReplaySourcePolicy, replaySourcePolicy, replaySourcePolicyCommand } from './source-policy.js';

// Configure registered synthetic runtimes before their verification profiles are computed.
vi.mock(import('../../src/pipeline/runtime/runtime.js'), async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    AamfRuntime: class extends actual.AamfRuntime {
      constructor(...[spec, options]: ConstructorParameters<typeof actual.AamfRuntime>) {
        const { createGitRepo, sandbox } = options ?? {};
        if (sandbox && !spec.policy.sourcePolicyCommand && hasReplaySourcePolicy(createGitRepo, sandbox)) {
          super({
            ...spec, policy: { ...spec.policy, sourcePolicyCommand: replaySourcePolicyCommand },
          }, {
            ...options, sandbox: { confined: sandbox.confined, exec: async req => replaySourcePolicy(req) ?? sandbox.exec(req) },
          });
        } else {
          super(spec, options);
        }
      }
    },
  };
});
