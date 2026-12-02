#!/bin/sh
# Fake agent CLI for process-lifecycle tests (crates/agents/tests/process.rs).
# Usage: fake_agent.sh <mode>
#   normal     - one line, exit 0
#   stall      - one line, sleep past the test's stall_after_ms, another line, exit 0
#   crash      - stderr output, exit 1, no stdout
#   hang       - sleep far longer than any test timeout, for cancellation tests
#   bigstderr  - >4KB of stderr ending in a known marker, then exit 1
#   bigline    - one stdout line far larger than the 1MB cap, no trailing newline, exit 0
#   offline    - a DNS failure on stderr, exit 1
#   offline_hang - a refused connection on stderr, then silence (retrying forever)
#   offline_recovered - a refused connection on stderr, then output with a pause, exit 0
#   flood DIR  - writes its pid to DIR/agent, then stdout lines without end
#   stubborn DIR - ignores SIGTERM; starts a "tool shell" in a process group
#                of its own that ignores SIGTERM too, stdout to /dev/null (as
#                Claude Code's shell tool calls run); pids to DIR/agent, DIR/tool
#   leaky DIR  - one line, then a background child in its own group keeps
#                stdout open; pids to DIR/agent, DIR/tool; then sleeps

mode="${1:-normal}"
dir="$2"

case "$mode" in
  offline)
    echo "Error: getaddrinfo ENOTFOUND api.anthropic.com" 1>&2
    exit 1
    ;;
  offline_hang)
    echo "Error: connect ECONNREFUSED 104.18.0.1:443 (retrying)" 1>&2
    sleep 60
    exit 0
    ;;
  offline_recovered)
    # The gaps are read against the test's stall_after_ms (1000): the first
    # stays under it by a wide margin, so stderr and stdout (read apart)
    # keep their order even under load; the second goes well past it.
    echo "Error: connect ECONNREFUSED 104.18.0.1:443 (retrying)" 1>&2
    sleep 0.5
    echo '{"line":1}'
    sleep 2.5
    echo '{"line":2}'
    exit 0
    ;;
  normal)
    echo '{"line":1}'
    exit 0
    ;;
  stall)
    echo '{"line":1}'
    sleep 1
    echo '{"line":2}'
    exit 0
    ;;
  crash)
    echo "fake agent: something broke" 1>&2
    exit 1
    ;;
  hang)
    sleep 60
    exit 0
    ;;
  bigstderr)
    i=0
    while [ $i -lt 2000 ]; do
      printf '0123456789' 1>&2
      i=$((i + 1))
    done
    printf 'END' 1>&2
    exit 1
    ;;
  bigline)
    head -c 3000000 /dev/zero | tr '\0' 'a'
    exit 0
    ;;
  flood)
    echo $$ > "$dir/agent"
    while :; do echo '{"line":1}'; done
    ;;
  stubborn)
    echo $$ > "$dir/agent"
    trap '' TERM
    perl -e '$SIG{TERM} = "IGNORE"; setpgrp(0, 0); while (1) { sleep 1 }' > /dev/null 2>&1 < /dev/null &
    echo $! > "$dir/tool"
    echo '{"line":1}'
    while :; do sleep 1; done
    ;;
  leaky)
    echo $$ > "$dir/agent"
    sleep 300 &
    echo $! > "$dir/tool"
    echo '{"line":1}'
    sleep 300
    ;;
  *)
    echo "unknown mode: $mode" 1>&2
    exit 2
    ;;
esac
