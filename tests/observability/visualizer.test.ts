import { describe, expect, it } from 'vitest';
import { openVisualizerInBrowser } from '../../src/observability/index.js';

describe('observability/visualizer (HTML/SVG + live HTTP/SSE server)', () => {
  it('launches platform browser command cleanly and handles spawn errors', () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const fakeSpawn = ((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      return { unref: () => undefined } as never;
    }) as never;

    expect(openVisualizerInBrowser('http://127.0.0.1:4173', 'darwin', fakeSpawn)).toBe(true);
    expect(openVisualizerInBrowser('http://127.0.0.1:4173', 'win32', fakeSpawn)).toBe(true);
    expect(openVisualizerInBrowser('http://127.0.0.1:4173', 'linux', fakeSpawn)).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual(['open', 'cmd', 'xdg-open']);

    const throwingSpawn = (() => {
      throw new Error('spawn failed');
    }) as never;
    expect(openVisualizerInBrowser('http://127.0.0.1:4173', 'linux', throwingSpawn)).toBe(false);
  });
});
