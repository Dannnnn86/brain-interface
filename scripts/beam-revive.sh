#!/data/data/com.termux/files/usr/bin/sh
# beam-revive.sh — bring the BEAM gateway back from a Termux kill.
#
# Runs under `run-as com.termux` (debuggable Termux build) when the laptop
# watchdog sees :8420 down but the phone reachable on the tailnet. Idempotent:
# starts sshd and the self-detaching supervisor only when they are missing.
export PATH=/data/data/com.termux/files/usr/bin:$PATH
export HOME=/data/data/com.termux/files/home
cd "$HOME" || exit 1

if ! pgrep -f "[s]shd" >/dev/null 2>&1; then
  sshd
fi

if ! pgrep -f "[s]tart-wol.sh" >/dev/null 2>&1; then
  nohup sh "$HOME/start-wol.sh" >> "$HOME/supervisor-boot.log" 2>&1 &
fi

echo "revive: sshd=$(pgrep -f '[s]shd' | head -1) supervisor=$(pgrep -f '[s]tart-wol.sh' | head -1)"
