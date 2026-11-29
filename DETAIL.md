# Cassette recorder

Records one agent run — every streamed model response and every tool outcome —
into a single `.jsonl` tape, then replays that tape through the real agent loop.

## What it does

The plugin intercepts two Harness waterfalls and nothing else:

| Layer | Waterfall | Record | Replay |
|---|---|---|---|
| Model | `llm/stream` | passes the live stream through and writes the chunks | yields the recorded chunks; the provider is never called |
| Tool | `tools/execute` | passes the live call through and writes the outcome | returns the recorded outcome; the tool body never runs |

Replay re-executes the genuine loop — the same request assembly, tool policy,
presentation, and rendering — against frozen world responses. That is the
difference between a cassette and a session player: a player shows you a
recording, a cassette lets the agent run again without touching the world.

## Modes

| Mode | Model | Tools | Use |
|---|---|---|---|
| `off` | live | live | default; the listeners delegate immediately and write nothing |
| `record` | live, recorded | live, recorded | capture a run |
| `replay` | from tape | from tape | reproduce a bug, re-render, re-inspect — free and side-effect free |
| `remix` | live, recorded | from tape | change a prompt or preset while the world stays frozen |

## Usage

The model drives it through the `cassette` tool:

```
cassette(action: "record")              # start capturing; name is generated
... do the work ...
cassette(action: "stop")                # finish the tape

cassette(action: "list")                # see tapes in the tape directory
cassette(action: "replay", name: "…")   # arm a tape for replay
... send the same first message ...
```

A replay run must receive the same inputs as the recording did, from the same
starting point: the tape keys each model call on the exact assembled request,
which includes the whole conversation so far.

## Tape format

Newline-delimited JSON, one header record followed by one record per
intercepted call:

```json
{"type":"tape/header","v":1,"created":"…","includePayloads":false}
{"type":"tape/llm","kind":"llm","key":"…","fieldDigests":{…},"chunks":[…]}
{"type":"tape/tool","kind":"tool","key":"…","name":"read_file","result":{…}}
```

Records are keyed by a digest of the canonical request (or tool name plus
arguments) and consumed in order, so a repeated identical call replays in the
order it happened. The tape stores responses, not requests: a recording is sized
by how much the model said — measured at roughly 15–29 KB per tool-using model
call, with reasoning deltas dominating — and `includePayloads: true` adds the
full request when a tape is meant to be shared as a bug report.

## Fork from a Turn

The Client half contributes one control to `conversation.chat.turnTail`, the row
that already receives each completed Turn's closing `seq`. Pressing it forks the
Session at that `seq`, opens the child, and leaves the source untouched.

That is the time-travel entry point: the child carries the history up to that
point, so the work can be re-run from there instead of from the end. Combined
with `remix`, the re-run keeps every tool answer frozen, so trying a different
instruction cannot touch the real world.

The control forks and opens the child, and carries the Turn's own user
instruction into the child's composer so the instruction can be edited and
resent. It reads the full text from the Turn's user Chat node; the bounded
`prompt` preview the navigation rail exposes is deliberately not used, because a
silently truncated instruction is worse than an empty composer. When the node
cannot be read exactly, nothing is prefilled.

## Tape library

A right-Sidebar tab lists the tapes in the Session's workspace: name, size, and
how many model and tool recordings each holds. Open it from the add page of the
Sidebar or from the Turn-tail row.

Tapes live in `<session cwd>/.cassette` rather than a home-directory store
because the Client reads them through `remote.workspaceFiles`, which authorizes
paths inside a Session's workspace only. `read` names a file by absolute path
while `list` speaks workspace paths, so the pane stats each file first.

## Configuration

Set these on the `cassette` row in the profile's `cordis.patch.yml`:

| Key | Default | Meaning |
|---|---|---|
| `dir` | `<session cwd>/.cassette` | tape directory; `~` and absolute paths work, a relative path is rooted at the launch directory |
| `includePayloads` | `false` | also store the full request with each model recording |
| `autoRecord` | `false` | start recording when the plugin loads |
| `onMiss` | `"fail"` | `remix` only: `live` lets a tool the tape never recorded execute for real |

## Limitations

- A replay must see the same requests. Editing a prompt, switching model, or
  changing the tool set changes the request digest and the replay stops at the
  first divergent call, reporting which fields drifted.
- A stream that was interrupted while it was being written is stored with
  `complete: false` and is never replayed, because a truncated stream would
  strand the loop without a terminal chunk.
- A tool's identity is its name plus its whole argument object, so `remix`
  answers a call only when the live model reproduces every meaningful argument.
  Cosmetic, model-authored fields (`description`) are excluded from the relaxed
  fallback key and still match; a meaningful change, such as a different
  command, fails closed. Set `onMiss: "live"` to let an unrecorded call execute
  for real.
- Tape keys exclude session identity and cancellation, so a tape is shareable
  across sessions and machines, but a tape recorded against one model cannot
  replay against another without re-recording.
- Recorded content is stored verbatim. A run whose model output contains
  secrets writes those secrets to the tape; treat tapes as sensitive artifacts
  and keep `includePayloads` off when sharing them.
- The plugin does not record compiler, editor, or EDA state. A tool that reads
  live external state returns whatever it returned when recorded; during replay
  that value is frozen, so replay must never be used to drive a live editor or
  a real schematic.
