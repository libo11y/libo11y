#!/usr/bin/env bash
# Tests for changelog-summary-check.sh against throwaway fixture changelogs:
# it passes when every released section opens with a short summary
# paragraph, and fails, naming the file and version, when a section opens
# with a heading or list item, has no summary, or has one over the limit.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script="$root/scripts/changelog-summary-check.sh"

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

fail() {
	echo "FAIL: $*" >&2
	exit 1
}

# expect_pass FILE...: the check exits 0 and prints nothing to stderr.
expect_pass() {
	local err
	if ! err="$("$script" "$@" 2>&1 >/dev/null)"; then
		fail "expected $* to pass, got: $err"
	fi
	[[ -z "$err" ]] || fail "expected no stderr for $*, got: $err"
}

# expect_fail PATTERN FILE...: the check exits 1 and stderr matches PATTERN.
expect_fail() {
	local pattern="$1" err status=0
	shift
	err="$("$script" "$@" 2>&1 >/dev/null)" || status=$?
	[[ "$status" -eq 1 ]] || fail "expected $* to exit 1, got $status: $err"
	grep -qE -- "$pattern" <<<"$err" || fail "expected stderr of $* to match '$pattern', got: $err"
}

good="$work/good.md"
cat >"$good" <<'EOF'
# Changelog

All notable changes are documented here.

## [Unreleased]

### Added

- Not released yet, so it needs no summary.

## [0.2.0-rc.1] - 2026-11-01

A prerelease that adds the `widget` option and
wraps its summary over two lines.

### Added

- Prerelease entry.

## [0.1.0] - 2026-10-12

The first release.

A second paragraph may follow the summary at any length, because the site
shows only the first one. It can run on for as long as the release needs to
explain itself, well past the limit that applies to the summary paragraph.

### Added

- First entry.

[0.1.0]: https://example.com/v0.1.0
EOF
expect_pass "$good"

heading="$work/heading.md"
cat >"$heading" <<'EOF'
# Changelog

## [0.3.0] - 2026-11-03

### Added

- An entry with no summary above it.

## [0.2.0] - 2026-11-02

A release with a summary.
EOF
expect_fail 'heading\.md: \[0\.3\.0\] opens with "### Added"' "$heading"

bullet="$work/bullet.md"
cat >"$bullet" <<'EOF'
# Changelog

## [0.1.0] - 2026-10-12

- A list item is not a summary.
EOF
expect_fail 'bullet\.md: \[0\.1\.0\] opens with "- A list item' "$bullet"

empty="$work/empty.md"
cat >"$empty" <<'EOF'
# Changelog

## [0.2.0] - 2026-11-02

## [0.1.0] - 2026-10-12

The first release.
EOF
expect_fail 'empty\.md: \[0\.2\.0\] has no summary' "$empty"

long="$work/long.md"
{
	printf '# Changelog\n\n## [1.0.0] - 2026-12-01\n\n'
	printf 'This summary runs on and on with word after word until it is far longer\n'
	printf 'than any one-sentence highlight should be, so the site would have to cut\n'
	printf 'it, which is exactly what the check exists to prevent from happening here.\n'
} >"$long"
expect_fail 'long\.md: \[1\.0\.0\] summary is [0-9]+ characters, over 200' "$long"

# Every failing section is reported, not only the first.
expect_fail 'empty\.md' "$heading" "$empty"
expect_fail 'heading\.md' "$heading" "$empty"

missing="$work/missing.md"
status=0
"$script" "$missing" 2>/dev/null || status=$?
[[ "$status" -eq 2 ]] || fail "expected a missing file to exit 2, got $status"

echo "changelog-summary-check: all tests passed"
