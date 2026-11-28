#!/bin/bash
# sealed.sh: run a command (a test, a test suite, check.sh) in a sealed temporary home.
#
#   scripts/sealed.sh <command> [args…]            # fence enforcing: touching real data fails the run
#   scripts/sealed.sh --report <command> [args…]   # fence only records (to take an inventory)
#   scripts/sealed.sh --keep <command> [args…]     # keep the temp home afterwards (for debugging)
#   scripts/sealed.sh env FOO=1 node tests/x.mjs   # pass a variable through: use `env`
#
# "Sealed" here (this machine can't use bwrap/unshare, so it is environment + a node fence):
#   - a fresh temp HOME, PI_CODING_AGENT_DIR, PI_WEB_DATA_DIR and TMPDIR, removed afterwards;
#     made in memory (/dev/shm) when it has 8 GB free, else under ${TMPDIR:-/tmp};
#     PI_SEALED_TMP_PARENT=<folder> picks the folder instead (PI_SEALED_TMP_PARENT=/tmp: on disk, as before);
#   - a clean environment: only PATH, locale, terminal variables and an explicitly bounded Vitest
#     worker count (VITEST_MAX_WORKERS=1 through 10, canonical ASCII) survive. No model keys or
#     tokens, and none of the live server's PI_WEB_PORT / PI_WEB_DATA_DIR (a chat's shell has them);
#   - the temp pi folder gets a stand-in model that can't be reached (provider "fastfail" at
#     127.0.0.1:1, a dummy key, automatic retry off): tests were written on machines where pi is set
#     up, and without any model the web app opens its first-run setup window over everything.
#     A prompt to it fails at once; nothing leaves the machine. PI_SEALED_MODEL=none skips it;
#   - every node process loads tests/lib/sealed-fence.cjs (NODE_OPTIONS). Touching the real ~/.pi,
#     ~/.pi-web-ui or ~/.pi-scheduler, or connecting to the live pi-web-ui port, is a fence hit.
#     Reading installed add-on code (~/.pi/agent/npm, ~/.pi/agent/git) is allowed.
#   - afterwards: fence hits are listed and fail the run (exit 97); processes the command left
#     running are stopped; new folders in the real sessions list are reported.
#
# Inside a sealed run already (PI_SEALED set)? Then the command just runs in that one.
# PI_SEALED_REPORT_FILE=<file> (outside the temp home) gets a JSON summary, for tests/run-smoke.mjs.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"
# Check before even the already-sealed fast path: PI_SEALED is a fence marker, not CPU membership.
cpu_launch="$repo/tests/lib/sealed-test-launch.mjs"
cpu_entry=0
env -u NODE_OPTIONS node "$cpu_launch" entry || cpu_entry=$?
case "$cpu_entry" in
0) ;;
3)
	# Bootstrap must not load caller hooks. Restore them only on the payload: a nested seal
	# keeps its own fence, while a fresh seal will replace them with its normal allowlist.
	payload_env=()
	[ "${NODE_OPTIONS+x}" = x ] && payload_env=(env "NODE_OPTIONS=$NODE_OPTIONS")
	exec env -u NODE_OPTIONS node "$cpu_launch" exec -- "${payload_env[@]}" bash "$here/sealed.sh" "$@"
	;;
*) exit "$cpu_entry" ;;
esac

if [ -n "${PI_SEALED:-}" ]; then
	exec "$@"
fi

mode=enforce
keep=false
diagnostic_manifest=""
while [ $# -gt 0 ]; do
	case "$1" in
	--report) mode=report; shift ;;
	--keep) keep=true; shift ;;
	--diagnostic-inputs)
		[ $# -ge 2 ] && [ -z "$diagnostic_manifest" ] || { echo "sealed: one diagnostic manifest required" >&2; exit 2; }
		diagnostic_manifest="$2"; shift 2 ;;
	--) shift; break ;;
	*) break ;;
	esac
done
if [ $# -eq 0 ]; then
	sed -n '2,6p' "$0" >&2
	exit 2
fi

# Explicit runner limit only: reject noncanonical values before allocating a temporary home.
# Vitest's config owns the local default; leave unset absent so CI keeps its previous behavior.
# Keep this after the already-sealed fast path; do not inherit any other VITEST_* settings.
vitest_env=()
if [ "${VITEST_MAX_WORKERS+x}" = x ]; then
	case "$VITEST_MAX_WORKERS" in
	1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10) vitest_env+=("VITEST_MAX_WORKERS=$VITEST_MAX_WORKERS") ;;
	*) echo "[sealed] VITEST_MAX_WORKERS must be a canonical integer from 1 to 10" >&2; exit 2 ;;
	esac
fi

fence="$repo/tests/lib/sealed-fence.cjs"
real_home="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)"
real_home="${real_home:-$HOME}"
real_sessions="$real_home/.pi/agent/sessions"
live_ports="${PI_SEALED_LIVE_PORTS:-${PI_WEB_PORT:-8787}}"
report_file="${PI_SEALED_REPORT_FILE:-}"

# Deliberate exact-input intake; the normal live-data fence is never broadened.
diagnostic_root=""
if [ -n "$diagnostic_manifest" ]; then
	[ "$mode" = enforce ] || { echo "sealed: diagnostic inputs require enforcing fence" >&2; exit 2; }
	diagnostic_receipt="$(env -u NODE_OPTIONS node "$here/sealed-inputs.mjs" "$diagnostic_manifest" "$real_home" "$real_home/.local/state/pi-sealed-inputs")" || exit 2
	printf '%s\n' "$diagnostic_receipt" >&2
	diagnostic_root="$(env -u NODE_OPTIONS node -e 'console.log(JSON.parse(process.argv[1]).root)' "$diagnostic_receipt")" || exit 2
fi

# Where the temp root goes (docs/gate-tmpfs.md). On disk, a test that flushes its files waits on every
# flush: the guard store's 15 flushed whole-file writes per send cost test (a) 70-76 s. So in memory,
# /dev/shm, when that is a writable folder, not mounted noexec (tests run programs they write into
# their temp folders), with at least 8 GB free (df in MiB: -B1G would round up), so programs that use
# /dev/shm themselves (Chrome) keep their room. Otherwise under ${TMPDIR:-/tmp}, as before.
# PI_SEALED_TMP_PARENT=<folder> picks the folder instead (PI_SEALED_TMP_PARENT=/tmp: on disk, as
# before); one it can't make the root in falls back to ${TMPDIR:-/tmp}, with a note.
shm_has_room() {
	[ -d /dev/shm ] && [ -w /dev/shm ] || return 1
	awk '$2 == "/dev/shm" && $4 ~ /(^|,)noexec(,|$)/ { found = 1 } END { exit !found }' /proc/mounts 2>/dev/null &&
		return 1
	[ "$(df --output=avail -B1M /dev/shm 2>/dev/null | awk 'NR == 2 { print $1 }')" -ge 8192 ] 2>/dev/null
}
parent="${PI_SEALED_TMP_PARENT:-}"
case "$parent" in "" | /*) ;; *) parent="$PWD/$parent" ;; esac
[ -z "$parent" ] && shm_has_room && parent=/dev/shm
root=""
[ -n "$parent" ] && root="$(mktemp -d "$parent/pi-sealed-XXXXXX" 2>/dev/null)"
if [ -z "$root" ]; then
	[ -n "$parent" ] && echo "[sealed] can't make the temp home in $parent; it goes under ${TMPDIR:-/tmp}" >&2
	root="$(mktemp -d "${TMPDIR:-/tmp}/pi-sealed-XXXXXX")" || exit 2
fi
home="$root/home"
mkdir -p "$home/.pi/agent" "$home/.pi-web-ui" "$root/tmp"
printf '[user]\n\tname = Sealed Test\n\temail = sealed-test@localhost\n' >"$home/.gitconfig"
if [ "${PI_SEALED_MODEL:-fastfail}" != "none" ]; then
	printf '%s\n' '{"fastfail":{"type":"api_key","key":"sealed-test-dummy"}}' >"$home/.pi/agent/auth.json"
	printf '%s\n' '{"providers":{"fastfail":{"api":"openai-completions","baseUrl":"http://127.0.0.1:1","apiKey":"sealed-test-dummy","models":[{"id":"test-model"}]}}}' >"$home/.pi/agent/models.json"
	printf '%s\n' '{"retry":{"enabled":false}}' >"$home/.pi/agent/settings.json"
fi
log="$root/fence.log"
: >"$log"

sessions_before="$(ls -A "$real_sessions" 2>/dev/null)"

# The environment: a short list survives, everything else (keys, tokens, PI_WEB_*) is dropped.
envs=("${vitest_env[@]}")
[ -z "$diagnostic_root" ] || envs+=("PI_SEALED_DIAGNOSTIC_INPUTS=$diagnostic_root")
for v in PATH LANG LANGUAGE LC_ALL LC_CTYPE LC_MESSAGES TERM COLORTERM NO_COLOR FORCE_COLOR USER LOGNAME SHELL TZ CI PI_WEB_CHROME PI_QUEUE_PKG PI_IDENTITY_PKG; do
	if [ -n "${!v+x}" ]; then envs+=("$v=${!v}"); fi
done
browsers="${PLAYWRIGHT_BROWSERS_PATH:-$real_home/.cache/ms-playwright}"
[ -d "$browsers" ] && envs+=("PLAYWRIGHT_BROWSERS_PATH=$browsers")
envs+=(
	"HOME=$home"
	"TMPDIR=$root/tmp"
	"PI_CODING_AGENT_DIR=$home/.pi/agent"
	"PI_WEB_DATA_DIR=$home/.pi-web-ui"
	"NODE_OPTIONS=--require $(if [[ "$fence" =~ [[:space:]] ]]; then printf '"%s"' "$fence"; else printf '%s' "$fence"; fi)"
	"PI_SEALED=1"
	"PI_SEALED_ROOT=$root"
	"PI_SEALED_FENCE=$mode"
	"PI_SEALED_FORBID=$real_home/.pi:$real_home/.pi-web-ui:$real_home/.pi-scheduler"
	"PI_SEALED_READONLY=$real_home/.pi/agent/npm:$real_home/.pi/agent/git"
	"PI_SEALED_LIVE_PORTS=$live_ports"
	"PI_SEALED_FENCE_LOG=$log"
	"PI_SEALED_REAL_AGENT_DIR=$real_home/.pi/agent"
	# npm: reuse the download cache, stay quiet
	"npm_config_cache=$real_home/.npm"
	"npm_config_update_notifier=false"
	"npm_config_fund=false"
	"npm_config_audit=false"
)

# Processes of this run carry PI_SEALED_ROOT=$root in their environment.
leftovers() {
	local e pid
	for e in /proc/[0-9]*/environ; do
		pid="${e#/proc/}"
		pid="${pid%/environ}"
		[ "$pid" = "$$" ] && continue
		grep -qzxF "PI_SEALED_ROOT=$root" "$e" 2>/dev/null && echo "$pid"
	done
}
leaked=""
stop_leftovers() {
	local pids pid
	pids="$(leftovers)"
	[ -z "$pids" ] && return 0
	for pid in $pids; do
		leaked+="$pid $(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | cut -c1-160)"$'\n'
	done
	kill -TERM $pids 2>/dev/null
	for _ in 1 2 3 4 5 6 7 8 9 10; do
		sleep 0.2
		pids="$(for pid in $pids; do kill -0 "$pid" 2>/dev/null && echo "$pid"; done)"
		[ -z "$pids" ] && return 0
	done
	kill -KILL $pids 2>/dev/null
	return 0
}
cleanup() {
	if $keep; then
		echo "[sealed] kept the temp home: $root" >&2
	else
		rm -rf "$root"
	fi
}
child=""
on_signal() {
	[ -n "$child" ] && kill -TERM "$child" 2>/dev/null
	stop_leftovers
	cleanup
	exit 130
}
trap on_signal INT TERM HUP

# Run it (in the background so a signal reaches the trap right away; stdin stays connected).
env -i "${envs[@]}" "$@" <&0 &
child=$!
wait "$child"
code=$?
child=""

stop_leftovers
sessions_after="$(ls -A "$real_sessions" 2>/dev/null)"
new_dirs="$(comm -13 <(printf '%s\n' "$sessions_before" | sort) <(printf '%s\n' "$sessions_after" | sort) | sed '/^$/d')"

final="$(env -i PATH="$PATH" node "$here/sealed-summary.mjs" "$log" "$mode" "$code" "$report_file" \
	"$leaked" "$new_dirs")"
final="${final:-$code}"
cleanup
exit "$final"
