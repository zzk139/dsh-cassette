#!/usr/bin/env node
/**
 * cassette — command-line surface for tape artifacts.
 *
 * The agent-facing tool controls recording and replay from inside a session;
 * this CLI covers the work that belongs in a terminal and in CI: checking that
 * a tape is replayable, inspecting what it holds, and comparing two runs.
 *
 * Exit codes: 0 success, 1 a check failed, 2 a usage error.
 *
 * @module dsh-cassette/bin
 */

import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseTape, TAPE_VERSION } from './tape.js'
import { verifyTape, usageOf } from './verify.js'
import { diffTapes } from './diff.js'

/** Default tape directory, matching the plugin default. */
function defaultDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'cassettes')
}

/**
 * Resolve a tape argument to an existing file.
 * @param {string} argument - tape name or path.
 * @param {string} dir - tape directory.
 * @returns {Promise<string>} absolute path.
 */
async function resolveTape(argument, dir) {
  if (isAbsolute(argument) || argument.includes('/') || argument.includes('\\') || argument.endsWith('.jsonl')) {
    return argument
  }
  return join(dir, `${argument}.jsonl`)
}

/**
 * Format a byte count.
 * @param {number} bytes - size in bytes.
 * @returns {string} human size.
 */
function size(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * Format a duration.
 * @param {number} ms - milliseconds.
 * @returns {string} human duration.
 */
function duration(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`
}

/**
 * Parse `--key value` and `--flag` arguments.
 * @param {string[]} argv - raw arguments.
 * @returns {{positional: string[], flags: Record<string, string | true>}} parsed arguments.
 */
function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[name] = next
      index += 1
    } else {
      flags[name] = true
    }
  }
  return { positional, flags }
}

/**
 * Load one tape plus its file size.
 * @param {string} path - tape path.
 * @returns {Promise<{path: string, bytes: number, header: Record<string, any>, records: Array<Record<string, any>>}>} loaded tape.
 */
async function loadTapeFile(path) {
  let info
  try {
    info = await stat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`tape not found: ${path}\n  run \`cassette list\` to see the names in the tape directory, or pass a path`)
    }
    throw error
  }
  const parsed = await parseTape(path)
  return { path, bytes: info.size, header: parsed.header, records: parsed.records }
}

/** Print CLI usage. */
function usage() {
  process.stdout.write(
    `cassette ${TAPE_VERSION} — record, verify, and compare agent tapes\n\n`
    + 'Usage:\n'
    + '  cassette list                  [--dir DIR] [--json]\n'
    + '  cassette verify <tape>         [--dir DIR] [--json]\n'
    + '  cassette show <tape>           [--dir DIR] [--limit N] [--json]\n'
    + '  cassette diff <a> <b>          [--dir DIR] [--json] [--fail-on-diff]\n\n'
    + 'A <tape> is a name in the tape directory or a path to a .jsonl file.\n'
    + `Tape directory: ${defaultDir()}\n`,
  )
}

/**
 * `list` — tape directory contents.
 * @param {Record<string, string | true>} flags - parsed flags.
 * @returns {Promise<number>} exit code.
 */
async function commandList(flags) {
  const dir = typeof flags.dir === 'string' ? flags.dir : defaultDir()
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    process.stdout.write(`No tape directory yet: ${dir}\n`)
    return 0
  }
  const tapes = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    const info = await stat(join(dir, entry.name))
    tapes.push({ name: entry.name.slice(0, -'.jsonl'.length), bytes: info.size, createdAt: info.mtimeMs })
  }
  tapes.sort((left, right) => right.createdAt - left.createdAt)
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify(tapes, null, 2)}\n`)
    return 0
  }
  if (tapes.length === 0) {
    process.stdout.write(`No tapes in ${dir}\n`)
    return 0
  }
  process.stdout.write(`${dir}\n`)
  for (const tape of tapes) {
    process.stdout.write(`  ${tape.name.padEnd(36)} ${size(tape.bytes).padStart(10)}  ${new Date(tape.createdAt).toISOString()}\n`)
  }
  return 0
}

/**
 * `verify` — decide whether a tape is replayable.
 * @param {string[]} positional - positional arguments.
 * @param {Record<string, string | true>} flags - parsed flags.
 * @returns {Promise<number>} exit code.
 */
async function commandVerify(positional, flags) {
  if (positional.length !== 1) {
    process.stderr.write('cassette verify: expected one tape\n')
    return 2
  }
  const dir = typeof flags.dir === 'string' ? flags.dir : defaultDir()
  const path = await resolveTape(positional[0], dir)
  const tape = await loadTapeFile(path)
  const report = verifyTape(tape, { bytes: tape.bytes })
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify({ path, ...report }, null, 2)}\n`)
    return report.ok ? 0 : 1
  }
  process.stdout.write(`${path}\n`)
  process.stdout.write(`  format v${report.version} · ${report.counts.llm} model · ${report.counts.tool} tool · ${size(report.bytes)}\n`)
  if (report.ok) {
    process.stdout.write('  replayable\n')
  } else {
    process.stdout.write('  NOT replayable\n')
    for (const issue of report.issues) process.stdout.write(`    - ${issue}\n`)
  }
  for (const note of report.notes) process.stdout.write(`    ! ${note}\n`)
  return report.ok ? 0 : 1
}

/**
 * `show` — what one tape holds, in order.
 * @param {string[]} positional - positional arguments.
 * @param {Record<string, string | true>} flags - parsed flags.
 * @returns {Promise<number>} exit code.
 */
async function commandShow(positional, flags) {
  if (positional.length !== 1) {
    process.stderr.write('cassette show: expected one tape\n')
    return 2
  }
  const dir = typeof flags.dir === 'string' ? flags.dir : defaultDir()
  const tape = await loadTapeFile(await resolveTape(positional[0], dir))
  const limit = typeof flags.limit === 'string' ? Number(flags.limit) : 40
  if (flags.json === true) {
    const rows = tape.records.slice(0, limit).map(record => ({
      kind: record.kind,
      key: record.key,
      name: record.name,
      model: record.model,
      complete: record.complete,
      elapsedMs: record.elapsedMs,
      usage: record.kind === 'llm' ? usageOf(record) : undefined,
    }))
    process.stdout.write(`${JSON.stringify({ path: tape.path, bytes: tape.bytes, rows }, null, 2)}\n`)
    return 0
  }
  process.stdout.write(`${tape.path}  ${size(tape.bytes)}\n`)
  tape.records.slice(0, limit).forEach((record, index) => {
    if (record.kind === 'llm') {
      const usage = usageOf(record)
      const tokens = usage === undefined ? 'usage n/a' : `${usage.inputTokens} in / ${usage.outputTokens} out`
      const completeness = record.complete === false ? ' INCOMPLETE' : ''
      process.stdout.write(`  ${String(index + 1).padStart(3)}  model  ${(record.model ?? '?').padEnd(18)} ${duration(record.elapsedMs ?? 0).padStart(8)}  ${tokens}${completeness}\n`)
      return
    }
    const verdict = record.result?.isError === true ? 'error' : 'ok'
    process.stdout.write(`  ${String(index + 1).padStart(3)}  tool   ${String(record.name ?? '?').padEnd(18)} ${duration(record.elapsedMs ?? 0).padStart(8)}  ${verdict}\n`)
  })
  if (tape.records.length > limit) process.stdout.write(`  … ${tape.records.length - limit} more (use --limit)\n`)
  return 0
}

/**
 * `diff` — compare two runs.
 * @param {string[]} positional - positional arguments.
 * @param {Record<string, string | true>} flags - parsed flags.
 * @returns {Promise<number>} exit code.
 */
async function commandDiff(positional, flags) {
  if (positional.length !== 2) {
    process.stderr.write('cassette diff: expected two tapes\n')
    return 2
  }
  const dir = typeof flags.dir === 'string' ? flags.dir : defaultDir()
  const left = await loadTapeFile(await resolveTape(positional[0], dir))
  const right = await loadTapeFile(await resolveTape(positional[1], dir))
  const comparison = diffTapes(left, right)
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify({ left: left.path, right: right.path, ...comparison, verdict: comparison.verdict }, null, 2)}\n`)
  } else {
    process.stdout.write(`${'A'.padEnd(2)} ${left.path}\n${'B'.padEnd(2)} ${right.path}\n\n`)
    for (const row of comparison.rows) {
      const label = `${row.kind} #${String(row.index).padStart(2)}`
      if (row.status === 'only-a') {
        process.stdout.write(`  ${label}  only in A  ${row.kind === 'tool' ? row.name : ''}\n`)
        continue
      }
      if (row.status === 'only-b') {
        process.stdout.write(`  ${label}  only in B  ${row.kind === 'tool' ? row.nameAfter : ''}\n`)
        continue
      }
      if (row.kind === 'tool') {
        const mark = row.status === 'same-call' ? 'same call' : 'DIFFERENT call'
        process.stdout.write(`  ${label}  ${mark.padEnd(14)} ${row.name}${row.status === 'same-call' ? '' : ` -> ${row.nameAfter}`}\n`)
        continue
      }
      const mark = row.status === 'same-request' ? 'same request' : 'DIFFERENT request'
      const tokens = row.tokenDelta === undefined
        ? ''
        : `  out ${row.tokenDelta.outBefore}->${row.tokenDelta.outAfter} tok (${row.tokenDelta.output})`
      const time = `  ${duration(row.msBefore ?? 0)}->${duration(row.msAfter ?? 0)} (${row.timeDelta})`
      process.stdout.write(`  ${label}  ${mark.padEnd(17)}${tokens}${time}\n`)
    }
    process.stdout.write(`\nverdict: ${comparison.verdict}\n`)
  }
  if (flags['fail-on-diff'] === true && !comparison.summary.identical) return 1
  return 0
}

/**
 * Entry point.
 * @param {string[]} argv - process arguments after the script name.
 * @returns {Promise<number>} exit code.
 */
export async function main(argv) {
  const { positional, flags } = parseArgs(argv)
  const command = positional.shift()
  if (command === undefined || command === 'help' || flags.help === true) {
    usage()
    return command === undefined ? 2 : 0
  }
  try {
    if (command === 'list') return await commandList(flags)
    if (command === 'verify') return await commandVerify(positional, flags)
    if (command === 'show') return await commandShow(positional, flags)
    if (command === 'diff') return await commandDiff(positional, flags)
    process.stderr.write(`cassette: unknown command ${JSON.stringify(command)}\n\n`)
    usage()
    return 2
  } catch (error) {
    process.stderr.write(`cassette: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

const exitCode = await main(process.argv.slice(2))
process.exitCode = exitCode
