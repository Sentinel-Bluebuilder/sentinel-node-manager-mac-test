#!/usr/bin/perl
# limit.pl SECONDS COMMAND...: runs COMMAND, kills it (and its group) with KILL after SECONDS; exit 124 then.
# alarm+exec is not enough: the docker CLI catches SIGALRM and keeps hanging.
use strict; use warnings; use POSIX ();
my $s = shift @ARGV; my $pid = fork() // die "fork: $!\n";
if (!$pid) { setpgrp(0, 0); exec @ARGV or die "cannot start $ARGV[0]: $!\n"; }
local $SIG{ALRM} = sub { kill 'KILL', -$pid; kill 'KILL', $pid; waitpid($pid, 0); exit 124; };
alarm $s; waitpid($pid, 0); alarm 0;
exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
