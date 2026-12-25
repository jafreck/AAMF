import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plan } from '../../../../src/contracts.ts'
import { acceptanceTest, documentation, compiledSample, documentEntry } from './fixture.ts'

export interface ScriptedFailures {
  readonly responseCorrection: boolean
  readonly gateFailure: boolean
  readonly apiEvolution: boolean
  readonly workspaceRepair: boolean
  readonly parityFinding: boolean
}

export function scriptedAgent(plan: Plan, failures: ScriptedFailures, wideDocuments = false): string {
  const template = readFileSync(join(import.meta.dirname, 'agent-template.mjs'), 'utf8')
  const model = {
    plan,
    ports: compiledSample(),
    acceptance: acceptanceTest(),
    documentation: documentation(),
    entries: documentEntry(),
    wideDocuments,
    failures,
  }
  return template.replace("'__MODEL_DATA__'", () => JSON.stringify(model))
}

export function installScriptedAgent(path: string, plan: Plan, failures: ScriptedFailures, wideDocuments = false): void {
  const text = scriptedAgent(plan, failures, wideDocuments)
  writeFileSync(path, text)
  chmodSync(path, 0o755)
}
