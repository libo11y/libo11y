#!/usr/bin/env bash
# Tests swift-hygiene.sh against fixture trees.
set -euo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/swift-hygiene.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
failures=0

# expect NAME STATUS PATTERN SOURCE: run the script on one file.
expect() {
	local name="$1" want="$2" pattern="$3" out status=0
	rm -rf -- "$tmp/src"
	mkdir -p "$tmp/src"
	printf '%s\n' "$4" >"$tmp/src/a.swift"
	out="$("$script" "$tmp/src" 2>&1)" || status=$?
	if [[ "$status" -ne "$want" ]] || ! grep -qF -- "$pattern" <<<"$out"; then
		echo "FAIL $name: status $status, output: $out" >&2
		failures=$((failures + 1))
	fi
}

for call in print debugPrint dump NSLog fatalError precondition preconditionFailure assertionFailure abort exit; do
	expect "$call" 1 "a.swift:2: $call in library code" $'func f() {\n  '"$call"'("x")'$'\n}'
done
expect "try!" 1 "a.swift:1: try! in library code" 'let a = try! f()'
expect "as!" 1 "a.swift:1: as! in library code" 'let a = b as! C'
expect "after a string" 1 "a.swift:1: print in library code" 'let a = "x"; print(a)'
expect "line after a multiline string" 1 "a.swift:4: exit in library code" $'let a = """\n  exit(1)\n  """\nexit(1)'
expect "comment" 0 "no findings" '// print(1) and try! f()'
expect "block comment" 0 "no findings" $'/* fatalError()\nexit(1) */ let a = 1'
expect "string" 0 "no findings" 'let a = "print(1) \" exit(2)"'
expect "raw string" 0 "no findings" 'let a = #"say "print(1)" now"#'
expect "method" 0 "no findings" 'stream.print(1); x.exit()'
expect "declaration" 0 "no findings" 'func print(_ a: Int) {}'
expect "longer name" 0 "no findings" 'blueprint(1); preconditions(2)'

mkdir -p "$tmp/gen/Generated"
echo 'print(1)' >"$tmp/gen/Generated/a.swift"
"$script" "$tmp/gen" >/dev/null || { echo "FAIL generated files are read" >&2; failures=$((failures + 1)); }
status=0
"$script" "$tmp/none" 2>/dev/null || status=$?
[[ "$status" -eq 2 ]] || { echo "FAIL missing directory: status $status" >&2; failures=$((failures + 1)); }

if [[ "$failures" -ne 0 ]]; then
	exit 1
fi
echo "swift-hygiene_test: ok"
