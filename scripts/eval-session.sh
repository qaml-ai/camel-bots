#!/bin/zsh
# One command for a camel-builder eval session (docs/operations/builder-eval.md): the eval key file and the public
# tunnels the eval nodes need.
#
#   scripts/eval-session.sh start [ports...]   key file + one cloudflared quick tunnel per port (default 18741 18742 18743);
#                                              waits for each URL and writes them to ~/.config/camelrun-eval/tunnels
#   scripts/eval-session.sh status             which tunnels are running and their URLs
#   scripts/eval-session.sh stop               stops the tunnels and deletes the key file
#
# The key is the eval tenant's camelRun operator token (EVAL_TENANT, default miguel; never production's tenant), read
# from camelRun's AWS Secrets Manager into a 0600 file with the AWS credentials in the environment; it is never printed.
# RUN_REPO is a checkout of qaml-ai/run (default ~/agent-runtime), for its infra/config.sh. Tunnel URLs are not secret:
# agents read them from ~/.config/camelrun-eval/tunnels (lines "port url"). Needs cloudflared.
set -euo pipefail
tenant=${EVAL_TENANT:-miguel}
run_repo=${RUN_REPO:-$HOME/agent-runtime}
dir=~/.config/camelrun-eval
key=$dir/key
urls=$dir/tunnels
logs=$dir/logs
cmd=${1:-start}; shift || true
if (( $# )); then ports=("$@"); else ports=(18741 18742 18743); fi

stop() {
  if [[ -d $logs ]]; then
    for pidfile in $logs/*.pid(N); do
      pid=$(<$pidfile)
      if kill -0 $pid 2>/dev/null && ps -o command= -p $pid | grep -q "cloudflared tunnel"; then kill $pid && echo "stopped tunnel $(basename $pidfile .pid) (pid $pid)"; fi
      rm -f $pidfile
    done
  fi
  rm -f $key $urls
  rm -rf $logs
  echo "key file deleted"
}

status() {
  [[ -f $urls ]] || { echo "no tunnels recorded"; return; }
  while read -r port url; do
    pid=$(cat $logs/$port.pid 2>/dev/null || true)
    if [[ -n $pid ]] && kill -0 $pid 2>/dev/null; then echo "$port $url (running)"; else echo "$port $url (stopped)"; fi
  done < $urls
  [[ -f $key ]] && echo "key file present" || echo "no key file"
}

start() {
  command -v cloudflared >/dev/null || { echo "cloudflared is not installed (brew install cloudflared)" >&2; exit 1; }
  mkdir -p $dir $logs
  chmod 700 $dir
  # The key: the eval tenant's operator token, straight into a 0600 file.
  if ! ( cd $run_repo && source infra/config.sh && umask 077 && \
    aws --region "$REGION" secretsmanager get-secret-value --secret-id "$SECRET_PREFIX/operator-token/$tenant" \
      --query SecretString --output text > $key.tmp ); then
    rm -f $key.tmp
    echo "could not read the eval key: use AWS credentials that can read camelRun's Secrets Manager (AWS_PROFILE=…); no tunnels started" >&2
    exit 1
  fi
  mv $key.tmp $key && chmod 600 $key
  echo "key file ready ($key)"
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
      sleep 1
    done
    [[ -n $url ]] || { echo "no URL for port $port after 30 s; see $logs/$port.log" >&2; continue; }
    sleep 2
    if ! kill -0 $(<$logs/$port.pid) 2>/dev/null; then echo "tunnel for $port exited; see $logs/$port.log" >&2; continue; fi
    echo "$port $url" >> $urls
    echo "$port -> $url"
  done
  echo "written to $urls. Stop everything with: scripts/eval-session.sh stop"
}

case $cmd in
  start) start ;;
  stop) stop ;;
  status) status ;;
  *) sed -n '2,15p' $0; exit 2 ;;
esac
