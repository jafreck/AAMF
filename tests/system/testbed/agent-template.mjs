#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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

function completeAssignment(summary) {
  const input = process.env.AAMF_INPUT_PATH
  const load = locator => {
    if (!locator || typeof locator.name !== 'string') throw new Error('Invalid input attachment')
    if (!input) throw new Error('The assignment attachment has no input directory')
    return readFileSync(join(input, locator.name), 'utf8')
  }
  const full = summary?.inputFiles?.assignment
  if (full) return JSON.parse(load(full))
  const attempt = summary?.inputFiles?.attempt
  if (!attempt) return summary
  const completed = { ...summary, ...JSON.parse(load(attempt)) }
  const files = { ...completed.inputFiles }
  delete files.attempt
  if (Object.keys(files).length) completed.inputFiles = files
  else delete completed.inputFiles
  return completed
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
  const obligations = work.obligations ?? []
  const findings = work.findings ?? []
  const citations = obligations.map(id => ({
    id,
    path: checkedFiles.includes(parity[id]) ? parity[id] : first,
    reason: 'Inspected the assigned target behavior and its source parity.',
  }))
  const confirmed = findings.map(finding => finding.id)
  for (const finding of findings) {
    citations.push({
      id: finding.id,
      path: finding.paths.find(path => checkedFiles.includes(path)) ?? first,
      reason: 'Confirmed the causal change against the reported failure.',
    })
  }
  return pass({
    summary: 'Audited the assigned files',
    checkedFiles,
    witnessed: [...obligations],
    confirmed,
    citations,
  })
}

function respond(work, cwd) {
  if (work.recoverySubject) {
    if (work.role === 'auditor') return evidence(work)
    return pass({ summary: 'Corrected only the response trailer', outputFiles: [...work.recoverySubject.edits] })
  }
  if (work.role === 'planner') return pass({ summary: 'Proposed the ledger modules', plan: model.plan })
  if (work.role === 'auditor') {
    if (model.failures.parityFinding && work.job === 'discovery'
      && work.scope.includes('src/analysis/reports.js')
      && readFileSync(join(cwd, 'src/analysis/reports.js'), 'utf8').includes('parity-repair-sentinel')) {
      return {
        status: 'failed',
        summary: 'Reports retain an unreviewed drift marker',
        checkedFiles: [...work.scope],
        witnessed: [],
        citations: [],
        findings: [{
          id: 'parity-report-gap',
          message: 'Reports carry an unreviewed line',
          paths: ['src/analysis/reports.js'],
          obligations: work.obligations.includes('report-balance') ? ['report-balance'] : [],
          severity: 'major',
          category: 'behavior',
        }],
      }
    }
    return evidence(work)
  }
  if (work.role === 'finalizer' && work.job === 'test') {
    write(cwd, { 'tests/acceptance.test.js': model.acceptance })
    return pass({ outputFiles: ['tests/acceptance.test.js'] })
  }
  if (work.role === 'finalizer' && work.job === 'docs') {
    write(cwd, { 'README.md': model.documentation })
    return pass({ outputFiles: ['README.md'] })
  }
  if (work.role === 'implementer' && work.job === 'scaffold') {
    const pkg = { name: 'ledger_testbed', version: '0.1.0', private: true, type: 'module' }
    const lock = {
      name: pkg.name,
      version: pkg.version,
      lockfileVersion: 3,
      requires: true,
      packages: { '': { name: pkg.name, version: pkg.version } },
    }
    const files = {
      'package.json': `${JSON.stringify(pkg, null, 2)}\n`,
      'package-lock.json': `${JSON.stringify(lock, null, 2)}\n`,
      'src/index.js': 'export {};\n',
    }
    if (model.wideDocuments) {
      files['src/documents/index.js'] = 'export {};\n'
    }
    write(cwd, files)
    return pass({ outputFiles: Object.keys(files) })
  }
  if (work.role === 'implementer' && work.job === 'integrate') {
    const files = Object.fromEntries(Object.entries(model.entries)
      .filter(([path]) => work.scope.includes(path)))
    if (Object.keys(files).length) {
      write(cwd, files)
      return pass({ outputFiles: Object.keys(files) })
    }
    if (work.instructions.includes('Expose accountByName')) {
      const path = 'src/documents/accounts.js'
      const contents = `${model.ports[path]}\nexport function accountByName(accounts, name) {\n    return accounts.find(item => item.name === name)\n}\n`
      write(cwd, { [path]: contents })
      return pass({ outputFiles: [path] })
    }
    return pass({ summary: 'Accepted the composed unit without edits', outputFiles: [] })
  }
  if (work.role === 'implementer') {
    const accountsPath = join(cwd, 'src/documents/accounts.js')
    if (model.failures.apiEvolution && work.scope.includes('src/analysis/rules.js')
      && !(existsSync(accountsPath) && readFileSync(accountsPath, 'utf8').includes('export function accountByName'))) {
      return {
        status: 'failed',
        summary: 'Rules need an account lookup by name',
        apiChangeRequest: { unit: 'documents', reason: 'Expose accountByName for classification.' },
      }
    }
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
        'return fromEpoch(epoch(value) + (count + 1) * DAY_MS);',
      )
      if (broken === original) throw new Error('The date fault did not apply')
      write(cwd, { 'src/foundations/dates.js': broken })
    }
    if (model.failures.workspaceRepair && work.attempt === 1
      && work.scope.includes('src/foundations/money.js')) {
      const original = model.ports['src/foundations/money.js']
      const marker = '    const parts = shares.map(share => Object.freeze({'
      const broken = original.replace(marker, [
        '    if (ratios.length === 2 && ratios[0] === ratios[1]) {',
        '        const first = Object.freeze({ amount: value.amount, currency: selected.code })',
        '        return Object.freeze({',
        '            parts: Object.freeze([first, zeroMoney(selected.code)]),',
        '            remainder: zeroMoney(selected.code),',
        '        })',
        '    }',
        marker,
      ].join('\n'))
      if (broken === original) throw new Error('The workspace fault did not apply')
      write(cwd, { 'src/foundations/money.js': broken })
    }
    if (model.failures.parityFinding && work.scope.includes('src/analysis/reports.js')) {
      const path = join(cwd, 'src/analysis/reports.js')
      write(cwd, { 'src/analysis/reports.js': `${readFileSync(path, 'utf8')}// parity-repair-sentinel\n` })
    }
    return result
  }
  if (work.role === 'resolver') {
    const files = Object.fromEntries(Object.entries(model.ports).filter(([path, contents]) =>
      work.scope.some(root => root === '.' || path === root || path.startsWith(`${root}/`))
      && (!existsSync(join(cwd, path)) || readFileSync(join(cwd, path), 'utf8') !== contents)))
    write(cwd, files)
    return pass({ outputFiles: Object.keys(files) })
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
  const work = completeAssignment(assignment(args[position + 1]))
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
