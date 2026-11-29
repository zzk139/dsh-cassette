/**
 * Verification and comparison tests. They build real tapes through the
 * recorder, so the fixtures exercise the same writer the Harness uses.
 *
 * Run with: node --test test/
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { parseTape } from './tape.js'
import { createRecorder } from './recorder.js'
import { verifyTape, usageOf } from './verify.js'
import { diffTapes } from './diff.js'

/** Terminal chunk. */
const FINISH = { type: 'finish', reason: { kind: 'stop' } }

/**
 * Build a usage chunk.
 * @param {number} input - input tokens.
 * @param {number} output - output tokens.
 * @returns {Record<string, any>} usage chunk.
 */
function usage(input, output) {
  return { type: 'usage', usage: { inputTokens: input, outputTokens: output } }
}

/**
 * A model request fixture.
 * @param {string} text - varies the request digest.
 * @returns {Record<string, any>} request.
 */
function request(text) {
  return {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    tools: [{ name: 'ops_bash', description: 'run', parameters: { type: 'object' } }],
  }
}

/**
 * Drain a stream.
 * @param {AsyncIterable<any>} iterable - stream.
 * @returns {Promise<any[]>} chunks.
 */
async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

/**
 * Record a small two-step run into `name` under `dir`.
 * @param {string} dir - tape directory.
 * @param {string} name - tape name.
 * @param {{text?: string, command?: string, tokens?: [number, number]}} spec - variation knobs.
 * @returns {Promise<void>} resolves when the tape is written.
 */
async function recordRun(dir, name, spec = {}) {
  const text = spec.text ?? 'go'
  const command = spec.command ?? 'ls'
  const [input, output] = spec.tokens ?? [100, 50]
  const recorder = createRecorder({ dir })
  await recorder.startRecording(name)
  await collect(recorder.llmStream(request(text), async function* provider() {
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield usage(input, output)
    yield FINISH
  }))
  await recorder.toolExecute({ name: 'ops_bash', arguments: { command } }, async () => ({
    isError: false,
    value: { out: 'x' },
    content: [{ type: 'text', text: 'x' }],
  }))
  await recorder.stop()
}

/**
 * Load a tape for the pure functions.
 * @param {string} dir - tape directory.
 * @param {string} name - tape stem.
 * @returns {Promise<{header: Record<string, any>, records: Array<Record<string, any>>}>} parsed tape.
 */
async function load(dir, name) {
  return parseTape(join(dir, `${name}.jsonl`))
}

describe('verify', () => {
  /** @type {string} */
  let dir
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-cassette-verify-'))
  })
  after(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('accepts a complete tape and reports its shape', async () => {
    await recordRun(dir, 'good')
    const report = verifyTape(await load(dir, 'good'), { bytes: 1024 })
    assert.equal(report.ok, true)
    assert.equal(report.version, 1)
    assert.equal(report.counts.llm, 1)
    assert.equal(report.counts.tool, 1)
    assert.equal(report.bytes, 1024)
    assert.deepEqual(report.issues, [])
  })

  it('rejects a recording that was interrupted while written', async () => {
    const recorder = createRecorder({ dir })
    await recorder.startRecording('partial')
    for await (const _chunk of recorder.llmStream(request('p'), async function* provider() {
      yield { type: 'text-delta', index: 0, text: 'cut' }
      yield FINISH
    })) {
      break
    }
    await recorder.stop()
    const report = verifyTape(await load(dir, 'partial'))
    assert.equal(report.ok, false)
    assert.match(report.issues.join(' '), /interrupted while it was written/u)
  })

  it('rejects an unknown format version and unknown records', async () => {
    const path = join(dir, 'weird.jsonl')
    await writeFile(path, [
      JSON.stringify({ type: 'tape/header', v: 99 }),
      JSON.stringify({ kind: 'llm', key: 'k', chunks: [FINISH], complete: true }),
      JSON.stringify({ kind: 'video', key: 'k2' }),
      '',
    ].join('\n'), 'utf8')
    const report = verifyTape(await parseTape(path))
    assert.equal(report.ok, false)
    assert.match(report.issues.join(' '), /cannot be replayed by this version/u)
    assert.match(report.issues.join(' '), /unknown kind/u)
  })

  it('rejects a tape with no model recording', async () => {
    const path = join(dir, 'tool-only.jsonl')
    await writeFile(path, [
      JSON.stringify({ type: 'tape/header', v: 1 }),
      JSON.stringify({ kind: 'tool', key: 'k', name: 'ls', result: { isError: false, content: [] } }),
      '',
    ].join('\n'), 'utf8')
    const report = verifyTape(await parseTape(path))
    assert.equal(report.ok, false)
    assert.match(report.issues.join(' '), /no model recording/u)
  })

  it('reads token usage from the last usage chunk', async () => {
    await recordRun(dir, 'usage', { tokens: [7, 11] })
    const tape = await load(dir, 'usage')
    const llm = tape.records.find(record => record.kind === 'llm')
    assert.deepEqual(usageOf(llm), { inputTokens: 7, outputTokens: 11 })
  })
})

describe('diff', () => {
  /** @type {string} */
  let dir
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-cassette-diff-'))
    await recordRun(dir, 'base')
    await recordRun(dir, 'same')
    await recordRun(dir, 'retok', { tokens: [100, 200] })
    await recordRun(dir, 'newtool', { command: 'pwd' })
  })
  after(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('calls two identical runs identical', async () => {
    const comparison = diffTapes(
      { name: 'base', ...(await load(dir, 'base')) },
      { name: 'same', ...(await load(dir, 'same')) },
    )
    assert.equal(comparison.summary.identical, true)
    assert.equal(comparison.summary.sameToolPath, true)
    assert.equal(comparison.summary.firstDivergence, undefined)
    assert.match(comparison.verdict, /^identical/u)
  })

  it('separates a cost change from an action change', async () => {
    const tokenOnly = diffTapes(
      { name: 'base', ...(await load(dir, 'base')) },
      { name: 'retok', ...(await load(dir, 'retok')) },
    )
    assert.equal(tokenOnly.summary.identical, false)
    assert.equal(tokenOnly.summary.sameRequests, true, 'the request is unchanged; only the answer grew')
    assert.equal(tokenOnly.summary.sameOutput, false)
    assert.equal(tokenOnly.summary.sameToolPath, true)
    assert.match(tokenOnly.verdict, /same requests and tool path, different model output/u)
    const llmRow = tokenOnly.rows.find(row => row.kind === 'llm')
    assert.equal(llmRow.tokenDelta.outBefore, 50)
    assert.equal(llmRow.tokenDelta.outAfter, 200)
    assert.equal(llmRow.tokenDelta.output, '+300%')

    const actionChange = diffTapes(
      { name: 'base', ...(await load(dir, 'base')) },
      { name: 'newtool', ...(await load(dir, 'newtool')) },
    )
    assert.equal(actionChange.summary.sameToolPath, false)
    assert.equal(actionChange.summary.tool.different, 1)
    assert.match(actionChange.verdict, /tool path diverged at step 1/u)
  })

  it('distinguishes a changed request from a changed answer', async () => {
    // A different prompt changes the request digest but keeps the tool path.
    const newPrompt = diffTapes(
      { name: 'base', ...(await load(dir, 'base')) },
      { name: 'retok', ...(await load(dir, 'retok')) },
    )
    assert.equal(newPrompt.summary.sameRequests, true)

    const recorder = createRecorder({ dir })
    await recorder.startRecording('reprompted')
    await collect(recorder.llmStream(request('go again'), async function* provider() {
      yield usage(100, 50)
      yield FINISH
    }))
    await recorder.toolExecute({ name: 'ops_bash', arguments: { command: 'ls' } }, async () => ({
      isError: false,
      value: { out: 'x' },
      content: [{ type: 'text', text: 'x' }],
    }))
    await recorder.stop()

    const comparison = diffTapes(
      { name: 'base', ...(await load(dir, 'base')) },
      { name: 'reprompted', ...(await load(dir, 'reprompted')) },
    )
    assert.equal(comparison.summary.sameRequests, false)
    assert.equal(comparison.summary.sameToolPath, true)
    assert.match(comparison.verdict, /same tool path, different requests/u)
  })

  it('reports a call that exists on only one side', async () => {
    const recorder = createRecorder({ dir })
    await recorder.startRecording('longer')
    for (const text of ['one', 'two']) {
      await collect(recorder.llmStream(request(text), async function* provider() {
        yield usage(10, 10)
        yield FINISH
      }))
    }
    await recorder.stop()
    const comparison = diffTapes(
      { name: 'base', ...(await load(dir, 'base')) },
      { name: 'longer', ...(await load(dir, 'longer')) },
    )
    assert.equal(comparison.summary.llm.onlyB, 1)
    assert.equal(comparison.rows.some(row => row.status === 'only-b'), true)
  })
})
