/**
 * Cassette tape engine — deterministic key/value journal for model and tool
 * responses.
 *
 * A tape is a newline-delimited JSON file. The first record is a header; every
 * later record is either an `llm` recording (one streamed model response) or a
 * `tool` recording (one tool outcome). Records are append-only and ordered, so
 * a key that repeats during a run (the same request twice, the same tool call
 * twice) keeps its own subsequence and replays in the same order.
 *
 * The engine is deliberately dependency-free and synchronous in its matching
 * logic: hashing is pure, reading builds one in-memory index, and the writer
 * serialises appends through a promise chain so the agent loop never waits on
 * disk inside a stream.
 *
 * @module dsh-cassette/tape
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { readdir, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'

/** Current tape format version. Bumped whenever record semantics change. */
export const TAPE_VERSION = 1

/**
 * Stable JSON canonicalisation: object keys sorted, `undefined` normalised to
 * `null`, non-finite numbers normalised to `null`. Two structurally equal
 * values always produce the same string, which is what makes request hashing
 * survive property-order differences between runs.
 * @param {unknown} value - any JSON-domain value.
 * @returns {string} canonical JSON text.
 */
export function canonicalJson(value) {
  if (value === undefined || value === null) return 'null'
  const type = typeof value
  if (type === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (type === 'object') {
    const record = /** @type {Record<string, unknown>} */ (value)
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  // Symbols/functions cannot reach a tape; normalise rather than throw so a
  // single odd value never kills a recording.
  return 'null'
}

/**
 * Short stable digest of one canonical value.
 * @param {unknown} value - value to digest.
 * @returns {string} 32 hex characters.
 */
export function digest(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 32)
}

/**
 * The request fields that decide whether two model calls are "the same call".
 * Session identity, cancellation, and wall-clock are excluded: a tape must stay
 * shareable across sessions and machines.
 * @param {Record<string, any>} options - a `GenerateOptions` value.
 * @returns {Record<string, unknown>} fingerprinted subset.
 */
export function llmFingerprint(options) {
  return {
    v: TAPE_VERSION,
    provider: options.provider,
    model: options.model,
    reasoningEffort: options.reasoningEffort ?? null,
    system: options.system ?? null,
    messages: options.messages ?? null,
    tools: options.tools ?? null,
    toolHistory: options.toolHistory ?? null,
    temperature: options.temperature ?? null,
    maxTokens: options.maxTokens ?? null,
    stop: options.stop ?? null,
    purpose: options.purpose ?? null,
  }
}

/**
 * Per-field digests used to explain a replay miss. Comparing these tells the
 * user *which* part of the request drifted instead of only that it drifted.
 * @param {Record<string, unknown>} fingerprint - from {@link llmFingerprint}.
 * @returns {Record<string, string>} field name to digest.
 */
export function fieldDigests(fingerprint) {
  const config = {
    reasoningEffort: fingerprint.reasoningEffort,
    temperature: fingerprint.temperature,
    maxTokens: fingerprint.maxTokens,
    stop: fingerprint.stop,
  }
  return {
    provider: digest(fingerprint.provider),
    model: digest(fingerprint.model),
    purpose: digest(fingerprint.purpose),
    system: digest(fingerprint.system),
    messages: digest(fingerprint.messages),
    tools: digest(fingerprint.tools),
    toolHistory: digest(fingerprint.toolHistory),
    config: digest(config),
  }
}

/**
 * Human-readable explanation of the first few diverging fields.
 * @param {Record<string, string>} recorded - digests stored with the recording.
 * @param {Record<string, string>} current - digests of the live request.
 * @returns {string} comma-separated field names, or an empty string.
 */
export function describeDrift(recorded, current) {
  if (!recorded) return ''
  const drifted = Object.keys(current).filter(field => recorded[field] !== current[field])
  return drifted.join(', ')
}

/** One ordered bucket per recording key. */
class KeyIndex {
  constructor() {
    /** @type {Map<string, Array<Record<string, any>>>} */
    this.records = new Map()
    /** @type {Map<string, number>} */
    this.cursors = new Map()
  }

  /**
   * Append one record to its key's sequence.
   * @param {string} kind - `llm` or `tool`.
   * @param {string} key - fingerprint digest.
   * @param {Record<string, any>} record - stored record.
   * @returns {void}
   */
  add(kind, key, record) {
    const slot = `${kind}:${key}`
    const bucket = this.records.get(slot)
    if (bucket) bucket.push(record)
    else this.records.set(slot, [record])
  }

  /**
   * Consume the next recording for a key.
   * @param {string} kind - `llm` or `tool`.
   * @param {string} key - fingerprint digest.
   * @returns {Record<string, any> | undefined} the record, or undefined when exhausted.
   */
  take(kind, key) {
    const slot = `${kind}:${key}`
    const bucket = this.records.get(slot)
    if (!bucket) return undefined
    const cursor = this.cursors.get(slot) ?? 0
    if (cursor >= bucket.length) return undefined
    this.cursors.set(slot, cursor + 1)
    return bucket[cursor]
  }

  /** @returns {number} how many recordings remain unconsumed. */
  get remaining() {
    let total = 0
    for (const [slot, bucket] of this.records) total += bucket.length - (this.cursors.get(slot) ?? 0)
    return total
  }
}

/**
 * Append-only tape writer. Appends are chained so concurrent recordings cannot
 * interleave partial lines, and the agent loop is never blocked on disk.
 */
export class TapeWriter {
  /**
   * @param {string} path - absolute tape path.
   */
  constructor(path) {
    this.path = path
    this.count = 0
    this.bytes = 0
    /** @type {Promise<void>} */
    this.queue = Promise.resolve()
    this.failed = undefined
  }

  /**
   * Create the tape and write its header.
   * @param {string} path - absolute tape path.
   * @param {Record<string, unknown>} header - header record.
   * @returns {Promise<TapeWriter>} the ready writer.
   */
  static async create(path, header) {
    await mkdir(dirname(path), { recursive: true })
    const writer = new TapeWriter(path)
    writer.append(header)
    await writer.queue
    return writer
  }

  /**
   * Queue one record.
   * @param {Record<string, any>} record - JSON-serialisable record.
   * @returns {void}
   */
  append(record) {
    let line
    try {
      line = `${JSON.stringify(record)}\n`
    } catch (error) {
      // A recording that cannot be serialised must never break the live run;
      // mark the tape as imperfect so status can report it.
      this.failed = error instanceof Error ? error.message : String(error)
      return
    }
    this.count += 1
    this.bytes += line.length
    this.queue = this.queue
      .then(() => appendFile(this.path, line, 'utf8'))
      .catch((error) => {
        this.failed = error instanceof Error ? error.message : String(error)
      })
  }

  /**
   * Wait for every queued append.
   * @returns {Promise<void>} settles when the tape is on disk.
   */
  async close() {
    await this.queue
  }
}

/** Read and structurally validate every record of one tape, preserving file order. */
/**
 * Parse a tape file once into its header and ordered records.
 * @param {string} path - absolute tape path.
 * @returns {Promise<{header: Record<string, any>, records: Array<Record<string, any>>}>} parsed tape.
 */
export async function parseTape(path) {
  const records = []
  /** @type {Record<string, any>} */
  let header = { type: 'tape/header', v: TAPE_VERSION }
  let lineNumber = 0
  const stream = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  for await (const line of lines) {
    lineNumber += 1
    if (line.trim() === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      // A truncated final line is expected when a recording run was killed;
      // it is reported by `verify` rather than thrown here.
      continue
    }
    if (record?.type === 'tape/header') {
      header = record
      continue
    }
    records.push(record)
  }
  if (lineNumber === 0) throw new Error(`tape is empty: ${path}`)
  return { header, records }
}

/** Read-only tape index used by replay. */
export class TapeReader {
  /**
   * @param {string} path - absolute tape path.
   * @param {KeyIndex} index - parsed index.
   * @param {Record<string, any>} header - tape header.
   */
  constructor(path, index, header) {
    this.path = path
    this.index = index
    this.header = header
  }

  /**
   * Parse a tape file into an index.
   * @param {string} path - absolute tape path.
   * @returns {Promise<TapeReader>} the loaded reader.
   */
  static async load(path) {
    const { header, records } = await parseTape(path)
    const index = new KeyIndex()
    for (const record of records) {
      if (typeof record?.kind !== 'string' || typeof record?.key !== 'string') continue
      index.add(record.kind, record.key, record)
      // A tool recording also answers under its relaxed key, so a live model
      // that rewords a cosmetic argument field still finds it.
      if (typeof record.softKey === 'string' && record.softKey !== '') {
        index.add('soft', record.softKey, record)
      }
    }
    return new TapeReader(path, index, header)
  }

  /**
   * Consume the next recording for a key.
   * @param {'llm' | 'tool'} kind - recording kind.
   * @param {string} key - fingerprint digest.
   * @returns {Record<string, any> | undefined} the record, or undefined on miss.
   */
  take(kind, key) {
    return this.index.take(kind, key)
  }

  /**
   * Find the recorded call closest to a live one, for miss diagnostics.
   * @param {'llm' | 'tool'} kind - recording kind.
   * @param {Record<string, string>} digests - per-field digests of the live call.
   * @returns {{diff: number, fieldDigests: Record<string, string>} | undefined} the closest recording.
   */
  nearest(kind, digests) {
    const prefix = `${kind}:`
    let best
    for (const [slot, bucket] of this.index.records) {
      if (!slot.startsWith(prefix)) continue
      for (const record of bucket) {
        const stored = record.fieldDigests
        if (stored === undefined || stored === null) continue
        let diff = 0
        for (const field of Object.keys(digests)) {
          if (stored[field] !== digests[field]) diff += 1
        }
        if (best === undefined || diff < best.diff) best = { diff, fieldDigests: stored }
      }
    }
    return best
  }

  /** @returns {number} how many recordings the tape holds. */
  get size() {
    let total = 0
    for (const bucket of this.index.records.values()) total += bucket.length
    return total
  }
}

/**
 * List tape files in a directory, newest first.
 * @param {string} dir - tape directory.
 * @returns {Promise<Array<{name: string, path: string, bytes: number, createdAt: number}>>} tape summaries.
 */
export async function listTapes(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const tapes = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    const path = join(dir, entry.name)
    try {
      const info = await stat(path)
      tapes.push({
        name: entry.name.slice(0, -'.jsonl'.length),
        path,
        bytes: info.size,
        createdAt: info.mtimeMs,
      })
    } catch {
      // A tape removed between readdir and stat is simply not listed.
    }
  }
  return tapes.sort((left, right) => right.createdAt - left.createdAt)
}
