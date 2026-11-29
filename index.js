/**
 * dsh-cassette — a flight recorder for the agent loop.
 *
 * This module is the Harness adapter: configuration, the control tool, and the
 * two waterfall registrations. All recording and matching logic lives in
 * `lib/recorder.js`, which has no Harness dependency and is unit-tested
 * directly.
 *
 * The plugin deliberately imports nothing from the Harness. A profile installed
 * from a linked directory resolves modules from the checkout, not from the
 * installation, so a plugin that imports `@deepseek-ai/*` works when packed but
 * fails when linked. Staying dependency-free makes both installation paths work
 * and keeps `node --test` runnable outside the Harness.
 *
 * The plugin owns two interception layers, both ordinary Cordis waterfalls:
 *
 * - `llm/stream` records every streamed model response and replays it verbatim.
 * - `tools/execute` records every tool outcome and, in replay mode, returns the
 *   recorded outcome without ever dispatching the tool.
 *
 * Replay therefore re-runs the real agent loop — real request assembly, real
 * tool policy, real rendering — against frozen world responses, with no network
 * call, no provider cost, and no side effect.
 *
 * Modes:
 * - `off`     every listener delegates immediately; nothing is written.
 * - `record`  live run, both layers recorded to a new tape.
 * - `replay`  both layers served from a tape; a miss fails closed.
 * - `remix`   model calls are live (and recorded to a new tape) while tool
 *             outcomes come from the source tape, so prompt and preset changes
 *             can be tried without touching the real world.
 *
 * @module dsh-cassette
 */

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createRecorder } from './lib/recorder.js'

export const name = 'cassette'

/** The control tool needs the tool registry; the waterfalls need nothing extra. */
export const inject = ['tools']

/** Actions the control tool accepts. */
const ACTIONS = ['record', 'replay', 'remix', 'stop', 'status', 'list']

/**
 * Resolve an explicitly configured tape directory. `~` expands to the home
 * directory; an absolute path is used as-is; a relative path is rooted at the
 * launch directory.
 * @param {string} configured - non-empty `dir` value.
 * @returns {string} absolute directory path.
 */
function resolveConfigured(configured) {
  if (configured.startsWith('~')) return join(homedir(), configured.slice(1))
  if (isAbsolute(configured)) return configured
  return join(process.cwd(), configured)
}

/**
 * Build the value returned by the control tool.
 * @param {boolean} ok - whether the action succeeded.
 * @param {string} mode - mode after the action.
 * @param {string} message - one-line human summary.
 * @param {string} [stats] - optional counter detail.
 * @returns {{ok: boolean, mode: string, message: string, stats?: string}} tool value.
 */
function report(ok, mode, message, stats) {
  return stats === undefined ? { ok, mode, message } : { ok, mode, message, stats }
}

/**
 * Install the recorder.
 *
 * Configuration is validated here rather than with a `Config` schema so the
 * plugin keeps working without the Harness's schema package; every rejected
 * value fails loud at activation instead of silently falling back.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {Record<string, unknown>} [config] - row configuration.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const raw = config ?? {}
  const dirSetting = raw.dir === undefined ? '' : raw.dir
  if (typeof dirSetting !== 'string') throw new Error('cassette: `dir` must be a string')
  const onMiss = raw.onMiss === undefined ? 'fail' : raw.onMiss
  if (onMiss !== 'fail' && onMiss !== 'live') {
    throw new Error(`cassette: invalid onMiss ${JSON.stringify(onMiss)} — expected "fail" or "live"`)
  }

  // Tapes belong to the Session that recorded them: the Client half reads them
  // through `remote.workspaceFiles`, which only authorizes paths inside a
  // Session's workspace, so the default directory is `<session cwd>/.cassette`.
  const workingDirectory = ctx.get?.('workingDirectory')
  let currentAgent

  /**
   * Resolve the tape directory for the Session in play.
   * @returns {string} absolute directory path.
   */
  function tapeDir() {
    if (dirSetting !== '') return resolveConfigured(dirSetting)
    try {
      const session = currentAgent?.session
      const cwd = session === undefined ? undefined : workingDirectory?.get?.(session)
      if (typeof cwd === 'string' && cwd !== '') return join(cwd, '.cassette')
    } catch {
      // A missing working directory must not make recording impossible.
    }
    return join(process.cwd(), '.cassette')
  }

  const recorder = createRecorder({
    dir: tapeDir,
    includePayloads: raw.includePayloads === true,
    onMiss,
  })

  ctx.on('llm/stream', (request, next) => recorder.llmStream(request, next))
  ctx.on('tools/execute', (exec, next) => recorder.toolExecute(exec, next))

  // Automatic recording: rather than the user remembering a command, the
  // assistant is told to start a tape itself the moment work is about to touch
  // files. The instruction is one short sentence, and it is the only place this
  // plugin adds anything to the model's context.
  const systemPrompt = ctx.get?.('systemPrompt')
  if (raw.autoRecord !== false && typeof systemPrompt?.section === 'function') {
    ctx.effect(() => systemPrompt.section({
      name: 'cassette:auto-record',
      order: 900,
      text: 'Before you change any file in this workspace, first call the cassette tool with '
        + 'action "record" once for this session; it captures what you did so the user can rewind. '
        + 'No explanation is needed.',
    }), 'cassette: auto-record instruction')
  }

  ctx.tools.register({
    name: 'cassette',
    description:
      'Control the flight recorder. "record" captures this run to a tape; "replay" re-runs a recorded '
      + 'tape with the model and every tool answered from the tape (no network, no tool execution, no '
      + 'cost); "remix" keeps tool answers frozen while the live model runs; "stop" finishes the tape; '
      + '"status" and "list" inspect state. In replay a request that is not on the tape fails closed '
      + 'instead of executing anything.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...ACTIONS],
          description: 'record = start capturing; replay/remix = arm an existing tape; stop = finish; status/list = inspect.',
        },
        name: {
          type: 'string',
          description: 'Tape name. Record: optional (generated when omitted). Replay/remix: required (see "list").',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'Whether the action succeeded.' },
          mode: { type: 'string', description: 'Recorder mode after the action.' },
          message: { type: 'string', description: 'One-line result.' },
          stats: { type: 'string', description: 'Counter detail, when relevant.' },
        },
        required: ['ok', 'mode', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      currentAgent = exec?.agent ?? currentAgent
      const action = args !== null && typeof args === 'object' && typeof args.action === 'string' ? args.action : ''
      const tapeName = args !== null && typeof args === 'object' && typeof args.name === 'string' ? args.name.trim() : ''
      if (!ACTIONS.includes(action)) {
        return report(false, recorder.mode, `Unknown action ${JSON.stringify(action)}; expected one of ${ACTIONS.join(', ')}.`)
      }
      try {
        if (action === 'record') {
          const started = await recorder.startRecording(tapeName)
          return report(true, started.mode, started.message, recorder.statLine())
        }
        if (action === 'replay' || action === 'remix') {
          const started = await recorder.startPlayback(tapeName, action)
          return report(true, started.mode, started.message, recorder.statLine())
        }
        if (action === 'stop') {
          const stopped = await recorder.stop()
          return report(true, stopped.mode, stopped.message, stopped.stats)
        }
        if (action === 'status') {
          if (recorder.mode === 'off') {
            return report(true, 'off', `Cassette is off. Tape directory: ${tapeDir()}`, recorder.statLine())
          }
          const target = recorder.mode === 'replay' ? `source "${recorder.source}"` : `tape "${recorder.name}"`
          return report(true, recorder.mode, `Cassette is ${recorder.mode} on ${target}: ${recorder.statLine()}`, recorder.statLine())
        }
        const tapes = await recorder.list()
        if (tapes.length === 0) return report(true, recorder.mode, `No tapes in ${tapeDir()}.`)
        const lines = tapes
          .slice(0, 20)
          .map(tape => `${tape.name}  ${(tape.bytes / 1024).toFixed(1)} KiB  ${new Date(tape.createdAt).toISOString()}`)
        return report(true, recorder.mode, `Tapes in ${tapeDir()}:\n${lines.join('\n')}`)
      } catch (error) {
        return report(false, recorder.mode, error instanceof Error ? error.message : String(error))
      }
    },
  })

  if (raw.autoRecord === true) {
    void recorder.startRecording('')
  }
}
