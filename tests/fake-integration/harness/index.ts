import type { Assignment, CheckedDispatch, DispatchEnvironment, Result } from '../../../src/contracts.ts';
import { materialize, sha256, type Request } from '../../../src/agents/roles.ts';
import { simulated } from '../../../src/agents/usage.ts';
import type { Spec } from '../../../src/spec.ts';
import { loadRecordingSuite, writeRecordingSuite, type LoadedRecordingSuite, type RecordedStep } from './recordings.ts';

export { loadRecordingSuite, writeRecordingSuite };
export type { LoadedRecordingSuite, RecordedStep };

export type FakeAgentHandler = (work: Assignment, env: DispatchEnvironment) => Promise<Result> | Result;

export interface FakeCall {
  readonly work: Assignment;
  readonly request: Request;
  readonly model: string;
  readonly response: Result;
}

export interface FakeAgentOptions {
  readonly spec: Spec;
  readonly handler: FakeAgentHandler;
  readonly model?: (work: Assignment, request: Request) => string;
}

export function createFakeDispatch(options: FakeAgentOptions): CheckedDispatch {
  return createFakeAgent(options).dispatch;
}

export function createFakeAgent(options: FakeAgentOptions) {
  const calls: FakeCall[] = [];
  const dispatch: CheckedDispatch = async (work, env, accounting) => {
    const request = materialize(options.spec, work);
    const model = options.model?.(work, request) ?? request.route.model ?? 'fake:default';
    const id = accounting.start(request.prefixHash, model, request.promptHash, {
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
      calls.push({ work, request, model, response });
      return response;
    } catch (error) {
      accounting.finish(id, simulated({}), error instanceof Error ? error.message : String(error));
      throw error;
    }
  };
  const toRecordedSteps = (): RecordedStep[] => calls.map((call, index) => ({
    schemaVersion: 1,
    id: `${call.request.jobId ?? call.work.role}-${index + 1}`,
    match: {
      role: call.work.role,
      job: call.work.job,
      stage: call.work.stage,
      scope: [...call.work.scope],
      promptHash: call.request.promptHash,
    },
    result: call.response,
    files: {},
    usage: {},
  }));
  return { dispatch, calls, toRecordedSteps };
}
