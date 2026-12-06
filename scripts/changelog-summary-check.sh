#!/usr/bin/env bash
# changelog-summary-check.sh: check that every released section of a Keep a
# Changelog file opens with a summary paragraph. o11y.ing shows that
# paragraph as the release's highlight on its landing page and its changes
# feed, and the release workflow publishes it as the first line of the
# GitHub Release notes.
#
# Usage: changelog-summary-check.sh [CHANGELOG...]   (defaults to every
# tracked CHANGELOG.md except the copies in the o11ymcp docs corpus).
#
# A released section is one whose heading is `## [X.Y.Z] - YYYY-MM-DD`;
# `## [Unreleased]` is exempt. Its first non-blank line must start a prose
# paragraph, not a heading, list item, quote or table. The paragraph runs to
# the next blank line or heading, its lines joined with single spaces, and
# must be at most 200 characters: one sentence saying what the release is
# for. Further paragraphs may follow it at any length.
#
# Exits 0 when every section passes, 1 after reporting every section that
# fails, and 2 when a file is missing or the arguments are wrong.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
max=200

files=()
if [[ $# -eq 0 ]]; then
	# A read loop rather than mapfile, which macOS's bash 3.2 lacks.
	while IFS= read -r path; do
		files+=("$root/$path")
	done < <(git -C "$root" ls-files -- '*CHANGELOG.md' ':!:go/o11ymcp/internal/docs/corpus/*')
	if [[ ${#files[@]} -eq 0 ]]; then
		echo "changelog-summary-check: no tracked CHANGELOG.md files" >&2
		exit 2
	fi
else
	files=("$@")
fi

for file in "${files[@]}"; do
	if [[ ! -f "$file" ]]; then
		echo "changelog-summary-check: $file does not exist" >&2
		exit 2
	fi
done

failed=0
for file in "${files[@]}"; do
	# awk prints one line per failing section and exits 1 if there were any.
	awk -v file="$file" -v max="$max" '
		function report(msg) { print file ": [" version "] " msg; bad = 1 }
		function finish() {
			if (state == "await") {
				report("has no summary")
			} else if (state == "para" && length(para) > max) {
				report("summary is " length(para) " characters, over " max)
			}
			state = ""
		}
		/^## \[/ {
			finish()
			if ($0 ~ /^## \[[0-9][^]]*\] - [0-9]{4}-[0-9]{2}-[0-9]{2}/) {
				version = $0
				sub(/^## \[/, "", version)
				sub(/\].*/, "", version)
				state = "await"
				para = ""
			}
			next
		}
		# Link reference definitions belong to no section.
		/^\[[^]]+\]: / { finish(); next }
		state == "await" {
			if ($0 ~ /^[[:space:]]*$/) next
			if ($0 ~ /^(#|[-*+] |> |\||[0-9]+\. )/) {
				report("opens with \"" substr($0, 1, 40) "\" instead of a summary paragraph")
				state = ""
				next
			}
			state = "para"
			para = $0
			next
		}
		state == "para" {
			if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^#/) { finish(); next }
			line = $0
			sub(/^[[:space:]]+/, "", line)
			para = para " " line
		}
		END { finish(); exit bad }
	' "$file" >&2 || failed=1
done

exit "$failed"
