/**
 * Recorder core — mode machine, tape lifecycle, and the two interception
 * handlers, with no dependency on Cordis, DSH services, or any module that
 * needs the harness runtime. `index.js` is the thin adapter that binds this
 * core to `llm/stream`, `tools/execute`, and the control tool, which keeps the
 * interesting logic unit-testable outside a running Harness.
 *
 * @module dsh-cassette/recorder
 */

import { join } from 'node:path'
import {
  TAPE_VERSION,
  TapeReader,
  TapeWriter,
  describeDrift,
  digest,
  fieldDigests,
  listTapes,
  llmFingerprint,
} from './tape.js'

/** Modes a recorder can be in. */
export const MODES = ['off', 'record', 'replay', 'remix']

/**
 * Name of the control tool. Its own calls stay live in every mode, because in
 * replay mode it is the only way back out.
 */
export const CONTROL_TOOL = 'cassette'

/**
 * Argument fields that carry presentation wording rather than meaning. A live
 * model rewrites these freely (a bash call's `description`), so they are
 * excluded from the relaxed key — never from the exact key.
 */
export const COSMETIC_ARG_FIELDS = ['description']

/**
 * Relaxed call digest: the exact key minus cosmetic fields.
 * @param {string} name - tool name.
 * @param {unknown} args - parsed arguments.
 * @returns {string} the relaxed digest.
 */
export function softArgsKey(name, args) {
  let pruned = args ?? null
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    pruned = {}
    for (const [field, value] of Object.entries(args)) {
      if (!COSMETIC_ARG_FIELDS.includes(field)) pruned[field] = value
    }
  }
  return digest({ v: TAPE_VERSION, name, args: pruned })
}

/**
 * Sanitise a user-supplied tape name into a filename stem.
 * @param {string} name - raw name.
 * @returns {string} safe stem.
 */
export function safeName(name) {
  const cleaned = String(name).trim().replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^[-.]+/u, '')
  return cleaned === '' ? 'tape' : cleaned.slice(0, 120)
}

/**
 * Default tape name: sortable timestamp plus a short random suffix, so two
 * recordings started in the same second never collide.
 * @returns {string} tape stem.
 */
export function defaultName() {
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..*/u, '').replace('T', '-')
  return `tape-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * Serialise a tool outcome into its tape form. The pipeline result is frozen
 * and may carry brand-typed values; a JSON round trip unfreezes it and keeps
 * only what a replay can hand back.
 * @param {Record<string, any>} result - pipeline outcome.
 * @returns {Record<string, any>} plain JSON record.
 */
export function serializeResult(result) {
  return JSON.parse(JSON.stringify({
    isError: result.isError,
    value: result.value,
    content: result.content,
    error: result.error,
    meta: result.meta,
    additionalContexts: result.additionalContexts,
    concludesTurn: result.concludesTurn,
  }))
}

/**
 * Rebuild a tool outcome from its tape form.
 * @param {Record<string, any>} stored - recorded outcome.
 * @returns {Record<string, any>} a fresh object safe to hand to the pipeline.
 */
export function reviveResult(stored) {
  return JSON.parse(JSON.stringify(stored))
}

/**
 * Short argument preview for diagnostics.
 * @param {unknown} args - parsed tool arguments.
 * @returns {string} at most 120 characters.
 */
export function shortArgs(args) {
  let text
  try {
    text = JSON.stringify(args) ?? 'undefined'
  } catch {
    text = '<unprintable>'
  }
  return text.length <= 120 ? text : `${text.slice(0, 117)}...`
}

/**
 * Create one recorder.
 * @param {object} options - recorder options.
 * @param {string | (() => string)} options.dir - tape directory, or a function that resolves it at call time (a tape belongs to the Session that started it, so the directory is not known until then).
 * @param {boolean} [options.includePayloads] - store full request payloads.
 * @param {'fail' | 'live'} [options.onMiss] - remix behaviour for an unrecorded tool.
 * @returns {object} recorder with lifecycle methods and the two handlers.
 */
export function createRecorder(options) {
  const dirOption = options.dir
  const includePayloads = options.includePayloads === true
  const onMiss = options.onMiss === 'live' ? 'live' : 'fail'

  /** @returns {string} the directory tapes are written to right now. */
  function currentDir() {
    return typeof dirOption === 'function' ? dirOption() : dirOption
  }

  /** @type {{mode: string, name: string, source: string, writer: any, reader: any, startedAt: number}} */
  const state = { mode: 'off', name: '', source: '', writer: null, reader: null, startedAt: 0 }
  const stats = { llmRecorded: 0, toolRecorded: 0, llmReplayed: 0, llmMissed: 0, toolReplayed: 0, toolMissed: 0, toolRelaxed: 0 }

  /** @returns {string} one-line counter summary. */
  function statLine() {
    return `llm ${stats.llmReplayed} replayed / ${stats.llmRecorded} recorded, `
      + `tools ${stats.toolReplayed} replayed / ${stats.toolRecorded} recorded`
      + (stats.toolRelaxed > 0 ? ` (${stats.toolRelaxed} relaxed)` : '')
      + `, ${stats.llmMissed + stats.toolMissed} miss`
  }

  /** Reset counters for a new tape session. */
  function resetStats() {
    for (const key of Object.keys(stats)) stats[key] = 0
  }

  /**
   * Finish the active tape.
   * @returns {Promise<{mode: string, message: string, stats: string}>} summary.
   */
  async function stop() {
    const previousMode = state.mode
    const previousName = state.mode === 'replay' ? state.source : state.name
    const writer = state.writer
    const summary = statLine()
    state.mode = 'off'
    state.name = ''
    state.source = ''
    state.reader = null
    state.writer = null
    if (writer) {
      await writer.close()
      const failure = writer.failed === undefined ? '' : ` (write errors: ${writer.failed})`
      return {
        mode: 'off',
        message: `Stopped ${previousMode} tape "${previousName}" — ${writer.count} records, ${writer.bytes} bytes written${failure}.`,
        stats: summary,
      }
    }
    return { mode: 'off', message: `Cassette already off (was ${previousMode}).`, stats: summary }
  }

  /**
   * Start recording to a new tape.
   * @param {string} [name] - tape stem; a generated one is used when empty.
   * @returns {Promise<{mode: string, message: string}>} summary.
   */
  async function startRecording(name) {
    const requested = typeof name === 'string' ? name.trim() : ''
    if (state.mode !== 'off') await stop()
    const stem = requested === '' ? defaultName() : safeName(requested)
    const path = join(currentDir(), `${stem}.jsonl`)
    state.writer = await TapeWriter.create(path, {
      type: 'tape/header',
      v: TAPE_VERSION,
      created: new Date().toISOString(),
      plugin: 'dsh-cassette',
      includePayloads,
    })
    state.mode = 'record'
    state.name = stem
    state.startedAt = Date.now()
    resetStats()
    return { mode: 'record', message: `Recording to "${stem}" (${path}).` }
  }

  /**
   * Arm a tape for replay or remix.
   * @param {string} name - tape stem.
   * @param {'replay' | 'remix'} mode - replay everything, or only the tool layer.
   * @returns {Promise<{mode: string, message: string}>} summary.
   */
  async function startPlayback(name, mode) {
    const requested = typeof name === 'string' ? name.trim() : ''
    if (requested === '') throw new Error('cassette: replay needs a tape name; call action "list" to see tapes')
    if (state.mode !== 'off') await stop()
    const stem = safeName(requested)
    const path = join(currentDir(), `${stem}.jsonl`)
    const reader = await TapeReader.load(path)
    state.source = stem
    state.startedAt = Date.now()
    resetStats()

    if (mode === 'remix') {
      const target = `${stem}-remix-${new Date().toISOString().replace(/[-:]/gu, '').replace(/\..*/u, '').slice(9)}`
      state.writer = await TapeWriter.create(join(currentDir(), `${target}.jsonl`), {
        type: 'tape/header',
        v: TAPE_VERSION,
        created: new Date().toISOString(),
        plugin: 'dsh-cassette',
        includePayloads,
        source: stem,
      })
      state.reader = reader
      state.name = target
      state.mode = 'remix'
      return {
        mode: 'remix',
        message: `Remixing "${stem}": the model runs live and is recorded to "${target}", tool calls are answered from the source tape.`,
      }
    }

    state.reader = reader
    state.name = stem
    state.mode = 'replay'
    return {
      mode: 'replay',
      message: `Replaying "${stem}" (${reader.size} recordings): the model and every tool are answered from the tape — no network, no tool execution, no cost.`,
    }
  }

  /**
   * Explain a replay miss.
   * @param {'llm' | 'tool'} kind - which layer missed.
   * @param {Record<string, string>} digests - per-field digests of the live call.
   * @param {string} detail - short description of the live call.
   * @returns {Error} the error to throw.
   */
  function missError(kind, digests, detail) {
    const nearest = state.reader?.nearest?.(kind, digests)
    const drifted = nearest === undefined ? '' : describeDrift(nearest.fieldDigests, digests)
    const hint = drifted === ''
      ? 'no close recording exists in this tape'
      : `closest recorded ${kind} call differs in: ${drifted}`
    // The remedy differs by mode: in replay the model output itself comes from
    // the tape, so a miss means the run started somewhere else; in remix the
    // model is live, so a miss means it produced a call the tape never saw.
    const remedy = state.mode === 'remix'
      ? (kind === 'tool'
        ? 'In remix a live model must reproduce the recorded call exactly, every argument field included. '
          + 'Set onMiss: "live" to let an unrecorded call execute for real, or record a new tape.'
        : 'In remix the model runs live, so its request may legitimately differ from the recorded one; '
          + 're-record the tape if the change is intended.')
      : 'Record a fresh tape, or use mode "remix" to keep tool answers frozen while the model runs live.'
    return new Error(
      `cassette replay miss (${kind}): ${detail}. ${hint}. The run diverged from the tape, so nothing was executed. ${remedy}`,
    )
  }

  /**
   * Write one model recording.
   * @param {string} key - request digest.
   * @param {Record<string, string>} fields - per-field digests.
   * @param {Record<string, any>} fingerprint - full request fingerprint.
   * @param {Array<any>} chunks - streamed chunks.
   * @param {number} elapsedMs - wall time.
   * @param {Record<string, any>} request - the live request options.
   * @returns {void}
   */
  function recordLlm(key, fields, fingerprint, chunks, elapsedMs, request) {
    stats.llmRecorded += 1
    const complete = chunks.some(chunk => chunk?.type === 'finish')
    const record = {
      type: 'tape/llm',
      kind: 'llm',
      key,
      fieldDigests: fields,
      provider: request.provider,
      model: request.model,
      purpose: request.purpose ?? null,
      createdAt: new Date().toISOString(),
      elapsedMs,
      complete,
      chunks,
    }
    if (includePayloads) record.request = fingerprint
    state.writer?.append(record)
  }

  /**
   * Write one tool recording.
   * @param {string} key - call digest.
   * @param {Record<string, any>} exec - the executed call.
   * @param {Record<string, any>} result - its outcome.
   * @param {number} elapsedMs - wall time.
   * @returns {void}
   */
  function recordTool(key, exec, result, elapsedMs) {
    stats.toolRecorded += 1
    state.writer?.append({
      type: 'tape/tool',
      kind: 'tool',
      key,
      softKey: softArgsKey(exec.name, exec.arguments),
      name: exec.name,
      createdAt: new Date().toISOString(),
      elapsedMs,
      result: serializeResult(result),
    })
  }

  /**
   * `llm/stream` handler.
   * @param {Record<string, any>} request - the assembled request.
   * @param {() => AsyncIterable<any>} next - the downstream stream factory.
   * @returns {AsyncIterable<any>} the chunk stream.
   */
  function llmStream(request, next) {
    if (state.mode === 'off') return next()
    const fingerprint = llmFingerprint(request)
    const key = digest(fingerprint)

    if (state.mode === 'record' || state.mode === 'remix') {
      const live = next()
      return (async function* recorded() {
        const started = Date.now()
        const chunks = []
        let finished = false
        try {
          for await (const chunk of live) {
            chunks.push(chunk)
            yield chunk
          }
          finished = true
        } finally {
          // A run killed mid-stream still leaves an inspectable partial
          // recording; it is stored `complete: false` and never replayed.
          if (finished || chunks.length > 0) {
            recordLlm(key, fieldDigests(fingerprint), fingerprint, chunks, Date.now() - started, request)
          }
        }
      })()
    }

    return (async function* replayed() {
      const record = state.reader?.take('llm', key)
      if (record === undefined) {
        stats.llmMissed += 1
        const messageCount = Array.isArray(request.messages) ? request.messages.length : 0
        throw missError('llm', fieldDigests(fingerprint), `${request.provider}/${request.model} with ${messageCount} messages`)
      }
      if (record.complete === false) {
        stats.llmMissed += 1
        throw new Error(`cassette replay miss (llm): the ${request.provider}/${request.model} recording was interrupted while it was written and cannot be replayed.`)
      }
      stats.llmReplayed += 1
      for (const chunk of record.chunks) yield chunk
    })()
  }

  /**
   * `tools/execute` handler.
   * @param {Record<string, any>} exec - the pending call.
   * @param {() => Promise<any>} next - the downstream execution.
   * @returns {Promise<any>} the outcome.
   */
  async function toolExecute(exec, next) {
    if (state.mode === 'off') return next()
    if (exec.name === CONTROL_TOOL) return next()

    const key = digest({ v: TAPE_VERSION, name: exec.name, args: exec.arguments ?? null })
    const replayable = state.mode === 'replay' || state.mode === 'remix'

    if (replayable) {
      const record = state.reader?.take('tool', key)
      if (record !== undefined) {
        stats.toolReplayed += 1
        const replay = reviveResult(record.result)
        if (state.mode === 'remix') recordTool(key, exec, replay, record.elapsedMs ?? 0)
        return replay
      }
      // A live model rewords cosmetic argument fields, so fall back to the
      // relaxed bucket. That bucket is ordered exactly like the exact one, which
      // keeps the choice deterministic rather than best-effort: the same run
      // always receives the same recording.
      const relaxed = state.reader?.take('soft', softArgsKey(exec.name, exec.arguments))
      if (relaxed !== undefined) {
        stats.toolReplayed += 1
        stats.toolRelaxed += 1
        const replay = reviveResult(relaxed.result)
        if (state.mode === 'remix') recordTool(key, exec, replay, relaxed.elapsedMs ?? 0)
        return replay
      }
      if (state.mode === 'replay' || onMiss === 'fail') {
        stats.toolMissed += 1
        throw missError('tool', { name: digest(exec.name), args: digest(exec.arguments ?? null) }, `${exec.name}(${shortArgs(exec.arguments)})`)
      }
    }

    const started = Date.now()
    const result = await next()
    if (state.mode === 'record' || state.mode === 'remix') {
      recordTool(key, exec, result, Date.now() - started)
    }
    return result
  }

  return {
    get dir() {
      return currentDir()
    },
    get mode() {
      return state.mode
    },
    get name() {
      return state.name
    },
    get source() {
      return state.source
    },
    get stats() {
      return { ...stats }
    },
    statLine,
    startRecording,
    startPlayback,
    stop,
    list: () => listTapes(currentDir()),
    llmStream,
    toolExecute,
  }
}
