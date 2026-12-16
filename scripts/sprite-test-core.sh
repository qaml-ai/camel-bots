# Sourced by scripts/sprite-test. Provision a trusted commit once with --warm.
# Ordinary invocations pin one golden checkpoint, then each shard owns a new fork.
# Local fork receipts and Fly rate limits are managed by sprite-forks.py.
# Only committed files (or --dirty's filtered tree) go to the sprite. rsync checks
# the checkout against git archive, retaining dependency caches. Tar is the fallback.
# A detached job renews its keep-awake hold and streams logs via long polls.
# If the sprite restarts, re-sync and retry the job on that same fork.

SPRITE_CORE_VERSION=2
SPRITE_CORE_FEATURES="sprites2 forks warm status stats reap fetch dirty dirty-denylist shards artifacts targeted hooks docker postgres-docker node24 check-core"

sprite_core=${BASH_SOURCE[0]}
sprite_core_missing=
for f in ${sprite_requires:-}; do [[ " $SPRITE_CORE_FEATURES " == *" $f "* ]] || sprite_core_missing+=" $f"; done
if [[ ${1:-} == --check-core ]]; then
  echo "sprite-test core $SPRITE_CORE_VERSION at $sprite_core"
  echo "features: $SPRITE_CORE_FEATURES"
  [[ -z $sprite_core_missing ]] || { echo "missing, required by this repo:$sprite_core_missing" >&2; exit 1; }
  echo "this repo requires: ${sprite_requires:-(nothing)}: all present"; exit 0
fi
if [[ -n $sprite_core_missing ]]; then
  echo "== this sprite-test core ($sprite_core, version $SPRITE_CORE_VERSION) lacks what this repo's scripts/sprite-test needs:$sprite_core_missing." >&2
  echo "   Update scripts/sprite-test-core.sh and scripts/sprite-forks.py together." >&2
  exit 2
fi
for v in sprite_golden sprite_shards sprite_dir sprite_pg_env; do
  [[ -n ${!v:-} ]] || { echo "== scripts/sprite-test must set $v before sourcing the core" >&2; exit 2; }
done
declare -F sprite_default_job >/dev/null || { echo "== scripts/sprite-test must define sprite_default_job" >&2; exit 2; }

set -euo pipefail
org=${SPRITE_ORG:-camelai}
helper=$(cd "$(dirname "$sprite_core")" && pwd)/sprite-forks.py
lost_s=$(( ${SPRITE_LOST_MINUTES:-10} * 60 ))
max_age=$(awk -v hours="${SPRITE_RUN_HOURS:-2}" 'BEGIN { print int(hours * 3600 + 600) }')
pg_port=55432
cd "$(git rev-parse --show-toplevel)"

usage() {
  cat <<USAGE
scripts/sprite-test [options] [ref] [command...]: run tests at <ref> (default HEAD) on forks of $sprite_golden.
  (no command)              the full pass: $sprite_shards shards on $sprite_shards sprites at once (SPRITE_SHARDS)
  command...                any command, in the checkout; {shard} and {shards} are replaced per --shards slot
  --targeted FILE...        node --test on these files, at HEAD
  --dirty                   the working tree (staged, unstaged, untracked; .gitignore applies) as a temporary commit,
                            without secrets: .env*, .dev.vars*, *.pem, *.key, *.p12, *.pfx, SSH keys (id_*), *.tfvars,
                            credentials files, .netrc, .npmrc: those changes never leave the laptop (it lists them)
  --shards=N                one command per fork, on N forks
  --artifacts=DIR --output=LOCAL   collect DIR from each checkout into LOCAL/shard-N before cleanup
  --keep                    retain forks after the run, even on failure or interruption
  --warm [ref] | --refresh [ref]   provision $sprite_golden at a trusted committed ref and publish a checkpoint
  --status | --stats        golden checkpoint and locally tracked forks | summary
  --reap [days]             destroy this machine's orphaned forks aged at least this many days (default 0)
  --fetch SPRITE PATH [TO]  fetch from a kept fork by rsync (PATH relative to its home, e.g. runs/<id>.log)
  --check-core              the core's version and features, against what this repo requires
Settings: SPRITE_SHARDS, SPRITE_ORG, SPRITE_WAIT_MINUTES (30), SPRITE_RUN_HOURS (2),
SPRITE_LOST_MINUTES (10), SPRITE_RETRIES (1).
Exit: command status, 2 for usage, 75 for rate limit timeout, 69 for lost contact, 137 for a dead job.
Requires Python 3.8+ and flyctl >= 0.5.34 (FLY_BIN, fly or flyctl on PATH, or ~/.fly/bin/fly).
Authenticate with fly auth login, SPRITE_TOKEN or FLY_API_TOKEN.
Core: $sprite_core (version $SPRITE_CORE_VERSION).
USAGE
}

read -r -d '' REMOTE <<'EOF' || true
dir=$HOME/$1; op=$2; shift 2
# Only publishers write the golden checkout. Do not steal a refresh interrupted
# while the provisioner might still be running. Ordinary forks ignore the guard.
guard=$HOME/.sprite-test-refresh
case $op in
begin)
  mkdir -p ~/runs "$dir" || exit 1
  ln -sT "$1" "$guard" || { echo "== another refresh owns $guard (check before clearing an interrupted refresh)" >&2; exit 1; } ;;
seal|end)
  [ "$(readlink "$guard")" = "$1" ] || { echo "== lost refresh ownership" >&2; exit 1; }
  if [ "$op" = seal ]; then sync; else rm "$guard"; fi ;;
clean) # <kept...>: before a tar sync, every file but the kept paths goes (rsync exclude syntax: name/ or /path/)
  cd "$dir" || exit 0
  set -- "$@"; prune=
  for k in "$@"; do k=${k%/}; case $k in /*) prune="$prune -o -path .$k" ;; *) prune="$prune -o -name $k" ;; esac; done
  # shellcheck disable=SC2086
  find . \( -false $prune \) -prune -o ! -type d -exec rm -f {} +
  true ;;
start) # <id> <job script, base64>. A lost reply can arrive after the job already finished.
  if [ -e ~/runs/"$1".exit ] || { [ -s ~/runs/"$1".pid ] && kill -0 "$(cat ~/runs/"$1".pid)" 2>/dev/null; }; then
    echo started; exit 0
  fi
  echo "$2" | base64 -d > ~/runs/"$1".sh || exit 1
  sync
  (cd "$dir" && exec nohup setsid bash ~/runs/"$1".sh < /dev/null > /dev/null 2>&1 &)
  for _ in $(seq 50); do
    if [ -e ~/runs/"$1".exit ] || { [ -s ~/runs/"$1".pid ] && kill -0 "$(cat ~/runs/"$1".pid)" 2>/dev/null; }; then echo started; exit 0; fi
    sleep 0.1
  done
  echo "the job did not start"; exit 1 ;;
poll) # <id> <offset> <wait>: a status line (the exit status, "-" while it runs, "dead" if it died without one), then the
  # log from offset. A long poll: it returns once the log has grown past offset (gathering 2 s more of it), the job has
  # ended, or <wait> seconds have passed.
  log=~/runs/"$1".log; start=$(date +%s); grew=
  while :; do
    now=$(date +%s)
    [ ! -e ~/runs/"$1".exit ] || break
    pid=$(cat ~/runs/"$1".pid 2>/dev/null) && kill -0 "$pid" 2>/dev/null || break
    if [ "$(stat -c %s "$log" 2>/dev/null || echo 0)" -gt "$2" ]; then
      grew=${grew:-$now}; [ $(( now - grew )) -lt 2 ] || break; sleep 0.5
    else
      [ $(( now - start )) -lt "$3" ] || break
      inotifywait -qq -t 1 -e modify -e create -e moved_to ~/runs >/dev/null 2>&1 || sleep 0.2
    fi
  done
  s=$(cat ~/runs/"$1".exit 2>/dev/null) || s=
  if [ -z "$s" ]; then pid=$(cat ~/runs/"$1".pid 2>/dev/null) || pid=; if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then s=$(cat ~/runs/"$1".exit 2>/dev/null) || s=dead; fi; fi
  echo "${s:--}"; tail -c +$(( $2 + 1 )) ~/runs/"$1".log 2>/dev/null | head -c 1000000; true ;;
stop) # <id>
  [ ! -e ~/runs/"$1".exit ] || exit 0
  pid=$(cat ~/runs/"$1".pid 2>/dev/null) && kill -TERM -- "-$pid" 2>/dev/null; true ;;
esac
EOF

# Detached job after its settings, repo_prepare() and `set -- <command>`.
read -r -d '' JOB <<'EOF' || true
echo $$ > ~/runs/$id.pid
exec > ~/runs/$id.log 2>&1 < /dev/null
hold=; checkout=$PWD
finish() {
  [ -z "$hold" ] || kill "$hold" 2>/dev/null
  # Keep the archive outside the checkout for collection before destroy.
  if [ -n "$artifacts" ] && [ -d "$checkout/$artifacts" ]; then
    tar czf ~/runs/$id.artifacts.tar.gz -C "$checkout/$artifacts" . || { echo '== artifact snapshot failed'; set -- 1; }
  fi
  sprite-env keep-awake --release >/dev/null 2>&1
  echo "$1" > ~/runs/$id.exit.new && mv ~/runs/$id.exit.new ~/runs/$id.exit
  exit 0
}
cmd=
stop_job() {
  trap '' TERM INT HUP
  echo "== stopped"
  if [ -n "$cmd" ]; then
    # Give the command time to close what it started before killing its process group.
    kill -TERM "$cmd" 2>/dev/null
    for _ in $(seq 70); do kill -0 "$cmd" 2>/dev/null || break; sleep 0.1; done
    kill -KILL -- "-$cmd" 2>/dev/null || true
  fi
  finish 137
}
trap stop_job TERM INT HUP
# Renew the five-minute hold while the job runs, even if its client disconnects.
job_pid=$$
(while kill -0 "$job_pid" 2>/dev/null && [ ! -e ~/runs/$id.exit ] && [ "$SECONDS" -lt "$max_age" ]; do
  sprite-env keep-awake --for 5m >/dev/null || echo '== could not renew the keep-awake hold'
  sleep 60
done) & hold=$!
# Node 24 first, as CI runs it.
export PATH=$HOME/.node24/bin:$PATH TERM=dumb
for v in $pg_env; do export "$v=postgres://postgres:test@127.0.0.1:$pg_port/postgres"; done

# Once per sprite, and again when the package list changes (~/.setup-core names it): packages and Node 24.
setup() (
  set -e
  echo "== setting up this sprite: packages ($apt) and Node 24"
  sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null
  # shellcheck disable=SC2086
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xz-utils inotify-tools $apt >/dev/null 2>&1
  case $(uname -m) in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) echo "== no Node 24 for $(uname -m)"; exit 1 ;; esac
  t=$(mktemp -d); cd "$t"
  curl -fsSLO https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt
  file=$(awk -v suffix="-linux-$arch.tar.xz" 'index($2, suffix) { print $2 }' SHASUMS256.txt)
  curl -fsSLO "https://nodejs.org/dist/latest-v24.x/$file"
  grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet
  rm -rf ~/.node24 && mkdir -p ~/.node24 && tar xJf "$file" -C ~/.node24 --strip-components=1
  cd ~ && rm -rf "$t"
  # A Postgres this script once ran natively (before the container) only takes memory now.
  sudo service postgresql stop >/dev/null 2>&1 || true
  sync; echo "core-2 $apt" > ~/.setup-core
)

# Docker, set up once per sprite. On Sprites 2 docker.io starts under systemd at install and on boot. Keep overlay2,
# the classic image store, the default bridge and the socket in this user's group (no sudo). The runtime workarounds
# below come from Sprites 1, where root had no CAP_SYS_PTRACE and the kernel no xt_socket.
# Measured 2026-11-06 (kernel 6.12.115-fly, Docker 29.1.3), with plain, bridge and `--network container:<id>`
# containers and `docker exec` as root and as uid 1000:
#   Ubuntu's runc 1.4 (and 1.2.8, 1.3.3): a container in another's network namespace fails to start ("error spawning
#     mount remapping thread: ... open /proc/<pid>/ns/mnt: permission denied").
#   crun 1.21 --cgroup-manager=disabled: those start, but a bridge container hangs in Created, and exec as non-root fails.
#   runc 1.1.15 (the last 1.1, without that mount-source thread): all of them work, once the container's own process
#     runs. Until then its init (runc:[2:INIT]) is not dumpable, so an exec in that window fails ("failed to open
#     /proc/<pid>/ns/ipc: Permission denied", then "error executing setns process"); workerd execs at once after start.
# So runc 1.1.15, checked against its release's checksum, is the default runtime, behind a wrapper whose `start` returns
# once the container's process runs. Sprites 1 still couldn't exec into a container whose process ran as non-root
# (probe readiness over TCP), or start a bridge container as non-root (`USER`, `-u`). Reconfigure Docker whenever
# the daemon configuration, systemd socket drop-in or wrapper changes.
# Forks boot with a new systemd and inherit the golden disk. Put the image
# cache in Docker's standard persistent directory so clearing /tmp at boot
# cannot discard it. Sprites 2 has a single root disk.
docker_root=/var/lib/docker; docker_min_free_kb=$(( 6 * 1024 * 1024 ))
docker_free_kb() { df -Pk "$(dirname "$docker_root")" | awk 'NR == 2 { print $4 }'; }
docker_prune() {
  ids=$(docker ps -aq); [ -z "$ids" ] || timeout -k 2 60 docker rm -f $ids >/dev/null 2>&1 || true
  snaps=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^workerd-container-snap-' || true)
  [ -z "$snaps" ] || printf '%s\n' "$snaps" | xargs -r -n 50 timeout -k 2 120 docker rmi -f >/dev/null 2>&1 || true
  timeout -k 2 120 docker image prune -f >/dev/null 2>&1 || true
  timeout -k 2 120 docker volume prune -f >/dev/null 2>&1 || true
}
docker_up() {
  # An older camel-bots sprite-test marked its setup with a file ~/.docker, where the docker CLI keeps its config directory.
  [ ! -f ~/.docker ] || rm -f ~/.docker
  dir=/usr/local/lib/sprite-docker; runc=$dir/runc-1.1.15
  # With socket activation systemd creates the socket before dockerd reads daemon.json.
  socket_conf=/etc/systemd/system/docker.socket.d/sprite-test.conf
  socket_unit=$(printf '[Socket]\nSocketGroup=%s' "$(id -gn)")
  want=$(printf '{\n  "group": "%s",\n  "features": { "containerd-snapshotter": false },\n  "storage-driver": "overlay2",\n  "data-root": "%s",\n  "runtimes": { "runc-1.1": { "path": "%s" } },\n  "default-runtime": "runc-1.1",\n  "live-restore": true,\n  "log-driver": "local",\n  "log-opts": { "max-size": "10m", "max-file": "3" }\n}' "$(id -gn)" "$docker_root" "$dir/runc")
  wrapper=$(cat <<'WRAPPER'
#!/bin/sh
# Docker's runtime on a sprite (scripts/sprite-test-core.sh): runc 1.1.15, whose `start` returns once the
# container's process runs, so an exec right after it can join the container's namespaces.
runc=/usr/local/lib/sprite-docker/runc-1.1.15
sub= root= skip= last=
for arg in "$@"; do
  last=$arg
  if [ -n "$skip" ]; then [ "$skip" = root ] && root=$arg; skip=; continue; fi
  [ -z "$sub" ] || continue
  case $arg in
    --root) skip=root ;;
    --log|--log-format|--criu|--rootless) skip=1 ;;
    -*) ;;
    *) sub=$arg ;;
  esac
done
[ "$sub" = start ] || exec "$runc" "$@"
"$runc" "$@" || exit
pid=$("$runc" ${root:+--root "$root"} state "$last" 2>/dev/null | sed -n 's/^ *"pid": *\([0-9]*\).*/\1/p')
[ -n "$pid" ] || exit 0
# Until it execs the container's process, runc's init is named runc:[2:INIT] (its comm, readable without ptrace).
for _ in $(seq 200); do case $(cat "/proc/$pid/comm" 2>/dev/null) in runc:*) sleep 0.05 ;; *) exit 0 ;; esac; done
exit 0
WRAPPER
)
  if [ "$(cat /etc/docker/daemon.json 2>/dev/null)" != "$want" ] || [ "$(cat "$dir/runc" 2>/dev/null)" != "$wrapper" ] || [ ! -x "$runc" ] \
    || [ "$(cat "$socket_conf" 2>/dev/null)" != "$socket_unit" ] || ! command -v docker >/dev/null || ! docker buildx version >/dev/null 2>&1; then
    echo '== setting up Docker on this sprite'
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-buildx >/dev/null 2>&1 \
      || { sudo apt-get update -qq >/dev/null 2>&1 && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-buildx >/dev/null 2>&1; } \
      || { echo '== apt could not install Docker'; return 1; }
    case $(uname -m) in
      x86_64) sum=d218e1f8be4dcb1f288dea754faee342375a36f695eac5ab37fc8b7270a78763 arch=amd64 ;;
      aarch64) sum=c680f8c470ffb228944ca80e1a4dbb6768b3ad97057350852e128847f9dd10bc arch=arm64 ;;
      *) echo "== no runc 1.1.15 for $(uname -m)"; return 1 ;;
    esac
    echo "$sum  $runc" | sha256sum -c --quiet >/dev/null 2>&1 \
      || { sudo mkdir -p "$dir" && sudo curl -fsSL -o "$runc.new" "https://github.com/opencontainers/runc/releases/download/v1.1.15/runc.$arch" \
        && echo "$sum  $runc.new" | sha256sum -c --quiet && sudo chmod 755 "$runc.new" && sudo mv "$runc.new" "$runc"; } \
      || { echo '== could not install runc 1.1.15'; sudo rm -f "$runc.new"; return 1; }
    printf '%s\n' "$wrapper" | sudo tee "$dir/runc" >/dev/null && sudo chmod 755 "$dir/runc" || return 1
    sudo mkdir -p /etc/docker && printf '%s\n' "$want" | sudo tee /etc/docker/daemon.json >/dev/null || return 1
    sudo mkdir -p "${socket_conf%/*}" && printf '%s\n' "$socket_unit" | sudo tee "$socket_conf" >/dev/null || return 1
    sudo systemctl daemon-reload || return 1
    sudo systemctl restart docker.socket docker.service
  fi
  # Restart the daemon if its image store is missing.
  if [ ! -d "$docker_root/overlay2" ] && timeout -k 2 10 docker info >/dev/null 2>&1; then
    echo "== $docker_root is gone; restarting Docker to recreate it"
    sudo systemctl restart docker
  fi
  for i in $(seq 60); do timeout -k 2 10 docker info >/dev/null 2>&1 && break; [ "$i" != 10 ] || sudo systemctl start docker; sleep 1; done
  timeout -k 2 10 docker info >/dev/null 2>&1 \
    || { echo '== Docker is not running (sudo journalctl -u docker)'; return 1; }
  [ "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)" = "$docker_root" ] \
    || { echo "== Docker's data-root is not $docker_root (sudo journalctl -u docker)"; return 1; }
  # Remove containers left by an interrupted attempt before starting Postgres.
  docker_prune
  if [ "$(docker_free_kb)" -lt "$docker_min_free_kb" ]; then
    echo "== $(( $(docker_free_kb) / 1024 )) MiB free on $(dirname "$docker_root"); pruning every image and the build cache"
    timeout -k 2 600 docker system prune -af --volumes >/dev/null 2>&1 || true
    timeout -k 2 300 docker builder prune -af >/dev/null 2>&1 || true
  fi
  [ "$(docker_free_kb)" -ge "$docker_min_free_kb" ] \
    || { echo "== only $(( $(docker_free_kb) / 1024 )) MiB free on $(dirname "$docker_root") after a full prune (need $(( docker_min_free_kb / 1024 )) MiB): clear it before running here"; return 1; }
}

# One fresh Postgres per run, as CI runs it (.github/actions/test-postgres): postgres:16-alpine, a tmpfs data directory
# (the sprite's disks are slow to sync; it halved camel-bots' full run and removed its load flakes), durability off,
# 1000 connections. Host networking on a fixed port; readiness over TCP, as `docker exec` into it would fail (its server
# runs as uid 70). On CI a connection reaches the container through Docker's bridge and so needs the password; here it
# comes from 127.0.0.1, which the image's initdb would trust, and a test of a wrong password then passed it
# (agent-runtime's tests/db.test.ts, rotating credentials). So TCP connections need the password here too.
pg_up() {
  docker image inspect postgres:16-alpine >/dev/null 2>&1 || timeout -k 2 300 docker pull -q postgres:16-alpine >/dev/null || return 1
  [ "$warm" = 0 ] || return 0  # Cache the image. Forks inherit disks, not processes.
  docker run -d --name sprite-test-pg --network host --tmpfs /var/lib/postgresql/data \
    -e POSTGRES_PASSWORD=test -e POSTGRES_DB=postgres -e PGPORT="$pg_port" -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
    postgres:16-alpine -p "$pg_port" -c max_connections=1000 -c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null \
    || { echo '== the Postgres container did not start'; return 1; }
  for _ in $(seq 120); do timeout -k 2 5 bash -c "exec 3<>/dev/tcp/127.0.0.1/$pg_port" 2>/dev/null && return 0; sleep 0.5; done
  echo "== Postgres is not accepting connections on $pg_port"; docker logs --tail 20 sprite-test-pg 2>&1 | tail -5; return 1
}

prepare() {
  if [ "$(cat ~/.setup-core 2>/dev/null)" != "core-2 $apt" ] || [ ! -x ~/.node24/bin/node ]; then
    # Calling setup in a conditional would suppress its set -e.
    setup
    [ "$?" = 0 ] || return 1
  fi
  # The base image's ~/.bashrc binds keys even when not interactive, so every `bash -l` warns on stderr (and tests that
  # read a login shell's stderr fail): bind only in interactive shells.
  sed -i "s/^bind '/[[ \$- == *i* ]] \&\& bind '/" ~/.bashrc
  docker_up || return 1
  pg_up || return 1
  # npm ci in every directory that has its own package-lock.json (the root and each workspace with its own, e.g.
  # backends/workers), whenever that lockfile or Node changed: a stale workspace node_modules otherwise survives a
  # lockfile change there (the root lockfile alone said nothing about it). One mark per directory.
  local lockfile dir key mark
  while IFS= read -r lockfile; do
    dir=$(dirname "$lockfile"); key=$(printf '%s' "$dir" | tr -c 'A-Za-z0-9' '_')
    mark="$(sha256sum "$lockfile" | cut -d' ' -f1) $(node -v)"
    [ "$(cat ~/.lock-"$key" 2>/dev/null)" = "$mark" ] && continue
    echo "== npm ci in $dir ($lockfile or Node changed)"
    (cd "$dir" && npm ci --silent --no-audit --no-fund) && sync && echo "$mark" > ~/.lock-"$key" || return 1
  done < <(find . -name package-lock.json -not -path '*/node_modules/*' | sort)
  # In a subshell, so a cd or a variable there does not leak into the command.
  ( repo_prepare ) || { echo "== the repo's prepare step failed"; return 1; }
}
prepare
[ "$?" = 0 ] || { echo '== preparing the sprite failed'; finish 1; }
cd "$checkout"; echo "== $*"
# timeout runs the command in a process group of its own, so a stop reaches it through the trap above.
log_start=$(stat -c %s ~/runs/$id.log)
timeout "${hours}h" "$@" & cmd=$!
wait "$cmd"; code=$?
# A test run that ran nothing is not green: when the command's output has node:test summaries (TAP "# pass N", spec
# "ℹ pass N") and they add up to no passed and no failed test, the run fails. A command without them is left alone.
if [ "$code" = 0 ]; then
  ran=$(tail -c +$(( log_start + 1 )) ~/runs/$id.log | awk '
    /^(\[[0-9]+\/[0-9]+\] )?(# |ℹ )(pass|fail) [0-9]+[[:space:]]*$/ { seen = 1; n += $NF }
    END { print seen ? n : "-" }')
  [ "$ran" != 0 ] || { echo "== the command reported test summaries with 0 tests passed or failed: nothing ran, so this run fails"; code=1; }
fi
finish $code
EOF

# limit <seconds> <command...>: the command, ended by SIGALRM after <seconds>.
limit() { perl -e 'alarm shift; exec @ARGV or die' "$@"; }

case ${1:-} in
-h|--help) usage; exit 0 ;;
--grow) echo '== --grow is obsolete. Jobs fork on demand. Use --warm to refresh the golden sprite.' >&2; exit 2 ;;
esac
[[ -z ${SPRITE_NAME:-} ]] || { echo '== SPRITE_NAME is unsupported. Each job forks its own sprite.' >&2; exit 2; }
command -v python3 >/dev/null || { echo '== install Python 3.8+ for sprite-test' >&2; exit 2; }

# Leave authentication to flyctl. The proxy runs in a separate shell, so pass paths and the org through its environment.
FLY_BIN=${FLY_BIN:-$(command -v fly || command -v flyctl || echo "$HOME/.fly/bin/fly")}
command -v "$FLY_BIN" >/dev/null || { echo '== install flyctl >= 0.5.34 or set FLY_BIN to its executable' >&2; exit 2; }
export FLY_BIN SPRITE_ORG=$org
proxy='"$FLY_BIN" sprites proxy -o "$SPRITE_ORG" -s %h --ssh'
ssh_cmd="ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o BatchMode=yes -o 'ProxyCommand=$proxy'"
list_sprites() { "$FLY_BIN" sprites list -o "$org" 2>/dev/null; }

# Sprites 2 accepts 128 argv entries of up to 8192 bytes each. Send the script and all arguments as NUL-terminated
# fields on stdin. Read the entire request before running anything, so a dropped stream can't start a partial job.
sprite_bash() {
  local secs=$1 name=$2 body=$3 label=$4
  shift 4
  printf '%s\0' "$body" "$@" | limit "$secs" "$FLY_BIN" sprites exec -o "$org" -s "$name" --stdin -- bash -c '
    fields=()
    for ((i=0; i<=$1; i++)); do
      IFS= read -r -d "" field || { echo "incomplete sprite-test input" >&2; exit 1; }
      fields+=("$field")
    done
    set -- "${fields[@]:1}"
    source <(printf "%s\n" "${fields[0]}")
  ' "$label" "$#"
}
remote() { local name=$1 secs=$2; shift 2; sprite_bash "$secs" "$name" "$REMOTE" remote "$sprite_dir" "$@"; }
control() { python3 "$helper" "$sprite_golden" "$@"; }

# flyctl renders the API's Retry-After header as "Try again in Ns."
# Preserve the existing retry intervals for ordinary transport errors.
retry_pause() {
  local delay=$1 hint='([Tt]ry again in |[Rr]etry-[Aa]fter: *)([0-9]+)'
  if [[ $2 =~ $hint ]]; then delay=${BASH_REMATCH[2]}; fi
  sleep "$delay"
}

# Perishable (-p): a kept path does not stop rsync --delete from removing a directory the tree no longer has ("cannot
# delete non-empty directory: backends/image-streaming", a node_modules kept inside a removed workspace).
rsync_keep=(); for k in ${sprite_keep:-node_modules/}; do rsync_keep+=("--filter=-p $k"); done

case ${1:-} in
--status|--stats)
  (( $# == 1 )) || { echo "== $1 takes no arguments" >&2; exit 2; }
  control "${1#--}"; exit ;;
--reap)
  days=${2:-${SPRITE_REAP_DAYS:-0}}
  [[ $# -le 2 && $days =~ ^[0-9]+$ ]] || { echo '== --reap takes a nonnegative number of days' >&2; exit 2; }
  control reap "$days"; exit ;;
--fetch)
  name=${2:-}; from=${3:-}; to=${4:-}
  [[ $# -le 4 && $name =~ ^[a-z0-9-]+$ && -n $from ]] && grep -Fxq -- "$name" <<<"$(list_sprites)" || {
    echo "== --fetch needs an exact sprite name and a path, e.g. --fetch NAME runs/<id>.log ./run.log" >&2; exit 2; }
  [[ -n $to ]] || to=./$(basename "${from%/}")
  # Use the same rsync transport for a single log or a whole directory.
  limit 600 rsync -az --timeout=20 -e "$ssh_cmd" "sprite@$name:${from#\~/}" "$to" || {
    echo "== could not fetch $name:$from (a path must be relative to the sprite's home: ~/runs/...)" >&2; exit 1; }
  echo "== fetched $name:$from to $to"; exit 0 ;;
esac

warm=0; keep=0; dirty=0; command_shards=; artifacts=; artifact_output=
while [[ ${1:-} == --* ]]; do
  case $1 in
    --keep) keep=1 ;;
    --warm|--refresh) warm=1 ;;
    --shards=*) command_shards=${1#*=}; command_shards=${command_shards:-0} ;;
    --artifacts=*) artifacts=${1#*=} ;;
    --output=*) artifact_output=${1#*=} ;;
    --dirty) dirty=1 ;;
    --targeted)
      shift
      (( $# )) || { echo 'usage: scripts/sprite-test --targeted tests/a.test.ts [tests/b.test.ts ...]' >&2; exit 2; }
      set -- HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test "$@"
      break ;;
    *) if declare -F sprite_option >/dev/null && sprite_option "$1"; then :; else echo "Unknown sprite-test option: $1 (scripts/sprite-test --help)" >&2; exit 2; fi ;;
  esac
  shift
done
if [[ -n $command_shards && ! $command_shards =~ ^[1-9][0-9]*$ ]]; then
  echo "--shards must be a positive number" >&2; exit 2
fi
if (( warm )) && { (( keep || dirty || $# > 1 )) || [[ -n $command_shards$artifacts$artifact_output ]]; }; then
  echo '== --warm/--refresh takes only a trusted committed ref' >&2; exit 2
fi
if [[ -n $artifacts ]]; then
  [[ $artifacts != /* && $artifacts != *..* && $artifacts =~ ^[a-zA-Z0-9_./-]+$ && -n $artifact_output ]] || { echo '--artifacts needs a safe relative directory and --output' >&2; exit 2; }
  mkdir -p "$artifact_output"; artifact_output=$(cd "$artifact_output" && pwd)
fi
ref=${1:-HEAD}; shift || true

# --dirty's deny-list: secrets never leave the laptop, whether or not .gitignore covers them. Matched on the file's name.
dirty_denied() {
  local base=${1##*/}
  case $base in *.example|*.sample|*.template) return 1 ;; esac  # committed templates, by convention without secrets
  case $base in
    .env|.env.*|*.env|.dev.vars|.dev.vars.*|*.pem|*.key|*.p12|*.pfx|*.tfvars|*.tfvars.json|credentials|credentials.json|credentials.yml|credentials.yaml|credentials.toml|credentials.ini|credentials.csv|*.credentials|*.credentials.json|*-credentials.json|.netrc|.npmrc|.pypirc) return 0 ;;
    id_*.*) [[ $base == *.pub ]] && return 0; return 1 ;;  # an SSH key's public half too; id_util.ts is code
    id_*) return 0 ;;                          # id_rsa, id_ed25519, ...: no extension
  esac
  return 1
}
if (( dirty )); then
  # The working tree as it is, without committing it or touching the real index: a temporary index takes the working tree
  # (`git add -A`, so new files come too and .gitignore still applies), and `commit-tree` writes one commit and no ref.
  # A changed path the deny-list names keeps its committed version (or stays out, if it is new), and is listed.
  index=$(mktemp -u "${TMPDIR:-/tmp}/sprite-test-index.XXXXXX"); rm -f "$index"
  base=$(git rev-parse "$ref^{commit}")
  GIT_INDEX_FILE=$index git read-tree "$base"; GIT_INDEX_FILE=$index git add -A || { rm -f "$index"; exit 1; }
  skipped=()
  while IFS= read -r -d '' path; do
    dirty_denied "$path" || continue
    skipped+=("$path")
    if git cat-file -e "$base:$path" 2>/dev/null; then GIT_INDEX_FILE=$index git reset -q "$base" -- "$path"
    else GIT_INDEX_FILE=$index git rm -q --cached -- "$path"; fi
  done < <(GIT_INDEX_FILE=$index git diff --cached --name-only -z "$base")
  tree=$(GIT_INDEX_FILE=$index git write-tree); rm -f "$index"
  (( ! ${#skipped[@]} )) || { echo "== --dirty: kept these off the sprite (secrets deny-list; they run as committed, or not at all):" >&2; printf '     %s\n' "${skipped[@]}" >&2; }
  if [[ $tree = $(git rev-parse "$base^{tree}") ]]; then
    echo "== --dirty: nothing differs from $ref, so that is what runs" >&2; sha=$base
  else
    ident=(); [[ -n $(git config user.name || true) ]] || ident+=(-c user.name=sprite-test); [[ -n $(git config user.email || true) ]] || ident+=(-c user.email=sprite-test@localhost)
    sha=$(git "${ident[@]}" commit-tree "$tree" -p "$base" -m "dry: working tree at $(date -u +%Y-%m-%dT%H:%M:%SZ)")
  fi
else
  sha=$(git rev-parse --verify "$ref^{commit}")
fi
build=-; [[ -z ${sprite_build_path:-} ]] || build=$(git rev-parse "$sha:$sprite_build_path")
nonce() { od -An -N12 -tx1 /dev/urandom | tr -d ' \n'; }
run=$(date +%Y%m%d-%H%M%S)-$(nonce)
shards=${SPRITE_SHARDS:-$sprite_shards}
[[ $shards =~ ^[1-9][0-9]*$ ]] || { echo "SPRITE_SHARDS must be a positive number" >&2; exit 2; }
if (( warm )); then slots=1
elif [[ -n $command_shards ]]; then slots=$command_shards
elif [[ $# -eq 0 && $shards -gt 1 ]]; then slots=$shards
else slots=1; fi
args=("$@")
job_for() { # <slot> <id>: the job script, base64
  local cmd arg expanded=()
  if (( warm )); then cmd=true
  elif (( ${#args[@]} )); then
    for arg in "${args[@]}"; do arg=${arg//\{shard\}/$1}; arg=${arg//\{shards\}/$slots}; expanded+=("$arg"); done
    cmd=$(printf '%q ' "${expanded[@]}")
  else cmd=$(sprite_default_job "$1" "$slots"); fi
  {
    printf 'id=%q warm=%q build=%q hours=%q max_age=%q artifacts=%q apt=%q pg_env=%q pg_port=%q\n' \
      "$2" "$warm" "$build" "${SPRITE_RUN_HOURS:-2}" "$max_age" "$artifacts" "${sprite_apt:-}" "$sprite_pg_env" "$pg_port"
    [[ -z ${sprite_sha_env:-} ]] || printf 'export %s=%q\n' "$sprite_sha_env" "$sha"
    printf 'repo_prepare() {\n%s\ntrue\n}\nset -- %s\n%s\n' "${sprite_prepare:-true}" "$cmd" "$JOB"
  } | base64 | tr -d '\n'
}

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
# Every sprite gets the tree from here, or checks its own against it (a fraction of a second to write).
tree=$tmp/tree; mkdir "$tree"; git archive "$sha" | tar x -C "$tree"
! declare -F sprite_tree >/dev/null || sprite_tree "$tree"

if (( warm )); then
  control prepare
else
  checkpoint=$(control resolve)
  [[ $checkpoint =~ ^v[0-9]+$ ]] || { echo "== invalid checkpoint" >&2; exit 1; }
fi

worker() {
  local t0=$SECONDS t1 how out attempt=0 try
  while :; do
    attempt=$(( attempt + 1 )); id=$run-$(( k + 1 )); (( attempt == 1 )) || id+=-$attempt; t1=$SECONDS
    # Sprites' API answers 429 when many execs start at once: a failed sync or start is tried again, after a pause.
    # A sync now and then stalls before ssh is up, where rsync's --timeout doesn't reach: each try gets 2 minutes.
    how=
    for try in 1 2 3; do
      if limit 120 rsync -az --delete --stats --timeout=20 "${rsync_keep[@]}" -e "$ssh_cmd" "$tree/" "sprite@$name:$sprite_dir/" > "$tmp/rsync.$k" 2>&1; then
        how=rsync; ! grep -q 'transferred file size: 0 B' "$tmp/rsync.$k" || how="in sync (checked by rsync)"; break
      fi
      grep -v 'bind: warning' "$tmp/rsync.$k" | tail -2 || true
      (( try == 3 )) || retry_pause $(( try * 10 )) "$(< "$tmp/rsync.$k")"
    done
    if [[ -z $how ]]; then
      echo "== rsync to $name failed; sending the tree as a tar stream instead"
      # shellcheck disable=SC2086
      if remote "$name" 120 clean ${sprite_keep:-node_modules/} && tar czf - -C "$tree" . | limit 600 "$FLY_BIN" sprites exec -o "$org" -s "$name" --stdin -- sh -c "cd ~/$sprite_dir && tar xzf -"; then how=tar
      else echo "== could not send the tree to $name"; return 1; fi
    fi
    local job
    job=$(job_for $(( k + 1 )) "$id")
    starting=1
    for try in 1 2 3; do
      out=$(remote "$name" 60 start "$id" "$job" 2>&1) && break
      if (( try == 3 )); then echo "== could not start the job on $name: $out"; return 1; fi
      retry_pause $(( try * 10 )) "$out"
    done
    echo "== sprite-test $(git log --oneline -1 "$sha" | cut -c1-80) on $name ($id): $how, started in $(( SECONDS - t1 ))s"
    # Long polls: each waits on the sprite up to 50 s for new output or the end. A failed poll is only a blip, the job
    # carries on and the next poll reads from the same offset. After SPRITE_LOST_MINUTES with no answer, report lost contact.
    local chunk=$tmp/chunk.$k offset=0 answered=$SECONDS status=- size
    while :; do
      if remote "$name" 90 poll "$id" "$offset" 50 > "$chunk" 2>"$tmp/poll.$k"; then
        answered=$SECONDS; IFS= read -r status < "$chunk" || status=-
        size=$(( $(wc -c < "$chunk") - ${#status} - 1 )); (( size > 0 )) || size=0
        tail -n +2 "$chunk"; offset=$(( offset + size ))
        (( size >= 1000000 )) && continue
        [[ $status = - ]] || break
      elif (( SECONDS - answered >= lost_s )); then
        echo "== lost contact with $name ($id)"; return 69
      else retry_pause 5 "$(< "$tmp/poll.$k")"; fi
    done
    starting=0
    [[ $status = dead ]] || break
    # A restart may lose the last writes. Re-sync before retrying on our fork.
    echo "== the job died without an exit status: the sprite restarted under it"
    (( attempt <= ${SPRITE_RETRIES:-1} )) || { status=137; break; }
    echo "== running it again on $name (retry $attempt of ${SPRITE_RETRIES:-1})"
  done
  [[ $status =~ ^[0-9]+$ ]] || { echo "== invalid job status from $name" >&2; return 1; }
  if [[ -n $artifacts && $status != 69 ]]; then
    mkdir -p "$artifact_output/shard-$(( k + 1 ))"
    local copied=
    for try in 1 2 3; do
      if limit 120 rsync -a --timeout=20 -e "$ssh_cmd" "sprite@$name:runs/$id.artifacts.tar.gz" "$tmp/artifacts.$k.tar.gz"; then copied=1; break; fi
      (( try == 3 )) || sleep $(( try * 2 ))
    done
    if [[ -n $copied ]] && tar xzf "$tmp/artifacts.$k.tar.gz" -C "$artifact_output/shard-$(( k + 1 ))"; then
      echo "== collected artifacts from $name into $artifact_output/shard-$(( k + 1 ))"
    else echo "== could not collect artifacts from $name"; status=1; fi
  fi
  echo "== exit $status in $(( SECONDS - t0 ))s on $name"
  if (( keep )); then echo "== log ~/runs/$id.log on $name"; fi
  return "$status"
}

# Each background shell owns its fork through cleanup. Preserve a command's
# failure code, but make a cleanup failure visible even after a green job.
finish_slot() {
  local code=$1
  trap - EXIT
  trap '' INT TERM HUP
  set +e
  if (( starting && (warm || keep) && code == 130 )); then
    remote "$name" 30 stop "$id" >/dev/null
  fi
  if (( warm )); then
    if (( refreshing && starting )); then
      echo "== verify the interrupted refresh on $name before removing ~/.sprite-test-refresh" >&2
    elif (( refreshing )); then
      remote "$name" 30 end "$run" || { (( code )) || code=1; }
    fi
  elif ! control finish "$name" "$owner_pid"; then
    echo "== could not clean up $name. Retry with scripts/sprite-test --reap" >&2
    (( code )) || code=1
  fi
  exit "$code"
}

run_slot() {
  set +m
  k=$1; owner_pid=${BASHPID:-$$}; starting=0; refreshing=0
  trap 'exit 130' INT TERM HUP
  if (( warm )); then
    name=$sprite_golden
    trap 'finish_slot "$?"' EXIT
    remote "$name" 60 begin "$run"
    refreshing=1
  else
    name=${sprite_golden%-golden}-job-$(nonce)
    trap 'finish_slot "$?"' EXIT
    echo "== forking $sprite_golden $checkpoint as $name"
    control fork "$checkpoint" "$name" "$owner_pid" "$keep"
  fi
  worker
  if (( warm )); then
    remote "$name" 60 seal "$run"
    version=$(control publish "$sha")
    echo "== $name $version ready at $sha"
  fi
}

workers=()
stopping() {
  trap '' INT TERM HUP
  echo "== stopping the jobs" >&2
  for p in "${workers[@]}"; do kill -TERM -- "-$p" 2>/dev/null || true; done
  wait || true
  exit 130
}
trap stopping INT TERM HUP
# Put each slot in its own process group so cancellation interrupts a long
# poll immediately and the slot's EXIT trap can still clean up.
set -m
for (( i=0; i<slots; i++ )); do
  if (( slots == 1 )); then run_slot "$i" &
  else run_slot "$i" > >(trap '' TERM; sed -u "s/^/[$(( i + 1 ))\/$slots] /") 2>&1 & fi
  workers+=($!)
done
set +m
status=0
for p in "${workers[@]}"; do
  code=0; wait "$p" || code=$?
  if (( code && (status == 0 || status == 69) )); then status=$code; fi
done
exit "$status"
