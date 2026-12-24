import type { Assignment, CheckedDispatch, DispatchEnvironment, Result } from '../../../src/contracts.ts';
import { materialize, sha256 } from '../../../src/agents/roles.ts';
import { simulated } from '../../../src/agents/usage.ts';
import type { Spec } from '../../../src/spec.ts';
import { loadRecordingSuite, writeRecordingSuite, type LoadedRecordingSuite, type RecordedStep } from './recordings.ts';

export { loadRecordingSuite, writeRecordingSuite };
export type { LoadedRecordingSuite, RecordedStep };

export type FakeAgentHandler = (work: Assignment, env: DispatchEnvironment) => Promise<Result> | Result;

export interface FakeAgentOptions {
  readonly spec: Spec;
  readonly handler: FakeAgentHandler;
}

export function createFakeDispatch(options: FakeAgentOptions): CheckedDispatch {
  return async (work, env, accounting) => {
    const request = materialize(options.spec, work);
    const id = accounting.start(request.prefixHash, 'fake:default', request.promptHash, {
      backend: 'replay',
      job: request.job,
      jobId: request.jobId,
      toolsHash: sha256(JSON.stringify(request.grants)),
      environmentHash: sha256('fake-integration'),
      retry: 'initial',
    });
    try {
      const response = request.parse(await options.handler(work, env));
      await env.validateResponse?.(response);
      accounting.finish(id, simulated({}));
      return response;
    } catch (error) {
      accounting.finish(id, simulated({}), error instanceof Error ? error.message : String(error));
      throw error;
    }
  };
}
