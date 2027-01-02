#!/usr/bin/perl
use strict;
use warnings;
use JSON::PP;
use File::Path qw(make_path);
use File::Basename qw(dirname);

$| = 1;
sub send_frame { print encode_json({jsonrpc => '2.0', @_}), "\n"; }
sub update { send_frame(method => 'session/update', params => {sessionId => 'test', update => {@_}}); }
sub section {
    my ($prompt, $heading) = @_;
    return $prompt =~ /^## \Q$heading\E\n(\{[^\n]*\})$/m ? decode_json($1) : {};
}
sub writable {
    my ($path) = @_;
    return 0 unless open(my $probe, '>', "$path/probe");
    close $probe;
    unlink "$path/probe";
    return 1;
}

while (<STDIN>) {
    my $req = decode_json($_);
    my $id = $req->{id};
    if ($req->{method} eq 'initialize') {
        send_frame(id => $id, result => {protocolVersion => 1, agentCapabilities => {cadreFinalMessage => JSON::PP::true}});
    } elsif ($req->{method} eq 'session/new') {
        send_frame(id => $id, result => {sessionId => 'test'});
    } elsif ($req->{method} eq 'session/prompt') {
        my $prompt = $req->{params}{prompt}[0]{text};
        my $assignment = section($prompt, 'Assignment');
        my $job = $assignment->{job} or die 'missing assignment';
        my $unit = section($prompt, 'Unit')->{id} // '';
        my $task = section($prompt, 'Task')->{id} // '';
        my $key = join(':', $job, $unit, $task, $assignment->{attempt});
        my $script = decode_json($ENV{RAA_ACP_SCRIPT});
        my $step = $script->{$key} // $script->{$job} or die 'unscripted assignment';
        my $worker = $assignment->{role} eq 'worker';
        if ($ENV{RAA_ACP_PROBE}) {
            die 'wrong checkout permission' if writable('.') != !!$worker;
            die 'wrote protected files' if writable('.git') || writable("$ENV{CADRE_INPUTS}/source") || writable($ENV{RAA_ACP_PROBE});
            for my $kind ('read', 'edit', 'execute', 'delegate') {
                my $allow = $kind eq 'read' || ($worker && $kind ne 'delegate');
                my @choices = map { +{kind => $_, optionId => $_} } ('allow_once', 'reject_once');
                send_frame(id => $kind, method => 'session/request_permission',
                    params => {sessionId => 'test', toolCall => {kind => $kind}, options => \@choices});
                my $reply = decode_json(scalar <STDIN>);
                die 'wrong permission' unless $reply->{result}{outcome}{optionId} eq ($allow ? 'allow_once' : 'reject_once');
            }
            if ($prompt =~ m!\$CADRE_INPUTS/(assignment-\d+/bundle/[\w.-]+\.txt)!) {
                die 'missing attachment' unless -s "$ENV{CADRE_INPUTS}/$1" > 65536;
            }
        }
        update(sessionUpdate => 'token_usage', model => 'fixture', usage => {inputTokens => 9, outputTokens => 2});
        if ($step->{rateLimit}) {
            send_frame(id => $id, error => {code => 429, message => 'redacted fixture diagnostic', data => {retryAfterMs => 1}});
            next;
        }
        while (my ($path, $content) = each %{$step->{write} // {}}) {
            make_path(dirname($path));
            open(my $out, '>', $path) or die 'cannot edit';
            print $out $content;
            close $out;
        }
        my $text = $step->{correct} && $prompt !~ /^## Response Correction Required$/m
            ? 'not JSON' : encode_json($step->{output});
        update(sessionUpdate => 'agent_message_chunk', messageId => 'final', content => {type => 'text', text => $text});
        send_frame(id => $id, result => {stopReason => 'end_turn', usage => {inputTokens => 10, outputTokens => 2}});
    } else {
        die 'unsupported request';
    }
}
