/**
 * Tape comparison — the regression view.
 *
 * Two tapes answer the question a single session cannot: "did this change make
 * the run better or worse?" Model calls are paired by order and compared on
 * request identity, token usage, and wall time; tool calls are paired by order
 * and compared on name and argument digest, so a reordered or substituted tool
 * path shows up immediately.
 *
 * Pure: parsed tapes in, a report out.
 *
 * @module dsh-cassette/diff
 */

import { digest } from './tape.js'
import { usageOf } from './verify.js'

/**
 * Format a signed delta as a percentage.
 * @param {number} before - baseline value.
 * @param {number} after - value after the change.
 * @returns {string} human delta such as `+12%`, `-40%`, or `same`.
 */
function percentDelta(before, after) {
  if (before === after) return 'same'
  if (before === 0) return after === 0 ? 'same' : 'new'
  const delta = ((after - before) / before) * 100
  const sign = delta > 0 ? '+' : ''
  return `${sign}${delta.toFixed(0)}%`
}

/**
 * Build the per-kind sequences of a parsed tape.
 * @param {Array<Record<string, any>>} records - ordered tape records.
 * @returns {{llm: Array<Record<string, any>>, tool: Array<Record<string, any>>}} sequences.
 */
function sequences(records) {
  return {
    llm: records.filter(record => record?.kind === 'llm'),
    tool: records.filter(record => record?.kind === 'tool'),
  }
}

/**
 * Compare one pair of model recordings.
 * @param {Record<string, any> | undefined} left - recording from tape A.
 * @param {Record<string, any> | undefined} right - recording from tape B.
 * @param {number} index - zero-based position.
 * @returns {Record<string, any>} comparison row.
 */
function compareLlm(left, right, index) {
  const row = { kind: 'llm', index: index + 1, status: 'same', sameResponse: true, tokenDelta: undefined, timeDelta: undefined }
  if (left === undefined) return { ...row, status: 'only-b', sameResponse: false }
  if (right === undefined) return { ...row, status: 'only-a', sameResponse: false }
  row.status = left.key === right.key ? 'same-request' : 'different-request'
  // The request decides whether two runs asked the same question; the response
  // digest decides whether they got the same answer. A replay must match both;
  // a live re-run of the same request legitimately matches only the first.
  row.sameResponse = digest(left.chunks) === digest(right.chunks)
  const leftUsage = usageOf(left)
  const rightUsage = usageOf(right)
  if (leftUsage !== undefined && rightUsage !== undefined) {
    row.tokenDelta = {
      input: percentDelta(leftUsage.inputTokens, rightUsage.inputTokens),
      output: percentDelta(leftUsage.outputTokens, rightUsage.outputTokens),
      outBefore: leftUsage.outputTokens,
      outAfter: rightUsage.outputTokens,
    }
  }
  row.timeDelta = percentDelta(left.elapsedMs ?? 0, right.elapsedMs ?? 0)
  row.msBefore = left.elapsedMs ?? 0
  row.msAfter = right.elapsedMs ?? 0
  return row
}

/**
 * Compare one pair of tool recordings.
 * @param {Record<string, any> | undefined} left - recording from tape A.
 * @param {Record<string, any> | undefined} right - recording from tape B.
 * @param {number} index - zero-based position.
 * @returns {Record<string, any>} comparison row.
 */
function compareTool(left, right, index) {
  const row = { kind: 'tool', index: index + 1, status: 'same', name: '', nameAfter: '' }
  if (left === undefined) return { ...row, status: 'only-b', nameAfter: `${right.name}(#${String(right.key).slice(0, 8)})` }
  if (right === undefined) return { ...row, status: 'only-a', name: left.name }
  row.name = left.name
  row.nameAfter = right.name
  row.status = left.key === right.key ? 'same-call' : 'different-call'
  return row
}

/**
 * Pair two sequences by index.
 * @template T
 * @param {T[]} left - sequence A.
 * @param {T[]} right - sequence B.
 * @param {(a: T | undefined, b: T | undefined, index: number) => Record<string, any>} compare - row builder.
 * @returns {Array<Record<string, any>>} rows.
 */
function pairByIndex(left, right, compare) {
  const length = Math.max(left.length, right.length)
  const rows = []
  for (let index = 0; index < length; index += 1) rows.push(compare(left[index], right[index], index))
  return rows
}

/**
 * Compare two parsed tapes.
 * @param {{name: string, records: Array<Record<string, any>>}} left - tape A.
 * @param {{name: string, records: Array<Record<string, any>>}} right - tape B.
 * @returns {{
 *   rows: Array<Record<string, any>>,
 *   summary: {
 *     llm: {same: number, different: number, onlyA: number, onlyB: number},
 *     tool: {same: number, different: number, onlyA: number, onlyB: number},
 *     identical: boolean,
 *     sameToolPath: boolean,
 *     firstDivergence: number | undefined,
 *   },
 *   verdict: string,
 * }} comparison.
 */
export function diffTapes(left, right) {
  const a = sequences(left.records)
  const b = sequences(right.records)
  const llmRows = pairByIndex(a.llm, b.llm, compareLlm)
  const toolRows = pairByIndex(a.tool, b.tool, compareTool)
  const rows = [...llmRows, ...toolRows]

  const tally = (sequence, statuses) => ({
    same: sequence.filter(row => statuses.includes(row.status)).length,
    different: sequence.filter(row => row.status.endsWith('different-request') || row.status.endsWith('different-call')).length,
    onlyA: sequence.filter(row => row.status === 'only-a').length,
    onlyB: sequence.filter(row => row.status === 'only-b').length,
  })
  const llm = tally(llmRows, ['same-request'])
  const tool = tally(toolRows, ['same-call'])

  const sameRequests = llm.different === 0 && llm.onlyA === 0 && llm.onlyB === 0
  const sameToolPath = tool.different === 0 && tool.onlyA === 0 && tool.onlyB === 0
  const sameOutput = llmRows.every(row => row.sameResponse !== false)
  const identical = sameRequests && sameToolPath && sameOutput
  const divergenceRow = [...toolRows, ...llmRows].find(row => !['same-request', 'same-call'].includes(row.status))

  let verdict
  if (identical) {
    verdict = 'identical: the same requests, the same tool path, the same output'
  } else if (!sameToolPath) {
    verdict = `tool path diverged at step ${String(divergenceRow?.index ?? '?')} — the two runs took different actions`
  } else if (!sameRequests) {
    verdict = 'same tool path, different requests — the prompt, model, or preset changed; the actions did not'
  } else {
    verdict = 'same requests and tool path, different model output — the model is not deterministic, or one side came from a live run'
  }

  return {
    rows,
    summary: {
      llm,
      tool,
      identical,
      sameRequests,
      sameToolPath,
      sameOutput,
      firstDivergence: divergenceRow?.index,
    },
    verdict,
  }
}
