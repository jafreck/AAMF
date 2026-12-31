import type { ConfinementCheckResult, Sandbox } from '@cadre-dev/framework/sandbox';
import { normalizeComparablePath } from './fs.ts';

const verifiedConfinement = new Map<string, Promise<ConfinementCheckResult>>();

export function verifyConfinement(
  sandbox: Pick<Sandbox, 'verify'>,
  keyDir: string,
  scopeKey = '',
): Promise<ConfinementCheckResult> {
  const key = `${normalizeComparablePath(keyDir)}\0${scopeKey}`;
  const cached = verifiedConfinement.get(key);
  if (cached) return cached;
  const check = sandbox.verify().then(result => {
    if (!result.confined || !result.ok) {
      verifiedConfinement.delete(key);
      throw new Error('OS confinement is required');
    }
    return result;
  }, error => {
    verifiedConfinement.delete(key);
    throw error;
  });
  verifiedConfinement.set(key, check);
  return check;
}
