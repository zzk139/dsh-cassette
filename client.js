/**
 * dsh-cassette — Client half.
 *
 * Two contributions:
 *
 * 1. A Turn-tail control (`conversation.chat.turnTail`) that forks the Session at
 *    that Turn's closing sequence, opens the child, and carries the Turn's own
 *    instruction into the child's composer so the work can be re-run from there.
 * 2. A tape library tab in the right Sidebar (`sidebar.right.pane.tab`), which
 *    lists the tapes the Host wrote for this workspace and summarises each one.
 *
 * The tab reaches the Sidebar through its public path only: the definition into
 * `ctx.sidebarRightTabs`, the body into the keyed `sidebar.right.pane.tab` seat
 * under the definition's id. Tapes are read through `remote.workspaceFiles`,
 * which is why the Host writes `<session cwd>/.cassette`: workspace-relative is
 * the only thing that call authorizes.
 *
 * @module dsh-cassette/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-cassette',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace for this plugin's Client strings. */
    const NS = 'cassette'
    /** Registry id of the tape library tab; also the key of its body seat. */
    const TAB_ID = 'dsh-cassette/tape-library'
    /** Kind `openTab` names to open the library. */
    const TAB_KIND = 'cassette.tape'
    /** Workspace-relative directory the Host writes tapes into. */
    const TAPE_DIR = '.cassette'
    /** Line window read per tape; enough to count records without loading huge files. */
    const TAPE_LINES = 800

    /**
     * Prefills waiting for a Session to mount its composer, keyed by Session id.
     * @type {Map<string, string>}
     */
    const pendingPrefill = new Map()

    /** A signal nothing cancels: the Remote calls need one, and a stale read is harmless. */
    function idleSignal() {
      return new AbortController().signal
    }

    /**
     * Format a byte count.
     * @param {number} bytes - size in bytes.
     * @returns {string} human size.
     */
    function size(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '?'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
      return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
    }

    /**
     * Parse one tape's text into a summary plus one row per recording.
     * @param {string} text - newline-delimited tape records.
     * @returns {{models: number, tools: number, incomplete: number, steps: Array<Record<string, any>>}} parsed tape.
     */
    function parseTape(text) {
      const summary = { models: 0, tools: 0, incomplete: 0, steps: [] }
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        let record
        try {
          record = JSON.parse(line)
        } catch {
          continue
        }
        if (record?.kind === 'llm') {
          summary.models += 1
          const complete = record.complete !== false
          if (!complete) summary.incomplete += 1
          const chunks = Array.isArray(record.chunks) ? record.chunks : []
          let tokens
          for (let index = chunks.length - 1; index >= 0; index -= 1) {
            const chunk = chunks[index]
            if (chunk?.type !== 'usage' || chunk.usage === undefined) continue
            const input = chunk.usage.inputTokens
            const output = chunk.usage.outputTokens
            tokens = `${typeof input === 'number' ? input : 0}→${typeof output === 'number' ? output : 0}`
            break
          }
          summary.steps.push({
            kind: 'model',
            label: record.model ?? '?',
            ms: typeof record.elapsedMs === 'number' ? record.elapsedMs : 0,
            detail: [tokens === undefined ? '' : `${tokens} tok`, complete ? '' : 'incomplete'].filter(Boolean).join(' · '),
          })
        } else if (record?.kind === 'tool') {
          summary.tools += 1
          summary.steps.push({
            kind: 'tool',
            label: record.name ?? '?',
            ms: typeof record.elapsedMs === 'number' ? record.elapsedMs : 0,
            detail: record.result?.isError === true ? 'error' : 'ok',
          })
        }
      }
      return summary
    }

    /**
     * List and summarise the tapes in one Session's workspace.
     * @param {any} files - the `workspaceFiles` Remote namespace.
     * @param {string} sessionId - owning Session.
     * @param {string} dir - workspace-relative tape directory.
     * @returns {Promise<Array<{name: string, bytes: number, models: number, tools: number, incomplete: number}>>} tapes, largest first.
     */
    /**
     * Unwrap one Remote call result. The Remote face answers with an
     * `{ ok, value }` / `{ ok: false, error }` envelope rather than rejecting.
     * @param {any} raw - the Remote answer.
     * @param {string} what - label for error text.
     * @returns {any} the success value.
     */
    function unwrap(raw, what) {
      if (raw !== null && typeof raw === 'object' && raw.ok === false) {
        const failure = raw.error ?? {}
        throw new Error(`cassette: ${what} failed: ${failure.code ?? 'remote-error'} ${failure.message ?? ''}`.trim())
      }
      if (raw !== null && typeof raw === 'object' && raw.ok === true) {
        if ('value' in raw) return raw.value
        if ('result' in raw) return raw.result
      }
      return raw
    }

    async function summariseListing(files, sessionId, listing) {
      const tapes = []
      for (const entry of listing.entries ?? []) {
        if (entry.type !== 'file' || !entry.name.endsWith('.jsonl')) continue
        const path = listing.path === '' ? entry.name : `${listing.path}/${entry.name}`
        let summary = { models: 0, tools: 0, incomplete: 0 }
        let note = ''
        try {
          // `read` names a file by absolute path, while `list` speaks workspace
          // paths, so the stat in between is what bridges the two vocabularies.
          const stat = unwrap(await files.stat(sessionId, path, idleSignal()), 'stat')
          const page = unwrap(await files.read(sessionId, stat.absolutePath, { offset: 1, limit: TAPE_LINES }, idleSignal()), 'read')
          summary = parseTape(page.text ?? '')
          if (page.text === undefined) note = 'no text'
        } catch (error) {
          note = error instanceof Error ? error.message.slice(0, 80) : 'read failed'
        }
        tapes.push({
          name: entry.name.slice(0, -'.jsonl'.length),
          bytes: typeof entry.size === 'number' ? entry.size : 0,
          note,
          ...summary,
        })
      }
      return tapes.sort((left, right) => right.bytes - left.bytes)
    }

    /**
     * Extract the exact text of a Chat node, when it is a user message.
     * Only a complete read counts: the caller prefills nothing otherwise.
     * @param {any} node - a Chat node.
     * @returns {string} the text, or an empty string.
     */
    function userText(node) {
      if (node === undefined || node === null || node.kind !== 'user') return ''
      const candidates = [node.content, node.message?.content, node.data?.content]
      for (const content of candidates) {
        if (!Array.isArray(content)) continue
        const text = content
          .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('\n')
        if (text.trim() !== '') return text
      }
      return ''
    }

    /**
     * Read one Turn's user instruction through the live Chat stores.
     * @param {any} locations - Chat location index.
     * @param {any} nodes - Chat node store.
     * @param {number} turnNumber - owning Turn number.
     * @returns {string} the instruction, or an empty string when unavailable.
     */
    function turnInstruction(locations, nodes, turnNumber) {
      try {
        const keys = locations.getTurn(turnNumber)
        if (!Array.isArray(keys)) return ''
        for (const key of keys) {
          const text = userText(nodes.get(key))
          if (text !== '') return text
        }
      } catch {
        // An unreadable node is not a reason to guess.
      }
      return ''
    }

    /**
     * One quiet pill button styled from host theme tokens.
     * @param {{label: string, title: string, disabled?: boolean, onClick: () => void}} props - control props.
     * @returns {JSX.Element} the control.
     */
    function Pill({ label, title, disabled = false, onClick }) {
      const [hovered, setHovered] = React.useState(false)
      return h('button', {
        type: 'button',
        title,
        disabled,
        onClick,
        'aria-label': title,
        onMouseEnter: () => setHovered(true),
        onMouseLeave: () => setHovered(false),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          padding: '2px 10px',
          borderRadius: '999px',
          border: '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.28))',
          background: hovered && !disabled ? 'var(--dsw-alias-bg-secondary, rgba(127,127,127,0.12))' : 'transparent',
          color: 'var(--dsw-alias-text-secondary, inherit)',
          font: 'inherit',
          fontSize: '12px',
          lineHeight: '18px',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? '0.5' : '1',
          transition: 'background 120ms ease',
        },
      }, label)
    }

    /**
     * The Turn-tail row: fork here, and open the tape library.
     * @param {Record<string, any>} props - owner props, injected props, standard slot props.
     * @returns {JSX.Element} the row.
     */
    function TurnTailControls({ seq, t, turn, forkHere, openLibrary, sessionId, inputActions, useChat }) {
      const translate = typeof t === 'function' ? t : key => key
      const locations = useChat(snapshot => snapshot.locations)
      const nodes = useChat(snapshot => snapshot.nodes)
      const consumed = React.useRef(false)

      React.useEffect(() => {
        if (consumed.current) return
        consumed.current = true
        const text = pendingPrefill.get(sessionId)
        if (text === undefined) return
        pendingPrefill.delete(sessionId)
        try {
          inputActions?.setDraft?.(text)
        } catch {
          // A busy or absent composer drops the prefill rather than failing the
          // navigation that already succeeded.
        }
      }, [sessionId])

      return h('div', {
        style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', width: '100%', padding: '2px 0' },
      },
      h(Pill, {
        label: translate('forkHere'),
        title: translate('forkHereHint'),
        disabled: typeof seq !== 'number',
        onClick: () => forkHere(seq, turnInstruction(locations, nodes, turn?.turn)),
      }))
    }

    /**
     * The tape library pane.
     * @param {Record<string, any>} props - injected props.
     * @returns {JSX.Element} the pane.
     */
    function TapeLibrary({ t, loadTapes, inputActions }) {
      const translate = typeof t === 'function' ? t : key => key
      const [state, setState] = React.useState({ phase: 'loading', tapes: [], error: '' })
      const [nonce, setNonce] = React.useState(0)
      const [open, setOpen] = React.useState(null)

      React.useEffect(() => {
        let live = true
        setState(previous => ({ ...previous, phase: 'loading' }))
        // `loadTapes` reaches a Host service; letting it throw synchronously
        // would take the exception out of the effect and blank the whole pane,
        // so every failure is folded into a rejected promise here.
        let pending
        try {
          pending = Promise.resolve(loadTapes())
        } catch (error) {
          pending = Promise.reject(error)
        }
        pending
          .then((result) => {
            if (live) setState({ phase: 'ready', tapes: result?.tapes ?? [], error: result?.raw ?? '', debug: true })
          })
          .catch((error) => {
            if (live) setState({ phase: 'error', tapes: [], error: error instanceof Error ? error.message : String(error) })
          })
        return () => { live = false }
      }, [nonce])

      const muted = { fontSize: '12px', color: 'var(--dsw-alias-text-secondary, inherit)' }
      const pane = { overflowY: 'auto', height: '100%', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '6px' }

      const head = h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', paddingBottom: '4px' } },
        h('span', { style: muted }, state.phase === 'loading' ? translate('loading') : `${state.tapes.length} ${translate('tapes')}`),
        h(Pill, { label: translate('refresh'), title: translate('refresh'), onClick: () => setNonce(value => value + 1) }))

      if (state.phase === 'error') {
        return h('div', { style: pane }, head, h('div', { style: { ...muted, whiteSpace: 'pre-wrap' } }, state.error))
      }
      if (state.phase === 'ready' && state.tapes.length === 0) {
        return h('div', { style: pane }, head, h('div', { style: muted }, translate('empty')), h('div', { style: { ...muted, fontSize: '11px', opacity: 0.7 } }, state.error))
      }
      if (state.phase === 'loading' && state.tapes.length === 0) {
        return h('div', { style: pane }, head)
      }

      return h('div', { style: pane }, head, ...state.tapes.map((tape) => {
        const expanded = open === tape.name
        const steps = Array.isArray(tape.steps) ? tape.steps : []
        return h('div', {
          key: tape.name,
          onClick: () => setOpen(expanded ? null : tape.name),
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
            padding: '6px 8px',
            borderRadius: '6px',
            border: '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.2))',
            cursor: steps.length > 0 ? 'pointer' : 'default',
          },
        },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center' } },
          h('span', {
            style: { fontSize: '12px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, tape.name),
          h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 } },
            h('span', {
              role: 'button',
              title: translate('armHint'),
              onClick: (event) => {
                // The pane cannot reach the Host recorder itself, so it asks the
                // assistant to arm the tape: one click, Host-side execution.
                event.stopPropagation()
                try {
                  inputActions?.setDraft?.(`调用 cassette 工具：action="remix"，name="${tape.name}"。不要做别的事，不要解释。`)
                  inputActions?.submit?.()
                } catch {
                  // A locked composer drops the request rather than failing the pane.
                }
              },
              style: {
                padding: '1px 8px',
                borderRadius: '999px',
                border: '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.28))',
                fontSize: '11px',
                cursor: 'pointer',
                color: 'var(--dsw-alias-text-secondary, inherit)',
              },
            }, translate('arm')),
            h('span', { style: { ...muted, fontSize: '11px' } }, size(tape.bytes)))),
        h('div', { style: { ...muted, fontSize: '11px' } },
          `${tape.models} ${translate('models')} · ${tape.tools} ${translate('tools')}`
          + (tape.incomplete > 0 ? ` · ${tape.incomplete} ${translate('incomplete')}` : '')
          + (tape.note ? ` · ${tape.note}` : '')),
        expanded && steps.length > 0
          ? h('div', {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
              marginTop: '4px',
              paddingTop: '4px',
              borderTop: '1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.15))',
            },
          }, ...steps.slice(0, 120).map((step, index) => h('div', {
            key: `${tape.name}-${index}`,
            style: { display: 'flex', gap: '6px', fontSize: '11px', color: 'var(--dsw-alias-text-secondary, inherit)' },
          },
          h('span', { style: { width: '22px', flexShrink: 0, opacity: 0.6 } }, String(index + 1)),
          h('span', { style: { width: '40px', flexShrink: 0 } }, step.kind === 'model' ? translate('stepModel') : translate('stepTool')),
          h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, step.label),
          h('span', { style: { flexShrink: 0, opacity: 0.7 } }, `${step.ms}ms`),
          h('span', { style: { flexShrink: 0, opacity: 0.7 } }, step.detail))))
          : null)
      }))
    }

    return {
      // `remote.workspaceFiles` must be declared: Cordis refuses property
      // access on a service this context did not inject. The Sidebar faces are
      // looked up lazily instead, because injecting the wrong name there would
      // leave this whole half unactivated.
      inject: ['slots', 'locale', 'sessions', 'uiWorkspace', 'remote', 'remote.workspaceFiles'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, 'en', {
          forkHere: 'Redo from here',
          forkHereHint: 'Save a copy of this conversation from this point and continue there. This conversation is left untouched.',
          library: 'Activity log',
          libraryHint: 'See what the assistant actually did, step by step.',
          loading: 'Loading…',
          tapes: 'recordings',
          models: 'model calls',
          tools: 'tool calls',
          incomplete: 'incomplete',
          empty: 'Nothing recorded yet. Start a task and it is captured automatically.',
          refresh: 'Refresh',
          arm: 'Safe retry',
          armHint: 'The model runs live while every command is frozen, so prompt edits cannot touch real files.',
          stepModel: 'model',
          stepTool: 'tool',
          tabTitle: 'Activity log',
          tabDescription: 'What the assistant actually did: every model call and every command.',
        }))
        ctx.effect(() => ctx.locale.register(NS, 'zh', {
          forkHere: '从这里重来',
          forkHereHint: '从这一轮另存一份对话，重新来过。原来这段对话一个字都不会变，随时能回来。',
          library: '干活记录',
          libraryHint: '看它每一步到底做了什么。',
          loading: '加载中…',
          tapes: '段记录',
          models: '次模型调用',
          tools: '次命令',
          incomplete: '条未完成',
          empty: '还没有记录。开始干活就会自动记下来。',
          refresh: '刷新',
          arm: '试错模式',
          armHint: '模型真跑、命令冻结。随便改提示词，碰不到真实文件。',
          stepModel: '模型',
          stepTool: '命令',
          tabTitle: '干活记录',
          tabDescription: '它每一步问了模型什么、跑了什么命令。',
        }))

        const forkAt = (sessionId, seq, instruction) => {
          void ctx.sessions
            .fork({ sessionId, atSeq: seq, increaseTitle: true })
            .then((childId) => {
              if (typeof instruction === 'string' && instruction.trim() !== '') {
                pendingPrefill.set(childId, instruction)
              }
              ctx.uiWorkspace.openSession(childId)
            })
            .catch(() => {})
        }

        // The Sidebar and Remote faces come from packages this build may not
        // mount, so they are looked up rather than injected: a missing one
        // disables the library pane and leaves the fork control working.
        const sidebarTabs = ctx.get?.('sidebarRightTabs')
        const sidebarRight = ctx.get?.('sidebarRight')
        const remote = ctx.get?.('remote')

        if (sidebarTabs !== undefined && typeof sidebarTabs.register === 'function') {
          ctx.effect(() => sidebarTabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            title: () => t('tabTitle'),
            // Without a guide entry the type is registered but unreachable: the
            // Sidebar's add page is the only place a page type is discovered.
            guide: [{
              id: TAB_KIND,
              order: 40,
              title: () => t('tabTitle'),
              description: () => t('tabDescription'),
            }],
          }), 'cassette: tape library type')

          ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            locale: NS,
            inject: sessionId => ({
              loadTapes: () => {
                const files = remote?.workspaceFiles
                if (files === undefined) {
                  return Promise.reject(new Error('cassette: this build exposes no workspace file access'))
                }
                return (async () => {
                  const listing = unwrap(await files.list(sessionId, TAPE_DIR, idleSignal()), 'list')
                  return { tapes: await summariseListing(files, sessionId, listing), raw: '' }
                })()
              },
            }),
          }, TapeLibrary)), 'cassette: tape library body')
        }

        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'cassette.fork-here',
          order: 50,
          locale: NS,
          inject: sessionId => ({
            forkHere: (seq, instruction) => forkAt(sessionId, seq, instruction),
            openLibrary: () => sidebarRight?.openTab?.(TAB_KIND),
          }),
        }, TurnTailControls))
      },
    }
  },
})
