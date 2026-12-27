#!/usr/bin/env bash
# swift-hygiene.sh: fail on code that can stop the host or write to its
# output, in the Swift package's library sources.
#
# Usage: swift-hygiene.sh [DIR]   (DIR defaults to swift/Sources)
#
# It reads every .swift, .c and .h file under DIR outside Generated/
# directories. Libo11y/LogPipeline/Console.swift is the one file that may
# name STDOUT_FILENO and STDERR_FILENO, and CLibo11ySignal/signal.c the one
# that may call raise, because a forked child must still end on a signal.
# Comments and the text of string literals are blanked first, so a word in
# either is never a finding. Code inside a Swift string interpolation is
# read like any other code. Findings, one line each on stderr as
# FILE:LINE: WHAT in library code:
#   Swift  print, debugPrint, dump, NSLog, puts, fputs, putchar, perror,
#          .standardOutput, .standardError, fatalError, precondition,
#          preconditionFailure, assert, assertionFailure, abort, exit,
#          _exit, try!, as!, STDOUT_FILENO, STDERR_FILENO, and write to descriptor 1 or 2. Any mention of a
#          name counts, also through its module, such as Swift.print. A
#          declaration, a label and a member of another value do not.
#   C      printf, fprintf, vprintf, vfprintf, dprintf, puts, fputs, putchar,
#          putc, perror, stdout, stderr, assert, abort, exit, _exit, raise,
#          __builtin_trap, __builtin_abort, and write to descriptor 1 or 2
# It looks for these names. It cannot follow what a function that is stored
# elsewhere does.
# `swift format lint` rejects forced unwraps, because telling `x!` from the
# `!` operator needs a parser. Exits 0 with a summary line when there are no
# findings, 1 when there are, and 2 when DIR is not a directory or holds no
# source file.
set -euo pipefail

root="${1:-swift/Sources}"
if [[ ! -d "$root" ]]; then
	echo "swift-hygiene: $root is not a directory" >&2
	exit 2
fi

# shellcheck disable=SC2016 # the program is Perl
find "$root" \( -name '*.swift' -o -name '*.c' -o -name '*.h' \) -not -path '*/Generated/*' -print0 | sort -z | perl -0 -e '
	use strict;
	use warnings;
	my @files = <STDIN>;
	chomp @files;
	if (!@files) {
		print STDERR "swift-hygiene: no source files\n";
		exit 2;
	}
	my $swift = join "|", qw(print debugPrint dump NSLog puts fputs putchar perror fatalError precondition
		preconditionFailure assert assertionFailure abort exit _exit);
	my $c = join "|", qw(printf fprintf vprintf vfprintf dprintf puts fputs putchar putc perror assert
		abort exit _exit raise __builtin_trap __builtin_abort);
	my $module = "(?:Swift|Foundation|Darwin|Glibc|Musl|Dispatch)(?:\\s*\\.\\s*[A-Za-z_]\\w*)*";

	# Copies Swift code to the result with comments and string text blanked and newlines kept.
	# $until is the closing parenthesis of an interpolation, or undef at the top level.
	sub code {
		my ($src, $until) = @_;
		my ($out, $depth) = ("", 0);
		while (pos($$src) < length $$src) {
			if ($$src =~ m{\G//[^\n]*}gc) { $out .= " " x length $& }
			elsif ($$src =~ m{\G/\*}gc) {
				my $level = 1;
				$out .= "  ";
				while ($level && $$src =~ m{\G(/\*|\*/|\n|.)}gcs) {
					$level += $1 eq "/*" ? 1 : $1 eq "*/" ? -1 : 0;
					$out .= $1 eq "\n" ? "\n" : " " x length $1;
				}
			}
			elsif ($$src =~ m{\G(\#*)("""|")}gc) { $out .= " " x length($&) . text($src, $1, $2) }
			elsif ($$src =~ m{\G(.)}gcs) {
				my $ch = $1;
				$depth++ if $ch eq "(";
				if ($ch eq ")") {
					return $out . " " if $until && $depth == 0;
					$depth--;
				}
				$out .= $ch;
			}
		}
		return $out;
	}

	# Blanks a string literal up to its closing quote, and reads its interpolations as code.
	sub text {
		my ($src, $hash, $quote) = @_;
		my $out = "";
		while (pos($$src) < length $$src) {
			if ($$src =~ m{\G\Q$quote$hash\E}gc) { return $out . " " x length "$quote$hash" }
			if ($$src =~ m{\G\\\Q$hash\E\(}gc) { $out .= " " x (2 + length $hash) . code($src, 1) }
			elsif ($$src =~ m{\G\\\Q$hash\E.}gcs) { $out .= $& =~ s/[^\n]/ /gr }
			elsif ($$src =~ m{\G\n}gc) { $out .= "\n"; return $out if $quote eq "\"" }
			elsif ($$src =~ m{\G.}gcs) { $out .= " " }
		}
		return $out;
	}

	my $found = 0;
	for my $file (@files) {
		open my $in, "<", $file or die "swift-hygiene: $file: $!\n";
		local $/;
		my $text = <$in>;
		close $in;
		my $is_swift = $file =~ /\.swift$/;
		if ($is_swift) {
			pos($text) = 0;
			$text = code(\$text, undef);
		} else {
			$text =~ s{(/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\\n])*"|\x27(?:\\.|[^\x27\\\n])*\x27)}{$1 =~ s/[^\n]/ /gr}gse;
		}
		my @what;
		# Any mention counts, not only a call. A declaration, a label and a member of a value do not.
		if ($is_swift) {
			while ($text =~ /(?:(?<![\w.])|(?<![\w.])$module\s*\.\s*)`?($swift)\b`?(?!\s*:)/g) {
				push @what, [$-[1], $1] unless substr($text, 0, $-[0]) =~ /\b(?:func|var|let|case)\s+$/;
			}
			push @what, [$-[1], $1] while $text =~ /\b(try!|as!)/g;
			if ($file =~ m{/Libo11y/LogPipeline/Console\.swift$}) {
				push @what, [$-[1], $1] while $text =~ /(?<!LineWriter)(\.\s*standard(?:Output|Error))\b/g;
			} else {
				push @what, [$-[1], $1] while $text =~ /(\.\s*standard(?:Output|Error))\b/g;
				push @what, [$-[1], $1] while $text =~ /\b(STD(?:OUT|ERR)_FILENO)\b/g;
			}
		} else {
			while ($text =~ /(?<![\w.>])($c|stdout|stderr)\b/g) {
				push @what, [$-[1], $1] unless $1 eq "raise" && $file =~ m{/CLibo11ySignal/signal\.c$};
			}
		}
		push @what, [$-[1], $1] while $text =~ /(?:(?<![\w.>])|(?<![\w.])$module\s*\.\s*)(write)\s*\(\s*(?:[12]|(?:$module\s*\.\s*)?STD(?:OUT|ERR)_FILENO)\b/g;
		for my $what (sort { $a->[0] <=> $b->[0] } @what) {
			my $line = 1 + (substr($text, 0, $what->[0]) =~ tr/\n//);
			print STDERR "$file:$line: $what->[1] in library code\n";
			$found++;
		}
	}
	exit 1 if $found;
	printf "swift-hygiene: %d files, no findings\n", scalar @files;
'
