#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const model = '__MODEL_DATA__'

function assignment(prompt) {
  const marker = 'Assignment JSON:\n'
  const start = prompt.lastIndexOf(marker)
  if (start < 0) throw new Error('The prompt has no assignment')
  const text = prompt.slice(start + marker.length).trim()
  let depth = 0
  let quoted = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') quoted = false
      continue
    }
    if (character === '"') quoted = true
    else if (character === '{') depth += 1
    else if (character === '}' && --depth === 0) return JSON.parse(text.slice(0, index + 1))
  }
  throw new Error('The assignment was not complete JSON')
}

function write(cwd, files) {
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(cwd, path)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, contents)
  }
}

function pass(extra = {}) {
  return { status: 'pass', summary: 'Scripted migration step completed', ...extra }
}

function contribution(work, cwd) {
  const files = Object.fromEntries(work.scope.filter(path => model.ports[path] !== undefined).map(path => [path, model.ports[path]]))
  write(cwd, files)
  return pass({ outputFiles: Object.keys(files) })
}

function evidence(work) {
  let instructions = {}
  try {
    instructions = JSON.parse(work.instructions)
  } catch {
    instructions = {}
  }
  const parity = instructions !== null && typeof instructions === 'object' ? instructions.sourceParity ?? {} : {}
  const checkedFiles = [...work.scope]
  const first = checkedFiles.find(path => path !== '.') ?? checkedFiles[0] ?? '.'
  const citations = work.obligations.map(id => ({
    id,
    path: checkedFiles.includes(parity[id]) ? parity[id] : first,
    reason: 'Inspected the assigned target behavior and its source parity.',
  }))
  const confirmed = work.findings.map(finding => finding.id)
  for (const finding of work.findings) {
    citations.push({
      id: finding.id,
      path: finding.paths.find(path => checkedFiles.includes(path)) ?? first,
      reason: 'Confirmed the causal change against the reported failure.',
    })
  }
  return pass({
    summary: 'Audited the assigned files',
    checkedFiles,
    witnessed: [...work.obligations],
    confirmed,
    citations,
  })
}

function respond(work, cwd) {
  if (work.recoverySubject) {
    return pass({ summary: 'Corrected only the response trailer', outputFiles: [...work.recoverySubject.edits] })
  }
  if (work.role === 'architect') return pass({ summary: 'Proposed the ledger modules', plan: model.plan })
  if (work.role === 'auditor') return evidence(work)
  if (work.role === 'e2e-tester') {
    write(cwd, { 'tests/acceptance.test.js': model.acceptance })
    return pass({ outputFiles: ['tests/acceptance.test.js'] })
  }
  if (work.role === 'doc-writer') {
    write(cwd, { 'README.md': model.documentation })
    return pass({ outputFiles: ['README.md'] })
  }
  if (work.role === 'implementer') {
    const result = contribution(work, cwd)
    if (model.failures.responseCorrection && work.attempt === 1
      && work.scope.includes('src/foundations/decimal.js')) {
      return pass({ summary: 'Wrote the decimal module', outputFiles: [] })
    }
    if (model.failures.gateFailure && work.attempt === 1
      && work.scope.includes('src/foundations/dates.js')) {
      const original = model.ports['src/foundations/dates.js']
      const broken = original.replace(
        'return fromEpoch(epoch(value) + count * DAY_MS);',
        'return fromEpoch(epoch(value) + (count - 1) * DAY_MS);',
      )
      if (broken === original) throw new Error('The date fault did not apply')
      write(cwd, { 'src/foundations/dates.js': broken })
    }
    return result
  }
  if (work.role === 'integrator') return pass({ summary: 'Accepted the composed unit without edits' })
  if (work.role === 'resolver') {
    return contribution(work, cwd)
  }
  throw new Error(`No scripted response for ${work.role}`)
}

const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('1.0.0 (aamf-testbed)')
} else if (args.includes('--help')) {
  console.log('--output-format --model --append-system-prompt --strict-mcp-config --tools --add-dir')
} else {
  const position = args.indexOf('-p')
  if (position < 0 || !args[position + 1]) throw new Error('The scripted provider needs a prompt')
  const work = assignment(args[position + 1])
  try {
    const answer = respond(work, process.cwd())
    console.log(JSON.stringify({
      result: JSON.stringify(answer),
      usage: { input_tokens: 100, output_tokens: 50 },
    }))
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error))
    process.exitCode = 1
  }
}
