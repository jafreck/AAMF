import { vol } from 'memfs';
import { afterEach, vi } from 'vitest';

vi.mock('node:fs', async () => {
  const { fs } = await import('memfs');
  return { ...fs, default: fs };
});
vi.mock('node:fs/promises', async () => {
  const { fs } = await import('memfs');
  const io = fs.promises;
  const writeFile: typeof io.writeFile = async (file, data, options) => {
    if (options && typeof options === 'object' && options.flag === 'wx' &&
        typeof options.mode === 'number' && !(options.mode & 0o200) && typeof file === 'string') {
      await io.writeFile(file, data, { ...options, mode: options.mode | 0o200 });
      return io.chmod(file, options.mode);
    }
    return io.writeFile(file, data, options);
  };
  const promises = { ...io, writeFile };
  return { ...promises, default: promises };
});

function reset() {
  vol.reset();
  vol.mkdirSync(process.cwd(), { recursive: true });
}
reset();
afterEach(reset);
