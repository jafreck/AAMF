import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { rm } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { MigrationRuntime, type RuntimeDependencies } from '../../src/core/runtime.js';
import {
  createCompiledSimulationFixture,
  type CompiledFixture,
  type CompiledFixtureOptions,
} from './compiled-simulation-harness.js';

export class SimulationScenario {
  private readonly roots: string[] = [];
  private readonly runtimes: MigrationRuntime[] = [];
  private readonly networkScope = new AsyncLocalStorage<boolean>();
  private readonly networkRequests: unknown[] = [];

  async run(operation: () => Promise<void>): Promise<void> {
    const requests = channel('undici:request:create');
    const observe = (message: unknown): void => {
      if (this.networkScope.getStore()) this.networkRequests.push(message);
    };
    requests.subscribe(observe);
    try {
      await this.networkScope.run(true, operation);
    } finally {
      requests.unsubscribe(observe);
    }
  }

  async createFixture(options: CompiledFixtureOptions = {}): Promise<CompiledFixture> {
    const fixture = await createCompiledSimulationFixture(options);
    this.trackRoot(fixture.root);
    return fixture;
  }

  trackRoot(root: string): void {
    this.roots.push(root);
  }

  createRuntime(dependencies: RuntimeDependencies = {}): MigrationRuntime {
    const runtime = new MigrationRuntime(dependencies);
    this.runtimes.push(runtime);
    return runtime;
  }

  expectNoNetworkRequests(): void {
    expect(this.networkRequests).toEqual([]);
  }

  async dispose(): Promise<void> {
    await Promise.all(this.runtimes.map(runtime => runtime.dispose()));
    await Promise.all(this.roots.map(root =>
      rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    ));
  }
}

export const simulationTest = test.extend<{ scenario: SimulationScenario }>({
  scenario: async ({ onTestFinished }, use) => {
    const scenario = new SimulationScenario();
    onTestFinished(() => scenario.dispose());
    await use(scenario);
  },
});
