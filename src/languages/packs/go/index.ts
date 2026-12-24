import { definePack, envReference } from '../shared.ts';
import { goManifest } from './manifest.ts';
import { goReporter } from './reporter.ts';

export const goPack = definePack({
  id: 'go',
  extensions: 'go',
  aliases: 'golang',
  lockfiles: ['go.sum', 'go.work.sum'],
  testPatterns: ['**/*_test.go'],
  manifest: goManifest,
  testReporters: [goReporter],
  indexing: {
    scip: 'scip-go',
    metadataFiles: ['go.mod', 'go.work', 'go.sum'],
  },
  environment: {
    cacheEnv: { GOCACHE: 'go-build', GOMODCACHE: 'go-mod' },
    offlineEnv: { GOPROXY: 'off' },
  },
  commands: {
    build: 'go build ./...',
    test: 'go test -json ./...',
    testRunner: 'go',
    lint: 'go vet ./...',
    unitBuild: `go build "./${envReference('AAMF_UNIT_PATH')}/..."`,
    unitTest: `go test -json "./${envReference('AAMF_UNIT_PATH')}/..."`,
  },
  scaffoldFiles: {
    'go.mod': 'module example.org/{project}\n\ngo 1.27\n',
    'doc.go': 'package {project}\n',
  },
});
