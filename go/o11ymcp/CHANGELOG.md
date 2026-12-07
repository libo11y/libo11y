# Changelog

All notable changes to `github.com/libo11y/libo11y/go/o11ymcp` and the
`libo11y-mcp` command are documented here. o11ymcp versions independently
of the other Go modules. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the module
adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2026-12-07

Reports spec 1.5.0, `ts` 0.9.0 and `go/o11yrum` 0.9.0, validates gateway
configs with o11yrum 0.9.0, and serves skill guides that cover the 0.9.0
releases.

### Added

- `spec_lookup` and `spec_search` serve the spec 1.5.0 registry.
- The skill guides describe detached context, `@libo11y/core/edge`,
  `@libo11y/workers` (including Durable Objects), universal Expo Router RUM,
  Source Map v3 index maps and `edge.trusted_ingresses`.
- `agents/llms.txt` links the changes feed at https://o11y.ing/changes/.

### Changed

- `platforms` and `server_info` report spec 1.5.0, `ts` 0.9.0 (adding
  `@libo11y/workers` and `@libo11y/effect`) and `go/o11yrum` 0.9.0.
- `gateway_config_check` builds against `go/o11yrum` v0.9.0, so it accepts
  `edge.trusted_ingresses`.

### Fixed

- The RUM guides no longer say the packages are published on npm at
  `0.4.0`, and the conventions guide gives the spec 1.5.0 schema URL.

## [0.2.0] - 2026-12-04

Moves the module to `github.com/libo11y/libo11y/go/o11ymcp`, reports
every family's current release in `platforms`, and fixes stale version
pins and agent evals.

### Added

- A test fails when a family's release version in the root `Makefile` and
  the `platforms` release table disagree, so a family's release commit must
  update the table too.

### Changed

- The module path is now `github.com/libo11y/libo11y/go/o11ymcp`, after the
  repository moved to the `libo11y` organization.
- `o11ymcp` now builds against `go` v0.6.0 and `go/o11yrum` v0.8.0.
- The embedded spec registry and docs corpus describe spec 1.4.0 and the
  current README and package documentation.
- `platforms` and `server_info` report the current release of every family:
  `ts` 0.7.0, `rust` 0.2.0, `zig` 0.2.0, `ruby` 0.3.0 and `java` 0.2.0, with
  the spec version each one implements. `c` 0.2.0 now reports spec 1.3.0.
- `platforms` lists `@libo11y/rum-expo-router` under React Native.
- `@libo11y/mcp`, the Claude Code plugin and the marketplace entry move to
  0.2.0.

### Fixed

- `platforms` gave the `o11yrum-gateway` install line and container tag as
  0.6.0 while reporting version 0.8.0. The drift test now also checks every
  version pinned in an install line or note.
- The gateway skill reference no longer pins `o11yrum-gateway@v0.2.0`. It
  points to the version `platforms` reports.
- The Go skill reference shows the import block, from a compiled example.
  Without it, agents guessed a `go/o11y` package that does not exist.
- The `go-http-service` eval judged answers against APIs that do not exist
  (`o11yhttp.Middleware`, `o11ytest.NewRecorder`, `CheckConforms`). It now
  names the real ones, and checks that `main.go` calls `o11yhttp` instead of
  requiring the Edit tool, which failed agents that rewrote the file with
  Write.
- The consumer skill's description names the RUM gateway, source map and
  dSYM upload, and stack symbolication, so agents load it for those tasks.
  The symbolication reference explains how the gateway builds source map
  object keys from namespace, release, update ID and the normalized script
  path.
- Agent evals send an OpenRouter key as `ANTHROPIC_API_KEY`. Sent as
  `ANTHROPIC_AUTH_TOKEN`, every eval run failed authentication, so the 0.1.0
  release gate stopped the release before it published binaries, the
  container image or a GitHub Release.

## [0.1.0] - 2026-11-28

Ships the first `libo11y-mcp` MCP server with spec, docs and validation
tools, plus agent skills, compiled examples and a Claude Code plugin.

### Added

- Initial `libo11y-mcp` MCP server supporting stdio and read-only streamable
  HTTP (`--http`, `--read-only`) transports, embedded spec registry and docs
  corpus resources, spec/platform/docs lookup tools, local validation and
  `doctor` tools, `symbolicate`, and `gateway_probe`.
- Consumer (`libo11y`) and contributor (`libo11y-contributing`) agent skills,
  compiled examples across all nine languages, `agents/llms.txt` and
  `agents/llms-full.txt`, Claude Code plugin and marketplace manifests,
  `@libo11y/mcp` npm binary wrapper, and `claude plugin eval` suite.

[Unreleased]: https://github.com/libo11y/libo11y/compare/go/o11ymcp/v0.3.0...HEAD
[0.3.0]: https://github.com/libo11y/libo11y/compare/go/o11ymcp/v0.2.0...go/o11ymcp/v0.3.0
[0.2.0]: https://github.com/libo11y/libo11y/compare/go/o11ymcp/v0.1.0...go/o11ymcp/v0.2.0
[0.1.0]: https://github.com/libo11y/libo11y/releases/tag/go/o11ymcp/v0.1.0
