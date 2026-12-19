import api from 'elkjs/lib/elk-api.js';
import source from 'elkjs/lib/elk-worker.min.js';
import type { Engine } from '../scene/layout.ts';

export function engine(): Engine {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  let fail: (error: Error) => void = () => {};
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  failed.catch(() => {});
  const elk = new api.default({
    workerFactory: () => {
      const worker = new Worker(url);
      worker.addEventListener('error', event => { fail(new Error(event.message || 'The layout worker could not start')); });
      return worker;
    },
  });
  return { layout: graph => Promise.race([elk.layout(graph), failed]) };
}
