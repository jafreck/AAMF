import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { SimulationScenario } from './simulation-scenario.js';

it('attributes real HTTP requests only to their owning concurrent scenario', async () => {
  const first = new SimulationScenario();
  const second = new SimulationScenario();
  const server = createServer((_request, response) => { response.end('ok'); });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP server address');
    const request = first.run(async () => {
      const response = await fetch(`http://127.0.0.1:${address.port}`);
      expect(await response.text()).toBe('ok');
      expect(() => first.expectNoNetworkRequests()).toThrow();
    });
    await second.run(async () => {
      await request;
      second.expectNoNetworkRequests();
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    await Promise.all([first.dispose(), second.dispose()]);
  }
});
