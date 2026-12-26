#!/bin/sh
# Healthcheck for the local broker. It also makes sure the broker's users exist.
#
# rabbitmq.conf loads definitions.json at boot. When it does, RabbitMQ skips creating its
# default user, so RABBITMQ_DEFAULT_USER/PASS would be ignored on a fresh volume. This script
# creates, or brings up to date:
#   - the administrator, from ATLAS_RABBITMQ_USER/PASSWORD: operators and tests, never a service;
#   - one user per service with the permissions in service-users.txt (ADR-039), from
#     RABBITMQ_PASSWORD_<SERVICE>.
# Passwords go in on stdin, so they never show up in the process list. Once everything is in place
# it leaves a marker in the container and from then on only checks connectivity. The marker is a
# hash of the settings, so a new container or a changed setting runs it again.
set -eu

user="${ATLAS_RABBITMQ_USER:?ATLAS_RABBITMQ_USER is not set}"
pass="${ATLAS_RABBITMQ_PASSWORD:?ATLAS_RABBITMQ_PASSWORD is not set}"
table="${ATLAS_RABBITMQ_SERVICE_USERS:-/etc/rabbitmq/atlas-service-users.txt}"
marker=/tmp/atlas-users

# Until the server has written its Erlang cookie, a CLI call (running as root here) would
# create the cookie itself with the wrong owner, and the broker would then fail to boot.
[ -s /var/lib/rabbitmq/.erlang.cookie ] || exit 1

rabbitmq-diagnostics -q check_port_connectivity >/dev/null

wanted="$({ env | grep '^ATLAS_RABBITMQ_\|^RABBITMQ_PASSWORD_' | sort; cat "$table"; } | sha256sum)"
[ "$(cat "$marker" 2>/dev/null || true)" = "$wanted" ] && exit 0

ensure_password() {
  if printf '%s' "$2" | rabbitmqctl -q authenticate_user "$1" >/dev/null 2>&1; then return; fi
  if rabbitmqctl -q list_users --no-table-headers </dev/null | cut -f1 | grep -qxF "$1"; then
    printf '%s' "$2" | rabbitmqctl -q change_password "$1"
  else
    printf '%s' "$2" | rabbitmqctl -q add_user "$1"
  fi
  printf '%s' "$2" | rabbitmqctl -q authenticate_user "$1" >/dev/null
}

# The administrator last: the users of a half-finished run are completed by the next one.
grep -v '^#' "$table" | while IFS=';' read -r service configure write read; do
  [ -n "$service" ] || continue
  name="atlas_$(printf '%s' "$service" | tr '-' '_')"
  variable="RABBITMQ_PASSWORD_$(printf '%s' "$service" | tr 'a-z-' 'A-Z_')"
  eval "secret=\${$variable:?$variable is not set}"
  ensure_password "$name" "$secret"
  rabbitmqctl -q set_user_tags "$name" </dev/null
  rabbitmqctl -q set_permissions -p / "$name" "$configure" "$write" "$read" </dev/null
done

ensure_password "$user" "$pass"
rabbitmqctl -q set_user_tags "$user" administrator
rabbitmqctl -q set_permissions -p / "$user" '.*' '.*' '.*'

printf '%s' "$wanted" >"$marker"
