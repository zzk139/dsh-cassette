# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.8.0]

### Added

- Recording is now automatic. A one-sentence system-prompt section tells the
  assistant to start a tape itself the moment it is about to change a file, so
  the user never types a command. Set `autoRecord: false` on the row to disable
  it.
- A 「试错模式」 / "Safe retry" control on each tape in the library pane: one
  click asks the assistant to arm that tape in `remix`, so the model runs live
  while every command stays frozen. The pane cannot reach the Host recorder
  itself, so the control hands the request to the assistant instead of pretending
  to own it.

### Changed

- The Turn-tail row carries a single control, 「从这里重来」 / "Redo from here".
  The tape-library entry moved to the Sidebar's add page only, so the everyday
  surface is one button.
- Renamed the user-visible copy away from internal vocabulary: 磁带 → 干活记录,
  分叉 → 从这里重来.

## [0.7.0]

### Added

- A tape in the library pane expands into its steps: one row per recording with
  the model or tool name, its wall time, and its outcome (token counts for a
  model call, `ok` or `error` for a tool call).

### Verified

- Expanded a real tape in a running session: the pane showed three steps —
  model 1797ms (174→168 tok), tool `ops_bash` 223ms ok, model 1010ms (548→39 tok)
  — matching the file's two model and one tool recordings.

## [0.6.0]

### Changed

- A tool call that differs from the tape only in a cosmetic argument field (for
  example a bash call's model-authored `description`) now replays instead of
  failing. The match uses an ordered relaxed bucket, so the same run always
  receives the same recording; a change to a meaningful argument still fails
  closed.
- The status line reports how many tool answers came from that relaxed match.

### Verified

- Two tests: a reworded cosmetic field replays without executing the tool, and a
  changed command still raises the replay miss.

## [0.5.0]

### Added

- Tape library tab in the right Sidebar, opened from the Turn-tail row or the
  Sidebar's add page. It lists the tapes the Host wrote for this workspace with
  each tape's model and tool counts and its size.
- Tapes now default to `<session cwd>/.cassette` instead of a home-directory
  store, because the Client reads them through `remote.workspaceFiles`, which
  only authorizes paths inside a Session's workspace.

### Fixed

- The panel blanked the whole pane when the Host read failed: an exception
  thrown out of a `useEffect` unmounts the subtree. Every failure is now folded
  into a rejected promise and rendered as text.
- `remote.workspaceFiles` must be injected before access; without the
  declaration Cordis refuses the property read.
- `read` takes an absolute path while `list` speaks workspace paths, so the
  panel stats each tape first, and the line window is 1-based (`offset: 1`).

### Verified

- Opened the tab in a running session against a real tape: the pane listed
  `panel-demo`, 12.3 KiB, "2 model calls · 1 tool call", matching the file.

## [0.4.0]

### Added

- Forking now carries the Turn's own user instruction into the child Session's
  composer, so re-running from an earlier point means editing one sentence
  instead of retyping the whole request.
- The instruction is read from the Turn's user Chat node — the full text — not
  from the bounded `prompt` preview the navigation rail exposes. When the node
  cannot be read exactly, nothing is prefilled.

### Verified

- Clicked a completed Turn's control in a running session: the child opened with
  its composer holding the exact instruction of that Turn (`做后者`), and the
  source view was restored afterwards.

## [0.3.0]

### Added

- Client half: a 「从这一步分叉」 control in `conversation.chat.turnTail`, the
  per-Turn extension row. It forks the Session at that Turn's closing `seq`,
  opens the child, and leaves the source untouched — the entry point for
  re-running work from an earlier point instead of from the end.
- Localized strings for `en` and `zh` through the host locale service.

### Verified

- Registered live and observed in the slot tree (`cassette.fork-here`, order 50).
- Clicked in a running session: the child Session was created with
  `isSeeded: true`, opened, and the source view was restored afterwards.

### Known gap

- The control does not yet carry the Turn's original user instruction into the
  child composer, so re-running means typing the instruction again. Reading that
  text needs a second lookup through the Turn's conversation location.

## [0.2.0]

### Added

- `cassette` CLI with `list`, `verify`, `show`, and `diff` commands, and a
  `--json` mode for automation.
- `cassette verify`: decides whether a tape is replayable, rejecting an
  interrupted recording, an unknown format version, unknown record kinds, and a
  tape with no model recording.
- `cassette diff`: compares two runs on request identity, token usage, wall
  time, and tool path, and separates "the prompt changed" from "the model was
  not deterministic" instead of reporting one undifferentiated difference.
- `--fail-on-diff` for CI use.

### Changed

- Recorded tool outcomes now preserve the `concludesTurn` flag, so a replayed
  batch ends the turn exactly as the recorded one did.
- A replay miss now explains the remedy for the mode it happened in, instead of
  always suggesting `remix` (which is wrong when already in `remix`).

### Fixed

- Tapes recorded through a linked profile installation failed to activate
  because the plugin imported Harness packages that a linked directory cannot
  resolve. The plugin is now dependency-free.

## [0.1.0]

### Added

- `record`, `replay`, and `remix` modes over the `llm/stream` and
  `tools/execute` waterfalls.
- Append-only newline-delimited JSON tape format with per-field request digests
  for drift diagnostics.
- The `cassette` control tool.
