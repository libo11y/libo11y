#!/usr/bin/env bash
# swift-export_test.sh: check that exports neither stop a program nor hold
# it up, in processes of their own.
#
# Usage: swift-export_test.sh PROGRAM
#
# PROGRAM is a package that has swift/Tests/ExportProgram and calls
# runExport with its second argument. `swift-check.sh consumer` builds it. It
# exports to `openssl s_server` with a private certificate authority. The
# checks of the DNS, of the trust of the system and of the end of a process
# with threads of libcurl run only on Linux, and the first two only as root in
# a container, because they change files in /etc.
set -euo pipefail

program="$1"
tmp="$(mktemp -d)"
servers=()
cleanup() {
	for server in ${servers[@]+"${servers[@]}"}; do kill "$server" 2>/dev/null || true; done
	wait 2>/dev/null || true
	rm -rf -- "$tmp"
}
trap cleanup EXIT
fail() {
	echo "swift-export_test: $1" >&2
	[[ ! -s "$tmp/out" ]] || cat "$tmp/out" "$tmp/err" >&2
	exit 1
}

cat >"$tmp/cnf" <<-'CNF'
	[req]
	distinguished_name=n
	x509_extensions=v
	[n]
	[v]
	basicConstraints=critical,CA:TRUE
CNF
printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' >"$tmp/ext"
for name in ca other; do
	openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=$name" -config "$tmp/cnf" \
		-keyout "$tmp/$name.key" -out "$tmp/$name.crt" 2>/dev/null
done
openssl req -newkey rsa:2048 -nodes -subj /CN=server -config "$tmp/cnf" -keyout "$tmp/s.key" -out "$tmp/s.csr" 2>/dev/null
openssl x509 -req -in "$tmp/s.csr" -CA "$tmp/ca.crt" -CAkey "$tmp/ca.key" -CAcreateserial -days 30 \
	-extfile "$tmp/ext" -out "$tmp/s.crt" 2>/dev/null

# serve PORT READER: a TLS server whose decrypted input goes to READER, which
# writes the answers.
serve() {
	local port="$1"
	mkfifo "$tmp/in$port" "$tmp/out$port"
	# Each side of the first pipe has it open for reading and writing, or the server would end with the first
	# answer.
	openssl s_server -quiet -accept "$port" -cert "$tmp/s.crt" -key "$tmp/s.key" \
		<>"$tmp/in$port" >"$tmp/out$port" 2>/dev/null &
	servers+=("$!")
	"$2" <"$tmp/out$port" 1<>"$tmp/in$port" &
	servers+=("$!")
	local _
	for _ in $(seq 100); do
		if (exec 4<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then return; fi
		sleep 0.05
	done
	fail "the server on port $port does not start"
}
# Answers every request. One connection at a time is served, so each one ends.
answer() {
	local line
	while LC_ALL=C IFS= read -r line; do
		[[ "$line" != $'\r' ]] || printf 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
	done
}
# Goes away in the middle of the first request.
leave() { head -c 100000 >/dev/null; }
ignore() { cat >/dev/null; }

export OTEL_LOGS_EXPORTER=none OTEL_METRICS_EXPORTER=none
base=$((20000 + RANDOM % 10000))
# run MODE [VARIABLE=VALUE...]: its output is in $tmp/out. It fails when the
# program ends with an error or takes a minute, on a very busy machine too.
run() {
	local mode="$1" status=0
	shift
	env "$@" perl -e 'alarm 60; exec @ARGV' "$program" export "$mode" >"$tmp/out" 2>"$tmp/err" || status=$?
	[[ "$status" == 0 ]] || fail "the program ends with status $status in the mode $mode"
}
# milliseconds since 1970
now() { perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'; }

serve "$base" answer
url="https://127.0.0.1:$base"
trust="OTEL_EXPORTER_OTLP_CERTIFICATE=$tmp/ca.crt"
run send "OTEL_EXPORTER_OTLP_ENDPOINT=$url" "$trust"
grep -qx 'report: no export failed' "$tmp/out" || fail "an export over TLS does not succeed"
run send "OTEL_EXPORTER_OTLP_ENDPOINT=$url" "OTEL_EXPORTER_OTLP_CERTIFICATE=$tmp/other.crt" OTEL_EXPORTER_OTLP_TIMEOUT=2000
grep -q '^report: traces: .*cannot reach the collector' "$tmp/out" || fail "a server of another authority is trusted"

serve $((base + 1)) leave
for _ in $(seq 5); do
	run big "OTEL_EXPORTER_OTLP_ENDPOINT=https://127.0.0.1:$((base + 1))" "$trust" OTEL_EXPORTER_OTLP_COMPRESSION=none \
		OTEL_EXPORTER_OTLP_TIMEOUT=2000
	grep -q '^report: traces: ' "$tmp/out" || fail "a server that goes away during an upload is no failure"
done

# A shutdown waits for lines that the reader has not taken yet.
lines="$(OTEL_TRACES_EXPORTER=none "$program" export console 2>"$tmp/err" | (sleep 0.5 && cat) | grep -c '"msg":"line"')" ||
	fail "a program that writes to a slow reader ends with an error"
[[ "$lines" == 300 ]] || fail "a slow reader of the console gets $lines of 300 lines"

serve $((base + 2)) ignore
silent="OTEL_EXPORTER_OTLP_ENDPOINT=https://127.0.0.1:$((base + 2))"
start="$(now)"
run short "$silent" "$trust"
took=$(($(now) - start))
grep -q '^report: traces: timed out' "$tmp/out" || fail "a server that says nothing is no failure"
((took < 4000)) || fail "a shutdown of 1 second against a silent server takes $took ms"

for mode in exit drop; do
	for _ in $(seq 60); do run "$mode" "OTEL_EXPORTER_OTLP_ENDPOINT=$url" "$trust"; done
done

env "OTEL_EXPORTER_OTLP_ENDPOINT=$url" "$trust" "$program" export signal >"$tmp/out" 2>"$tmp/err" &
waiting=$!
for _ in $(seq 100); do
	grep -q ready "$tmp/out" && break
	sleep 0.05
done
sleep 0.5
kill -TERM "$waiting"
wait "$waiting" || fail "a program that shuts down on SIGTERM ends with status $?"
grep -qx 'report: no export failed' "$tmp/out" || fail "a shutdown on SIGTERM exports nothing"
# A second signal ends a program whose shutdown takes too long.
env "$silent" "$trust" "$program" export signal >"$tmp/out" 2>"$tmp/err" &
waiting=$!
for _ in $(seq 100); do
	grep -q ready "$tmp/out" && break
	sleep 0.05
done
sleep 0.5
start="$(now)"
kill -TERM "$waiting"
sleep 0.5
kill -TERM "$waiting"
status=0
wait "$waiting" || status=$?
[[ "$status" == 143 ]] && (($(now) - start < 3000)) || fail "a second SIGTERM does not end the program ($status)"

if [[ "$(uname)" == Linux ]]; then
	run fork "OTEL_EXPORTER_OTLP_ENDPOINT=$url" "$trust"
	grep -qx 'child: 0 at once' "$tmp/out" || fail "a forked child does not exit at once"
	grep -qx 'report: no export failed' "$tmp/out" || fail "the parent of a fork no longer exports"

	run forksignal "OTEL_EXPORTER_OTLP_ENDPOINT=$url" "$trust"
	grep -qx 'child: 15' "$tmp/out" || fail "a signal does not end a forked child"
	grep -qx 'report: no export failed' "$tmp/out" || fail "the signal of a child counts for its parent"

	run late "OTEL_EXPORTER_OTLP_ENDPOINT=$url" "$trust"
	# shellcheck disable=SC1091
	is_old=$([[ "$(. /etc/os-release && echo "$VERSION_ID")" == 22.04 ]] && echo 1 || echo 0)
	if ((is_old)); then
		grep -q '^setup: .*Libo11y.prepare() first in main' "$tmp/out" || fail "an old libcurl starts beside other threads"
	else
		grep -qx 'report: no export failed' "$tmp/out" || fail "a setup beside other threads does not export"
	fi

	if [[ "$(id -u)" == 0 && -e /.dockerenv ]]; then
		# A name server that never answers.
		perl -MIO::Socket::INET -e 'my $s = IO::Socket::INET->new(LocalAddr => "127.0.0.9:53", Proto => "udp") or exit 1; open my $f, ">", $ARGV[0]; close $f; sleep 60' "$tmp/dns" &
		servers+=("$!")
		for _ in $(seq 100); do [[ -e "$tmp/dns" ]] || sleep 0.05; done
		cp /etc/resolv.conf "$tmp/resolv.conf"
		echo 'nameserver 127.0.0.9' >/etc/resolv.conf
		start="$(now)"
		run short OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example
		took=$(($(now) - start))
		cat "$tmp/resolv.conf" >/etc/resolv.conf
		grep -q '^report: traces: timed out' "$tmp/out" || fail "a silent name server is no failure"
		# An old libcurl gets 2 seconds more for its thread when the process ends.
		((!is_old)) || grep -q 'the export thread is still running' "$tmp/err" || fail "nobody hears of a thread that goes on"
		((took < (is_old ? 6000 : 2500))) || fail "a shutdown of 1 second with a silent name server takes $took ms"

		link="/etc/ssl/certs/$(openssl x509 -hash -noout -in "$tmp/ca.crt").0"
		cp "$tmp/ca.crt" "$link"
		run send "OTEL_EXPORTER_OTLP_ENDPOINT=$url"
		grep -qx 'report: no export failed' "$tmp/out" || fail "the authorities of the system are not trusted"
		run send "OTEL_EXPORTER_OTLP_ENDPOINT=$url" "OTEL_EXPORTER_OTLP_CERTIFICATE=$tmp/other.crt" OTEL_EXPORTER_OTLP_TIMEOUT=2000
		grep -q '^report: traces: ' "$tmp/out" || fail "a configured authority does not replace those of the system"
		rm -- "$link"
	fi
fi
echo "swift-export_test: ok"
