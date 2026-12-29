#!/usr/bin/env bash
# Tests swift-hygiene.sh against fixture trees.
set -euo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/swift-hygiene.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
failures=0

# expect NAME STATUS PATTERN SOURCE [FILE]: run the script on one file.
expect() {
	local name="$1" want="$2" pattern="$3" out status=0
	rm -rf -- "$tmp/src"
	mkdir -p "$tmp/src"
	printf '%s\n' "$4" >"$tmp/src/${5:-a.swift}"
	out="$("$script" "$tmp/src" 2>&1)" || status=$?
	if [[ "$status" -ne "$want" ]] || ! grep -qF -- "$pattern" <<<"$out"; then
		echo "FAIL $name: status $status, output: $out" >&2
		failures=$((failures + 1))
	fi
}

for call in print debugPrint dump NSLog puts fputs putchar perror fatalError precondition preconditionFailure \
	assert assertionFailure abort exit _exit; do
	expect "qualified $call" 1 "a.swift:1: $call in library code" "Swift.$call(1)"
	expect "$call" 1 "a.swift:2: $call in library code" $'func f() {\n  '"$call"'("x")'$'\n}'
done
expect "try!" 1 "a.swift:1: try! in library code" 'let a = try! f()'
expect "as!" 1 "a.swift:1: as! in library code" 'let a = b as! C'
expect "after a string" 1 "a.swift:1: print in library code" 'let a = "x"; print(a)'
expect "line after a multiline string" 1 "a.swift:4: exit in library code" $'let a = """\n  exit(1)\n  """\nexit(1)'
expect "other module" 1 "a.swift:1: exit in library code" 'Glibc.exit(1)'
expect "standard output" 1 "a.swift:1: .standardOutput in library code" 'FileHandle.standardOutput.write(d)'
expect "interpolation" 1 "a.swift:1: try! in library code" 'let a = "x \(try! f())"'
expect "call in an interpolation" 1 "a.swift:1: fatalError in library code" 'let a = "x \(g(fatalError("no")))"'
expect "raw interpolation" 1 "a.swift:1: exit in library code" 'let a = #"x \#(exit(1))"#'
expect "interpolation in a multiline string" 1 "a.swift:2: abort in library code" $'let a = """\n  \\(abort())\n  """'
expect "string in an interpolation" 0 "no findings" 'let a = "a \(f("print(1)")) b"'
expect "code after an interpolation" 1 "a.swift:1: print in library code" 'let a = "a \(f("b")) c"; print(a)'
expect "nested comment" 0 "no findings" '/* a /* b */ print(1) */ let a = 1'
for call in printf fprintf vfprintf dprintf puts putc abort exit assert raise __builtin_trap; do
	expect "C $call" 1 "a.c:1: $call in library code" "void f(void) { $call(1); }" a.c
done
expect "split call" 1 "a.swift:1: fatalError in library code" $'let a = f() ?? fatalError\n  ("x")'
expect "passed as an argument" 1 "a.swift:1: print in library code" 'items.forEach(print)'
expect "passed with its module" 1 "a.swift:1: fatalError in library code" 'x.map(Swift.fatalError)'
expect "standard error by its short name" 1 "a.swift:1: .standardError in library code" 'let h: FileHandle = .standardError'
expect "stored in a value" 1 "a.swift:1: exit in library code" 'let stop = exit'
expect "stored through its module" 1 "a.swift:1: print in library code" 'let f = Swift.print'
expect "after ??" 1 "a.swift:1: fatalError in library code" 'let f = g ?? fatalError'
expect "in backticks" 1 "a.swift:1: print in library code" '`print`(1)'
expect "the console writer elsewhere" 1 "a.swift:1: .standardOutput in library code" 'try? LineWriter.standardOutput.write([10])'
expect "write to standard error" 1 "a.swift:1: write in library code" '_ = write(STDERR_FILENO, "x", 1)'
mkdir -p "$tmp/one/Libo11y/LogPipeline" "$tmp/one/Libo11y/Other"
for place in LogPipeline Other; do
	printf 'let a = STDOUT_FILENO\nfunc f() { fatalError("x") }\n' >"$tmp/one/Libo11y/$place/Console.swift"
done
out="$("$script" "$tmp/one" 2>&1 | sed "s|$tmp/one/Libo11y/||")" || true
want='LogPipeline/Console.swift:2: fatalError in library code
Other/Console.swift:1: STDOUT_FILENO in library code
Other/Console.swift:2: fatalError in library code'
if [[ "$out" != "$want" ]]; then
	echo "FAIL one file may name the output: $out" >&2
	failures=$((failures + 1))
fi
mkdir -p "$tmp/two/CLibo11ySignal" "$tmp/two/Other"
for place in CLibo11ySignal Other; do
	printf 'void f(void) { raise(15); }\nvoid g(void) { abort(); }\n' >"$tmp/two/$place/signal.c"
done
out="$("$script" "$tmp/two" 2>&1 | sed "s|$tmp/two/||")" || true
want='CLibo11ySignal/signal.c:2: abort in library code
Other/signal.c:1: raise in library code
Other/signal.c:2: abort in library code'
if [[ "$out" != "$want" ]]; then
	echo "FAIL one file may raise a signal: $out" >&2
	failures=$((failures + 1))
fi
expect "write through Glibc" 1 "a.swift:1: write in library code" '_ = Glibc.write(STDERR_FILENO, "x", 1)'
expect "write through Darwin" 1 "a.swift:1: write in library code" '_ = Darwin . write(1, "x", 1)'
expect "descriptor through Glibc" 1 "a.swift:1: write in library code" '_ = Glibc.write(Glibc.STDERR_FILENO, "x", 1)'
expect "descriptor through Darwin" 1 "a.swift:1: write in library code" '_ = write(Darwin.STDOUT_FILENO, "x", 1)'
expect "write of an object" 0 "no findings" '_ = file.write(1, x)'
expect "write to a file" 0 "no findings" '_ = write(file, "x", 1)'
expect "label and case" 0 "no findings" 'f(print: 1); switch a { case .exit: b() }'
expect "C in parentheses" 1 "a.c:1: abort in library code" 'void f(void) { (abort)(); }' a.c
expect "C passed on" 1 "a.c:1: abort in library code" 'void f(void) { atexit(abort); }' a.c
expect "C write" 1 "a.c:1: write in library code" 'void f(void) { write(2, p, n); }' a.c
expect "submodule" 1 "a.swift:1: exit in library code" 'Darwin.C.exit(1)'
expect "C split call" 1 "a.c:2: abort in library code" $'void f(void) {\n  abort\n    ();\n}' a.c
expect "C stream" 1 "a.c:1: stdout in library code" 'void f(void) { fwrite(b, 1, 1, stdout); }' a.c
expect "C quote character" 1 "a.c:1: puts in library code" $'void f(int c) { if (c == \'"\') puts("x"); }' a.c
expect "C header" 1 "a.h:1: abort in library code" 'static void f(void) { abort(); }' a.h
expect "C comment and string" 0 "no findings" '/* exit(1) */ const char *a = "abort()"; // puts(a)' a.c
expect "C other names" 0 "no findings" 'void f(void) { snprintf(b, 1, "x"); s->exit(1); }' a.c
expect "comment" 0 "no findings" '// print(1) and try! f()'
expect "block comment" 0 "no findings" $'/* fatalError()\nexit(1) */ let a = 1'
expect "string" 0 "no findings" 'let a = "print(1) \" exit(2)"'
expect "raw string" 0 "no findings" 'let a = #"say "print(1)" now"#'
expect "method" 0 "no findings" 'stream.print(1); x.exit()'
expect "declaration" 0 "no findings" 'func print(_ a: Int) {}'
expect "longer name" 0 "no findings" 'blueprint(1); preconditions(2)'

mkdir -p "$tmp/gen/Generated"
echo 'print(1)' >"$tmp/gen/Generated/a.swift"
echo 'let a = 1' >"$tmp/gen/b.swift"
"$script" "$tmp/gen" >/dev/null || { echo "FAIL generated files are read" >&2; failures=$((failures + 1)); }
status=0
"$script" "$tmp/none" 2>/dev/null || status=$?
[[ "$status" -eq 2 ]] || { echo "FAIL missing directory: status $status" >&2; failures=$((failures + 1)); }

mkdir -p "$tmp/empty"
status=0
"$script" "$tmp/empty" 2>/dev/null || status=$?
[[ "$status" -eq 2 ]] || { echo "FAIL empty directory: status $status" >&2; failures=$((failures + 1)); }

if [[ "$failures" -ne 0 ]]; then
	exit 1
fi
echo "swift-hygiene_test: ok"
