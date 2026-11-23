#!/bin/zsh
# One command for a camel-builder eval session (docs/operations/builder-eval.md): the eval key file and the public
# tunnels the eval nodes need.
#
#   scripts/eval-session.sh start [ports...]   key file + one cloudflared quick tunnel per port (default 18741 18742 18743);
#                                              waits for each URL and writes them to ~/.config/camelrun-eval/tunnels
#   scripts/eval-session.sh status             which tunnels are running and their URLs
#   scripts/eval-session.sh stop               stops the tunnels and deletes the key file
#
# camelRun provisions the eval key in AWS Secrets Manager in us-west-2. The session writes it to a 0600 file and never prints it.
# Tunnel URLs are public, in ~/.config/camelrun-eval/tunnels (lines "port url"). Needs cloudflared.
set -euo pipefail
tenant=${EVAL_TENANT:-camel-bots-eval}
dir=~/.config/camelrun-eval
key=$dir/v2-tenant
urls=$dir/tunnels
logs=$dir/logs
cmd=${1:-start}; shift || true
typeset -U ports
if (( $# )); then ports=("$@"); else ports=(18741 18742 18743); fi

tunnel_running() {
  [[ $1 == <1-> ]] && kill -0 "$1" 2>/dev/null && ps -o command= -p "$1" | grep -q "cloudflared tunnel"
}

stop() {
  if [[ -d $logs ]]; then
    for pidfile in $logs/*.pid(N); do
      pid=$(<$pidfile)
      if tunnel_running "$pid"; then kill "$pid" && echo "stopped tunnel $(basename $pidfile .pid) (pid $pid)"; fi
      rm -f $pidfile
    done
  fi
  rm -f $key $dir/key $urls
  rm -rf $logs
  echo "key file deleted"
}

status() {
  [[ -f $key ]] && echo "v2 tenant file present" || echo "no v2 tenant file"
  [[ -f $urls ]] || { echo "no tunnels recorded"; return; }
  while read -r port url; do
    pid=$(cat $logs/$port.pid 2>/dev/null || true)
    if tunnel_running "$pid"; then echo "$port $url (running)"; else echo "$port $url (stopped)"; fi
  done < $urls
}

start() {
  for pidfile in $logs/*.pid(N); do
    if tunnel_running "$(<$pidfile)"; then echo "An eval tunnel is running. Run scripts/eval-session.sh stop first." >&2; exit 1; fi
  done
  command -v cloudflared >/dev/null || { echo "cloudflared is not installed (brew install cloudflared)" >&2; exit 1; }
  mkdir -p $dir $logs
  chmod 700 $dir
  if [[ $tenant == camel-bots ]]; then echo "The eval cannot use the production tenant" >&2; exit 1; fi
  if [[ $(aws configure get cli_history) == enabled ]]; then echo "AWS CLI history is enabled and would record the eval key. Disable it before starting." >&2; exit 1; fi
  if ! (
    umask 077
    tmp=$(mktemp "$dir/v2-tenant.XXXXXXXX") || exit 1
    trap 'rm -f "$tmp"' EXIT
    aws --region us-west-2 secretsmanager get-secret-value \
      --secret-id "camelai/agent-runtime/v2-tenant/$tenant" \
      --query SecretString --output text > "$tmp" &&
    node -e 'try {
      const key = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      process.exit(["tenantId", "apiKey"].every(k => typeof key[k] === "string" && /^[\x21-\x7e]+$/.test(key[k])) ? 0 : 1);
    } catch { process.exit(1); }' "$tmp" &&
    chmod 600 "$tmp" && mv "$tmp" "$key"
  ); then
    echo "The eval tenant's v2 key isn't readable. camelRun makes it (see docs/operations/builder-eval.md). No tunnels started." >&2
    exit 1
  fi
  trap 'stop' EXIT
  echo "v2 tenant file ready ($key)"
  : > $urls
  for port in $ports; do
    nohup cloudflared tunnel --no-autoupdate --url http://127.0.0.1:$port > $logs/$port.log 2>&1 &
    echo $! > $logs/$port.pid
  done
  for port in $ports; do
    url=""
    for i in {1..30}; do
      url=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' $logs/$port.log 2>/dev/null | head -1 || true)
      [[ -n $url ]] && break
      kill -0 $(<$logs/$port.pid) 2>/dev/null || break
      sleep 1
    done
    [[ -n $url ]] || { echo "no tunnel URL for port $port" >&2; continue; }
    sleep 2
    if ! kill -0 $(<$logs/$port.pid) 2>/dev/null; then echo "tunnel for $port exited; see $logs/$port.log" >&2; continue; fi
    echo "$port $url" >> $urls
    echo "$port -> $url"
  done
  if [[ ! -s $urls ]]; then
    echo "No eval tunnel came up. Stopping the session." >&2
    exit 1
  fi
  trap - EXIT
  echo "written to $urls. Stop everything with: scripts/eval-session.sh stop"
}

case $cmd in
  start) start ;;
  stop) stop ;;
  status) status ;;
  *) sed -n '2,15p' $0; exit 2 ;;
esac
