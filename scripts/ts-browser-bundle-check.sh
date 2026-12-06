#!/usr/bin/env bash
# ts-browser-bundle-check.sh: bundle installed packages for the browser
# with `bun build --target=browser` and fail if the bundle reaches a Node
# builtin.
#
# Usage: ts-browser-bundle-check.sh [--conditions LIST] [--allow MODULE]...
#            [--external MODULE]... DIR PACKAGE[=NAME,...]...
#
# DIR is a project with every PACKAGE installed under DIR/node_modules.
# The entry re-exports every subpath in each package's exports map, so
# each entry point is bundled, and re-exports each NAME from the package
# root, so a missing export fails the build. Bun replaces a Node builtin
# with a stub or a polyfill on the browser target instead of failing, so
# the check reads the build's metafile and fails on any node: module or
# Bun polyfill in the module graph.
#
# --conditions passes extra package export conditions to bun build, a
# comma-separated list such
# as workerd,worker,browser for a Cloudflare Worker, as wrangler resolves
# them. --allow names one Node builtin the runtime provides, such as
# node:async_hooks, which workerd has under nodejs_compat. The check then
# passes a graph that reaches it and fails on any other builtin.
#
# scripts/ts-release-check.sh runs it on the packed tarballs and the
# release workflow's smoke job on the versions the registry serves.
# Needs bun and jq.
set -euo pipefail

usage() {
	echo "usage: ts-browser-bundle-check.sh [--conditions LIST] [--allow MODULE]... [--external MODULE]... DIR PACKAGE[=NAME,...]..." >&2
	exit 2
}

fail() {
	echo "ts-browser-bundle-check: $*" >&2
	exit 1
}

allowed=()
externals=()
conditions=""
while (($# > 0)); do
	case "$1" in
	--allow)
		(($# >= 2)) && [[ -n "$2" ]] || usage
		allowed+=("$2")
		shift 2
		;;
	--external)
		(($# >= 2)) && [[ -n "$2" ]] || usage
		externals+=("$2")
		shift 2
		;;
	--conditions)
		(($# >= 2)) && [[ -n "$2" ]] || usage
		conditions="$2"
		shift 2
		;;
	-*) usage ;;
	*) break ;;
	esac
done

(($# >= 2)) || usage
dir="$1"
shift
[[ -d "$dir/node_modules" ]] || fail "$dir has no node_modules"

work="$(mktemp -d "$dir/.browser-bundle-XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
entry="$work/entry.js"
: >"$entry"

n=0
for arg in "$@"; do
	pkg="${arg%%=*}"
	names=""
	if [[ "$arg" == *=* ]]; then
		names="${arg#*=}"
		[[ -n "$names" ]] || usage
	fi
	manifest="$dir/node_modules/$pkg/package.json"
	[[ -f "$manifest" ]] || fail "$pkg is not installed in $dir"
	# A string exports field, or none, is the root entry point alone. A
	# pattern or the manifest itself is not a module to bundle.
	subpaths="$(jq -r '
		if (.exports | type) == "object" and (.exports | keys | all(startswith("."))) then .exports | keys[] else "." end
		| select(. != "./package.json" and (contains("*") | not))
	' "$manifest")"
	[[ -n "$subpaths" ]] || fail "$pkg exports no entry point"
	while IFS= read -r subpath; do
		printf 'export * as m%d from "%s%s";\n' "$n" "$pkg" "${subpath#.}" >>"$entry"
		n=$((n + 1))
	done <<<"$subpaths"
	if [[ -n "$names" ]]; then
		printf 'export { %s } from "%s";\n' "${names//,/, }" "$pkg" >>"$entry"
	fi
done

meta="$work/meta.json"
build_flags=(--target=browser --format=esm --outdir "$work/out" --metafile="$meta")
# bun build takes one condition per flag.
if [[ -n "$conditions" ]]; then
	IFS=, read -r -a condition_list <<<"$conditions"
	for condition in "${condition_list[@]}"; do
		[[ -n "$condition" ]] && build_flags+=("--conditions=$condition")
	done
fi
for ext in ${externals[@]+"${externals[@]}"}; do
	build_flags+=("--external=$ext")
done
if ! (cd "$dir" && bun build "${build_flags[@]}" "$entry" >"$work/build.log" 2>&1); then
	cat "$work/build.log" >&2
	fail "bun build --target=browser failed for $*"
fi

# A builtin the browser lacks stays an external node: import; one Bun can
# polyfill becomes a node: input resolved through its bun-vfs directory.
builtins="$(jq -r '
	[
		(.inputs | to_entries[] | .key, (.value.imports[]? | .path)),
		(.outputs[] | .imports[]? | .path)
	]
	| map(select(startswith("node:") or contains("bun-vfs$$")))
	| unique[]
' "$meta")"
for module in ${allowed[@]+"${allowed[@]}"}; do
	builtins="$(grep -vxF -- "$module" <<<"$builtins" || true)"
done
if [[ -n "$builtins" ]]; then
	echo "ts-browser-bundle-check: the browser bundle reaches Node builtins:" >&2
	while IFS= read -r builtin; do
		echo "  $builtin" >&2
	done <<<"$builtins"
	fail "$* must not import Node builtins"
fi

if ((${#allowed[@]} > 0)); then
	echo "ts-browser-bundle-check: ${*%%=*} bundle for the browser with no Node builtins but ${allowed[*]}"
else
	echo "ts-browser-bundle-check: ${*%%=*} bundle for the browser with no Node builtins"
fi
