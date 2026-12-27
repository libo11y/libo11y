#!/usr/bin/env bash
# swift-hygiene.sh: fail on code that can stop the host or write to its
# output, in the Swift library sources.
#
# Usage: swift-hygiene.sh [DIR]   (DIR defaults to swift/Sources)
#
# It reads every .swift file under DIR outside Generated/ directories.
# Comments and string literals are blanked first, so a word in either is
# never a finding. Findings, one line each on stderr as FILE:LINE: WHAT:
#   print, debugPrint, dump, NSLog        a write to the host's output
#   fatalError, precondition, preconditionFailure, assertionFailure, abort
#   exit, try!, as!                       a stop of the host
# `swift format lint` rejects forced unwraps, because telling `x!` from the
# `!` operator needs a parser. Exits 0 with a summary line when there are no
# findings, 1 when there are, and 2 when DIR is not a directory.
set -euo pipefail

root="${1:-swift/Sources}"
if [[ ! -d "$root" ]]; then
	echo "swift-hygiene: $root is not a directory" >&2
	exit 2
fi

# shellcheck disable=SC2016 # the program is Perl
find "$root" -name '*.swift' -not -path '*/Generated/*' -print0 | sort -z | perl -0 -e '
	use strict;
	use warnings;
	my @files = <STDIN>;
	chomp @files;
	my $found = 0;
	my $calls = join "|", qw(print debugPrint dump NSLog fatalError precondition preconditionFailure
		assertionFailure abort exit);
	for my $file (@files) {
		open my $in, "<", $file or die "swift-hygiene: $file: $!\n";
		local $/;
		my $text = <$in>;
		close $in;
		# Blank strings and comments, keeping newlines so line numbers hold.
		my $blank = sub { my $s = shift; $s =~ s/[^\n]/ /g; $s };
		$text =~ s{
			(\#*)"""(?s:.*?)"""\1 | (\#+)"(?s:.*?)"\2 | "(?:\\.|[^"\\\n])*" | //[^\n]* | /\*(?s:.*?)\*/
		}{$blank->($&)}gex;
		my $n = 0;
		for my $line (split /\n/, $text, -1) {
			$n++;
			while ($line =~ /(?<![\w.`])($calls)\s*\(|\b(try!|as!)/g) {
				my $what = defined $1 ? $1 : $2;
				next if substr($line, 0, $-[0]) =~ /\bfunc\s+$/;
				print STDERR "$file:$n: $what in library code\n";
				$found++;
			}
		}
	}
	if ($found) { exit 1 }
	printf "swift-hygiene: %d files, no findings\n", scalar @files;
'
