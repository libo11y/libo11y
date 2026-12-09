#!/usr/bin/env bash
# Checks that release.yml publishes to npm through trusted publishing (OIDC).
#
# actions/setup-node with `registry-url` writes an .npmrc that authenticates
# with ${NODE_AUTH_TOKEN} and, when none is given, fills it with a
# placeholder token. npm then publishes with that token instead of
# exchanging the job's OIDC token, and the registry answers 404 on the PUT.
# It hid the real refusal when ts/v0.10.0's publish-npm job failed (run
# 48201410866): trusted publishers that predate the move to the libo11y
# organization, which docs/CONVENTIONS.md covers. So no job in release.yml may set
# `registry-url` or `NODE_AUTH_TOKEN`; npm's default registry is
# registry.npmjs.org already.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
workflow="${1:-$root/.github/workflows/release.yml}"

failures=0
fail() {
	echo "FAIL $1" >&2
	failures=$((failures + 1))
}

if grep -nE '^[[:space:]]*registry-url:' "$workflow" >&2; then
	fail "release.yml sets setup-node registry-url, which makes npm publish with a placeholder token instead of OIDC"
fi
if grep -nE 'NODE_AUTH_TOKEN' "$workflow" | grep -vE '^[0-9]+:[[:space:]]*#' >&2; then
	fail "release.yml sets NODE_AUTH_TOKEN; trusted publishing needs no token"
fi
if ! grep -qE 'npm publish .*--provenance' "$workflow"; then
	fail "release.yml no longer publishes to npm with --provenance; update this test"
fi
if ! grep -qE '^[[:space:]]*id-token:[[:space:]]*write' "$workflow"; then
	fail "release.yml grants no id-token: write; trusted publishing needs it"
fi

if ((failures > 0)); then
	echo "$failures npm trusted publishing check(s) failed" >&2
	exit 1
fi
echo "PASS npm trusted publishing"
