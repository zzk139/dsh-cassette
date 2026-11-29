/**
 * Tape verification — decide whether a tape is worth keeping as an artifact.
 *
 * A tape is only useful if it can be replayed, so this module checks the
 * properties replay depends on: a known format version, model recordings that
 * end in a terminal chunk, and tool recordings that actually carry an outcome.
 * It is pure: it takes the parsed tape and returns a report, which is what makes
 * it testable and reusable from both the CLI and the tests.
 *
 * @module dsh-cassette/verify
 */

import { TAPE_VERSION } from './tape.js'

/**
 * Extract the token usage a model recording reported.
 * @param {Record<string, any>} record - a `tape/llm` record.
 * @returns {{inputTokens: number, outputTokens: number} | undefined} usage, when reported.
 */
export function usageOf(record) {
  const chunks = Array.isArray(record.chunks) ? record.chunks : []
  for (let index = chunks.length - 1; index >= 0; index -= 1) {
    const chunk = chunks[index]
    if (chunk?.type !== 'usage' || chunk.usage === undefined || chunk.usage === null) continue
    const input = chunk.usage.inputTokens
    const output = chunk.usage.outputTokens
    return {
      inputTokens: typeof input === 'number' ? input : 0,
      outputTokens: typeof output === 'number' ? output : 0,
    }
  }
  return undefined
}

/**
 * Check one parsed tape.
 * @param {{header: Record<string, any>, records: Array<Record<string, any>>}} tape - parsed tape.
 * @param {{path?: string, bytes?: number}} [meta] - optional file facts for the report.
 * @returns {{ok: boolean, version: number, counts: {llm: number, tool: number}, bytes: number, issues: string[], notes: string[]}} report.
 */
export function verifyTape(tape, meta = {}) {
  const { header, records } = tape
  const issues = []
  const notes = []
  const counts = { llm: 0, tool: 0 }

  if (header?.type !== 'tape/header') issues.push('missing tape/header record')
  if (header?.v !== TAPE_VERSION) {
    issues.push(`tape format v${String(header?.v)} cannot be replayed by this version (expected v${TAPE_VERSION})`)
  }

  for (const [index, record] of records.entries()) {
    if (record?.kind === 'llm') {
      counts.llm += 1
      if (typeof record.key !== 'string' || record.key === '') issues.push(`model recording #${index + 1} has no key`)
      if (!Array.isArray(record.chunks) || record.chunks.length === 0) {
        issues.push(`model recording #${index + 1} has no chunks`)
        continue
      }
      if (record.complete === false) {
        issues.push(`model recording #${index + 1} was interrupted while it was written and cannot be replayed`)
        continue
      }
      if (!record.chunks.some(chunk => chunk?.type === 'finish')) {
        issues.push(`model recording #${index + 1} has no terminal finish chunk`)
      }
      if (usageOf(record) === undefined) notes.push(`model recording #${index + 1} reported no token usage`)
      continue
    }
    if (record?.kind === 'tool') {
      counts.tool += 1
      if (typeof record.key !== 'string' || record.key === '') issues.push(`tool recording #${index + 1} has no key`)
      if (typeof record.name !== 'string' || record.name === '') issues.push(`tool recording #${index + 1} has no tool name`)
      const result = record.result
      if (result === undefined || result === null || typeof result !== 'object') {
        issues.push(`tool recording #${index + 1} carries no result`)
        continue
      }
      if (typeof result.isError !== 'boolean') issues.push(`tool recording #${index + 1} has no isError flag`)
      if (!Array.isArray(result.content) && result.error === undefined) {
        issues.push(`tool recording #${index + 1} has neither content nor an error`)
      }
      continue
    }
    issues.push(`record #${index + 1} has unknown kind ${JSON.stringify(record?.kind)}`)
  }

  if (counts.llm === 0) issues.push('the tape holds no model recording, so a replay would miss on the very first call')

  return {
    ok: issues.length === 0,
    version: typeof header?.v === 'number' ? header.v : 0,
    counts,
    bytes: typeof meta.bytes === 'number' ? meta.bytes : 0,
    issues,
    notes,
  }
}
