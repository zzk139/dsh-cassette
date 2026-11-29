/**
 * Recorder core tests. They run without a Harness: the only imports are the
 * dependency-free modules under `lib/`, which is the point of that split.
 *
 * Run with: node --test test/
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { canonicalJson, digest } from './tape.js'
import { createRecorder } from './recorder.js'

/** @returns {Promise<string>} a fresh temporary tape directory. */
async function tempDir() {
  return mkdtemp(join(tmpdir(), 'dsh-cassette-'))
}

/**
 * Drain an async iterable into an array.
 * @param {AsyncIterable<any>} iterable - stream to drain.
 * @returns {Promise<any[]>} collected chunks.
 */
async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

/** Terminal chunk used by the fixtures. */
const FINISH = { type: 'finish', reason: { kind: 'stop' } }

/** A request fixture; `text` varies the hash. */
function request(text) {
  return {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'max',
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    tools: [{ name: 'ops_bash', description: 'run', parameters: { type: 'object' } }],
  }
}

/** A successful tool outcome fixture. */
function toolResult(text) {
  return { isError: false, value: { out: text }, content: [{ type: 'text', text }] }
}

describe('canonical hashing', () => {
  it('is key-order independent', () => {
    const left = { a: 1, b: { c: 2, d: 3 } }
    const right = { b: { d: 3, c: 2 }, a: 1 }
    assert.equal(canonicalJson(left), canonicalJson(right))
    assert.equal(digest(left), digest(right))
  })

  it('distinguishes values that differ only in content', () => {
    assert.notEqual(digest(request('hello')), digest(request('hello!')))
  })

  it('normalises undefined and non-finite numbers instead of throwing', () => {
    assert.equal(canonicalJson({ a: undefined, b: Number.NaN }), '{"b":null}')
  })
})

describe('record then replay', () => {
  /** @type {string} */
  let dir
  before(async () => {
    dir = await tempDir()
  })
  after(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('replays a model stream byte for byte without calling the provider', async () => {
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'the answer' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'the answer' } },
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 3 } },
      FINISH,
    ]
    const requestFixture = request('question')

    const writer = createRecorder({ dir })
    await writer.startRecording('roundtrip')
    const live = await collect(writer.llmStream(requestFixture, async function* provider() {
      yield* chunks
    }))
    assert.deepEqual(live, chunks)
    const stopped = await writer.stop()
    assert.match(stopped.message, /2 records/u)

    const reader = createRecorder({ dir })
    await reader.startPlayback('roundtrip', 'replay')
    let providerCalls = 0
    const replayed = await collect(reader.llmStream(requestFixture, async function* provider() {
      providerCalls += 1
      yield* chunks
    }))
    assert.deepEqual(replayed, chunks, 'replayed chunks must equal the recorded ones')
    assert.equal(providerCalls, 0, 'replay must never reach the provider')
    assert.equal(reader.stats.llmReplayed, 1)
    await reader.stop()
  })

  it('keeps repeated identical requests in order', async () => {
    const first = [{ type: 'text-delta', index: 0, text: 'one' }, FINISH]
    const second = [{ type: 'text-delta', index: 0, text: 'two' }, FINISH]
    const requestFixture = request('same')
    const writer = createRecorder({ dir })
    await writer.startRecording('ordered')
    for (const chunks of [first, second]) {
      await collect(writer.llmStream(requestFixture, async function* provider() { yield* chunks }))
    }
    await writer.stop()

    const reader = createRecorder({ dir })
    await reader.startPlayback('ordered', 'replay')
    const noProvider = async function* provider() {
      throw new Error('provider must not be called during replay')
    }
    assert.equal((await collect(reader.llmStream(requestFixture, noProvider)))[0].text, 'one')
    assert.equal((await collect(reader.llmStream(requestFixture, noProvider)))[0].text, 'two')
    await reader.stop()
  })

  it('never executes a tool during replay', async () => {
    const exec = { name: 'ops_bash', arguments: { command: 'rm -rf build' } }
    const writer = createRecorder({ dir })
    await writer.startRecording('tools')
    const recorded = await writer.toolExecute(exec, async () => toolResult('ok'))
    assert.deepEqual(recorded, toolResult('ok'))
    await writer.stop()

    const reader = createRecorder({ dir })
    await reader.startPlayback('tools', 'replay')
    let executed = 0
    const replay = await reader.toolExecute(exec, async () => {
      executed += 1
      throw new Error('the tool must not run during replay')
    })
    assert.deepEqual(replay, toolResult('ok'))
    assert.equal(executed, 0, 'the side-effecting tool body must never run')
    await reader.stop()
  })

  it('fails closed with a drift hint when the request changed', async () => {
    const writer = createRecorder({ dir })
    await writer.startRecording('drift')
    await collect(writer.llmStream(request('original'), async function* provider() { yield FINISH }))
    await writer.stop()

    const reader = createRecorder({ dir })
    await reader.startPlayback('drift', 'replay')
    await assert.rejects(
      () => collect(reader.llmStream(request('edited'), async function* provider() {
        throw new Error('provider must not be called')
      })),
      (error) => {
        assert.match(error.message, /replay miss \(llm\)/u)
        assert.match(error.message, /differs in: (messages|system)/u)
        return true
      },
    )
    assert.equal(reader.stats.llmMissed, 1)
    await reader.stop()
  })

  it('leaves an interrupted stream out of replay', async () => {
    const writer = createRecorder({ dir })
    await writer.startRecording('partial')
    // The consumer stops after one chunk: the recording has no finish chunk.
    for await (const _chunk of writer.llmStream(request('partial'), async function* provider() {
      yield { type: 'text-delta', index: 0, text: 'cut' }
      yield FINISH
    })) {
      break
    }
    await writer.stop()

    const reader = createRecorder({ dir })
    await reader.startPlayback('partial', 'replay')
    await assert.rejects(
      () => collect(reader.llmStream(request('partial'), async function* provider() { yield FINISH })),
      /interrupted while it was written/u,
    )
    await reader.stop()
  })

  it('writes a readable header and one JSON line per recording', async () => {
    const writer = createRecorder({ dir })
    await writer.startRecording('format')
    await collect(writer.llmStream(request('x'), async function* provider() { yield FINISH }))
    await writer.stop()
    const text = await readFile(join(dir, 'format.jsonl'), 'utf8')
    const lines = text.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(lines[0].type, 'tape/header')
    assert.equal(lines[0].v, 1)
    assert.equal(lines[1].type, 'tape/llm')
    assert.equal(lines[1].kind, 'llm')
    assert.equal(lines[1].complete, true)
  })
})

describe('remix', () => {
  it('fails closed and names the remedy when the live model invents a tool call', async () => {
    const dir = await tempDir()
    try {
      const writer = createRecorder({ dir })
      await writer.startRecording('remix-miss')
      await writer.toolExecute({ name: 'read_file', arguments: { path: 'a.txt' } }, async () => toolResult('body'))
      await writer.stop()

      const mixer = createRecorder({ dir })
      await mixer.startPlayback('remix-miss', 'remix')
      // Same tool, different arguments: the tape cannot answer it.
      await assert.rejects(
        () => mixer.toolExecute({ name: 'read_file', arguments: { path: 'b.txt' } }, async () => {
          throw new Error('must not execute')
        }),
        (error) => {
          assert.match(error.message, /replay miss \(tool\)/u)
          assert.match(error.message, /every argument field included/u)
          assert.match(error.message, /onMiss/u)
          return true
        },
      )
      await mixer.stop()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs the model live, replays tools, and writes a complete new tape', async () => {
    const dir = await tempDir()
    try {
      const exec = { name: 'read_file', arguments: { path: 'a.txt' } }
      const writer = createRecorder({ dir })
      await writer.startRecording('source')
      await collect(writer.llmStream(request('go'), async function* provider() { yield FINISH }))
      await writer.toolExecute(exec, async () => toolResult('file body'))
      await writer.stop()

      const mixer = createRecorder({ dir })
      const armed = await mixer.startPlayback('source', 'remix')
      assert.match(armed.message, /model runs live/u)

      // Tool layer: served from the tape, never executed.
      let executed = 0
      const replayedTool = await mixer.toolExecute(exec, async () => {
        executed += 1
        return toolResult('real file body')
      })
      assert.deepEqual(replayedTool, toolResult('file body'))
      assert.equal(executed, 0)

      // Model layer: live (the provider is called) and recorded.
      let providerCalls = 0
      const liveChunks = [{ type: 'text-delta', index: 0, text: 'new' }, FINISH]
      const streamed = await collect(mixer.llmStream(request('go'), async function* provider() {
        providerCalls += 1
        yield* liveChunks
      }))
      assert.deepEqual(streamed, liveChunks)
      assert.equal(providerCalls, 1, 'remix runs the model live')

      const stopped = await mixer.stop()
      assert.match(stopped.message, /remix/u)

      const newTape = stopped.message.match(/"([^"]+)"/u)?.[1]
      assert.ok(newTape, 'the stop summary names the written tape')
      const lines = (await readFile(join(dir, `${newTape}.jsonl`), 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
      assert.equal(lines.filter(line => line.kind === 'tool').length, 1, 'the replayed tool outcome is written to the new tape')
      assert.equal(lines.filter(line => line.kind === 'llm').length, 1, 'the live model call is written to the new tape')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('relaxed tool matching', () => {
  it('replays when only a cosmetic argument field changed', async () => {
    const dir = await tempDir()
    try {
      const writer = createRecorder({ dir })
      await writer.startRecording('soft')
      await writer.toolExecute(
        { name: 'ops_bash', arguments: { command: 'ls', description: 'list the directory' } },
        async () => toolResult('a'),
      )
      await writer.stop()

      const mixer = createRecorder({ dir })
      await mixer.startPlayback('soft', 'remix')
      let executed = 0
      const replayed = await mixer.toolExecute(
        { name: 'ops_bash', arguments: { command: 'ls', description: 'show what is here' } },
        async () => {
          executed += 1
          return toolResult('real')
        },
      )
      assert.equal(executed, 0, 'the cosmetic difference must not reach the real tool')
      assert.equal(replayed.value.out, 'a')
      assert.equal(mixer.stats.toolRelaxed, 1)
      await mixer.stop()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('still fails closed when a meaningful argument changed', async () => {
    const dir = await tempDir()
    try {
      const writer = createRecorder({ dir })
      await writer.startRecording('soft2')
      await writer.toolExecute(
        { name: 'ops_bash', arguments: { command: 'ls', description: 'x' } },
        async () => toolResult('a'),
      )
      await writer.stop()

      const mixer = createRecorder({ dir })
      await mixer.startPlayback('soft2', 'remix')
      await assert.rejects(
        () => mixer.toolExecute({ name: 'ops_bash', arguments: { command: 'rm -rf /', description: 'x' } }, async () => {
          throw new Error('must not execute')
        }),
        /replay miss \(tool\)/u,
      )
      await mixer.stop()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('lifecycle', () => {
  it('reports off, records, and stops without leaking a tape', async () => {
    const dir = await tempDir()
    try {
      const recorder = createRecorder({ dir })
      assert.equal(recorder.mode, 'off')
      const off = await recorder.stop()
      assert.match(off.message, /already off/u)
      await recorder.startRecording('life')
      assert.equal(recorder.mode, 'record')
      // Starting a second tape closes the first one instead of failing.
      const second = await recorder.startRecording('life-2')
      assert.match(second.message, /life-2/u)
      await recorder.stop()
      assert.equal(recorder.mode, 'off')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects replay without a name and for a missing tape', async () => {
    const dir = await tempDir()
    try {
      const recorder = createRecorder({ dir })
      await assert.rejects(() => recorder.startPlayback('', 'replay'), /needs a tape name/u)
      await assert.rejects(() => recorder.startPlayback('does-not-exist', 'replay'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
