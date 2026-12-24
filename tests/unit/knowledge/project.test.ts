import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { projectInputs } from '../../../src/knowledge/project.ts';

it('mirrors project context and activates Maven profiles for selected modules', async () => {
  const dir = resolve(`.fixture-${randomUUID()}`);
  const root = join(dir, 'project');
  const mirror = { root: join(dir, 'mirror'), snapshot: join(dir, 'snapshot') };
  const selected = 'modules/extra/src/main/java/A.java';
  const exclude = ['**/target', '**/target/**'];
  const signal = AbortSignal.timeout(5000);
  try {
    await mkdir(join(root, 'modules/extra/src/main/java'), { recursive: true });
    await mkdir(join(root, 'shared/src/main/java'), { recursive: true });
    await mkdir(join(root, 'target'), { recursive: true });
    await mkdir(join(root, '.mvn'), { recursive: true });
    await mkdir(join(root, 'project'), { recursive: true });
    await mkdir(join(mirror.snapshot, 'modules/extra/src/main/java'), { recursive: true });
    await writeFile(join(root, selected), 'class A {}');
    await writeFile(join(mirror.snapshot, selected), 'class A {}');
    await writeFile(join(root, 'shared/src/main/java/B.java'), 'class B {}');
    await writeFile(join(root, 'target/generated'), 'ignored');
    await writeFile(join(root, '.mvn/extensions.xml'), '<extensions/>');
    await writeFile(join(root, 'build.sbt'), 'name := "ignored"');
    await writeFile(join(root, 'project/build.properties'), 'sbt.version=1');
    await writeFile(join(root, 'pom.xml'), `<project><modules><module>shared</module></modules><profiles>
      <profile><id>extra</id><modules><module>modules/extra</module></modules></profile>
      <profile><id>other</id><modules><module>modules/other</module></modules></profile>
    </profiles></project>`);

    const inputs = await projectInputs(root, [selected], ['java'], signal, mirror, exclude);
    expect(await readFile(join(mirror.root, selected), 'utf8')).toBe('class A {}');
    expect(await readFile(join(mirror.root, 'shared/src/main/java/B.java'), 'utf8')).toBe('class B {}');
    expect(await readFile(join(mirror.root, '.mvn/extensions.xml'), 'utf8')).toBe('<extensions/>');
    expect(await readFile(join(mirror.root, '.mvn/maven.config'), 'utf8')).toBe('-Pextra\n');
    await expect(readFile(join(mirror.root, 'target/generated'))).rejects.toThrow();
    await expect(readFile(join(mirror.root, 'build.sbt'))).rejects.toThrow();
    await expect(readFile(join(mirror.root, 'project/build.properties'))).rejects.toThrow();
    expect(inputs['shared/src/main/java/B.java']).toMatch(/^[a-f0-9]{64}$/);
    expect(await projectInputs(root, [selected], ['java'], signal, undefined, exclude)).toEqual(inputs);
    const explicit = { root: join(dir, 'mirror-explicit'), snapshot: join(dir, 'snapshot') };
    const explicitInputs = await projectInputs(root, [selected], ['java'], signal, explicit, exclude,
      { explicitIndexing: true });
    expect(await readFile(join(explicit.root, 'build.sbt'), 'utf8')).toBe('name := "ignored"');
    expect(await readFile(join(explicit.root, 'project/build.properties'), 'utf8')).toBe('sbt.version=1');
    await expect(readFile(join(explicit.root, '.mvn/maven.config'))).rejects.toThrow();
    expect(explicitInputs['build.sbt']).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
