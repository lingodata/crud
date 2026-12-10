#!/usr/bin/env sh
# Starts and stops the data source a provider's integration tests run against, with Docker and public images only
# (nothing is built). CI runs the same script (.github/workflows/mongodb.yml), so a local run starts what CI starts.
#
#   scripts/test-db.sh <provider> up   [topology]  starts it (idempotent), waits until it is ready and prints
#                                                  `<ENV_VAR>=<url>` (for `>> "$GITHUB_ENV"`)
#   scripts/test-db.sh <provider> url  [topology]  prints the connection string alone:
#                                                  export CRUD_MONGODB_URL="$(scripts/test-db.sh mongodb url)"
#   scripts/test-db.sh <provider> down [topology]  removes the container (without a topology: every topology's)
#
# Providers and topologies (the first one is the default):
#   mongodb  standalone   mongo:8 on localhost:27117 (no transactions)
#            replica-set  mongo:8 --replSet rs0 on localhost:27118, initiated as a single-node replica set
#   postgres standalone   postgres:18 on localhost:25432 (database crud, user postgres, password crud), with the login
#                         role crud_views (password crud_views, no superuser) that native SQL Views run as
#
# Containers are named crud-test-<provider>-<topology>, so topologies can run side by side and a second `up` reuses
# the running one. Data lives inside the container: `down` discards it. Status lines go to stderr.
#
# Adding a provider is one branch in `configure` below: list its topologies (default first), set env_var, image,
# container_port, host_port and url, and optionally docker_args and server_args, per topology, and define `ready` (block until the data source accepts
# connections and run any one-time setup; it must be idempotent). docs/building-a-provider.md has the walkthrough.
set -eu

usage() {
  echo "usage: scripts/test-db.sh <provider> up|down|url [topology]" >&2
  echo "providers: mongodb (standalone | replica-set), postgres (standalone)" >&2
  exit 2
}

fail() {
  echo "test-db: $*" >&2
  exit 1
}

# Runs a command once a second until it succeeds, at most 60 times (as CI did before it used this script).
wait_for() {
  for _ in $(seq 60); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  fail "gave up after 60 tries: $*"
}

# Runs a command inside the container.
in_container() {
  docker exec "$container" "$@"
}

# Sets the provider's settings for $topology (its first topology when empty).
configure() {
  docker_args=""
  server_args=""
  case "$provider" in
    mongodb)
      topologies="standalone replica-set"
      topology=${topology:-standalone}
      env_var=CRUD_MONGODB_URL
      image=mongo:8
      container_port=27017
      case "$topology" in
        standalone)
          host_port=27117
          url="mongodb://localhost:$host_port"
          ;;
        replica-set)
          host_port=27118
          # directConnection: the driver talks to this server only, never to the member host the set advertises
          # (localhost:27017, inside the container).
          url="mongodb://localhost:$host_port/?replicaSet=rs0&directConnection=true"
          server_args="--replSet rs0 --bind_ip_all"
          ;;
        *) fail "unknown mongodb topology '$topology' (standalone | replica-set)" ;;
      esac
      ready() {
        wait_for in_container mongosh --quiet --eval "db.adminCommand('ping')"
        [ "$topology" = replica-set ] || return 0
        # rs.status() throws until the set is initiated, so a second `up` leaves it alone.
        in_container mongosh --quiet --eval 'try { rs.status() } catch (e) { rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "localhost:27017" }] }) }' >/dev/null
        wait_for sh -c "[ \"\$(docker exec $container mongosh --quiet --eval 'db.hello().isWritablePrimary')\" = true ]"
      }
      ;;
    postgres)
      topologies="standalone"
      topology=${topology:-standalone}
      env_var=CRUD_POSTGRES_URL
      image=postgres:18
      container_port=5432
      case "$topology" in
        standalone) host_port=25432 ;;
        *) fail "unknown postgres topology '$topology' (standalone)" ;;
      esac
      docker_args="-e POSTGRES_PASSWORD=crud -e POSTGRES_DB=crud"
      url="postgresql://postgres:crud@localhost:$host_port/crud"
      ready() {
        # Over TCP (-h 127.0.0.1): the image's first start runs a temporary server on the Unix socket only, then
        # restarts it, so the socket alone can answer before the real server is up.
        wait_for in_container pg_isready -h 127.0.0.1 -U postgres -d crud
        # D243, D246: the login role native SQL Views run as (no superuser, row-level security applies), created only
        # when missing, so a second `up` leaves it alone. The Views tests grant it what they need per schema.
        in_container psql -h 127.0.0.1 -U postgres -d crud -v ON_ERROR_STOP=1 -q -c \
          "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'crud_views') THEN CREATE ROLE crud_views LOGIN PASSWORD 'crud_views' NOSUPERUSER NOBYPASSRLS; END IF; END \$\$" >/dev/null
      }
      ;;
    *) fail "unknown provider '$provider' (mongodb | postgres)" ;;
  esac
  container="crud-test-$provider-$topology"
}

require_docker() {
  command -v docker >/dev/null 2>&1 || fail "docker not found: install Docker (https://docs.docker.com/get-docker/)"
  docker info >/dev/null 2>&1 || fail "the Docker daemon is not running (or this user cannot reach it): start Docker and retry"
}

# The container's state: running, exited, created..., or empty when there is none.
state() {
  docker container inspect --format '{{.State.Status}}' "$container" 2>/dev/null || true
}

up() {
  case "$(state)" in
    running) echo "test-db: $container already running" >&2 ;;
    "")
      echo "test-db: starting $container ($image, localhost:$host_port)" >&2
      # shellcheck disable=SC2086 # docker_args and server_args are lists of words
      docker run -d --name "$container" -p "$host_port:$container_port" $docker_args "$image" $server_args >/dev/null \
        || fail "could not start $container (is port $host_port taken? \`docker ps\` shows what holds it)"
      ;;
    *)
      echo "test-db: restarting $container" >&2
      docker start "$container" >/dev/null
      ;;
  esac
  ready
  echo "test-db: $container ready" >&2
  echo "$env_var=$url"
}

down() {
  if [ -n "$(state)" ]; then
    docker rm -f "$container" >/dev/null
    echo "test-db: removed $container" >&2
  fi
}

[ $# -ge 2 ] && [ $# -le 3 ] || usage
provider=$1
command=$2
topology=${3:-}

case "$command" in
  url)
    configure
    echo "$url"
    ;;
  up)
    configure
    require_docker
    up
    ;;
  down)
    configure
    require_docker
    for topology in ${3:-$topologies}; do
      configure
      down
    done
    ;;
  *) usage ;;
esac
