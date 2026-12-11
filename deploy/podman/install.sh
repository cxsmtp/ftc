#!/usr/bin/env bash
# One-time installer for an Ubuntu server. Builds nothing: it pulls the signed
# image the release-image workflow publishes, and from then on podman
# auto-update follows the `stable` tag by itself.
#
#   scp deploy/podman/install.sh deploy/podman/signing.pub you@server:
#   ssh you@server 'sudo bash install.sh'
#
# Re-running is safe: it keeps the existing configuration unless RECONFIGURE=1.
# Every question can be answered in advance through the environment, e.g.
#   sudo PROXY=caddy DOMAIN=arena.example.com SMTP_HOST=smtp.example GHCR_USER=me GHCR_TOKEN=... bash install.sh
#   sudo PROXY=none BASE_URL=https://arena.example.com SMTP_HOST=smtp.example bash install.sh
#   (SMTP_HOST is optional: without it the app starts with email off until a
#   superadmin sets a mail server in Settings → Email (SMTP))
#
# Sign-in needs HTTPS: the image runs with NODE_ENV=production, so the session
# cookie is Secure and a browser never sends it back over plain http://.
#   PROXY=caddy    this script installs Caddy in front of the app. DOMAIN is a name
#                  pointing at this server (a public certificate, automatic) or its
#                  IPv4 address (Caddy's own certificate: browsers warn); HTTPS_PORT
#                  defaults to 443. BASE_URL and TRUST_PROXY=1 follow from them.
#   PROXY=none     you put your own HTTPS proxy in front; give its https:// BASE_URL.
#   AUTO_UPDATE=0  do not follow the image tag by itself. The default (1) checks
#                  daily, and every update restarts the app, which signs everyone out.
#
# What it sets up (all scoped to this one app; MZ/FTR or any other container on
# the host is left alone):
#   - image pulls refused unless signed with signing.pub (containers policy, this repository only)
#   - a dedicated system user ($APP-app) the container's app user is mapped to, so only
#     root and that user can read /srv/$APP/data (not the host's uid-1000 login user)
#   - a Quadlet unit: read-only root, no capabilities, no-new-privileges, pid/memory/cpu limits,
#     port bound to 127.0.0.1 only, SMTP password as a podman secret, health check on /readyz
#   - auto-update from the registry with automatic rollback, and a database backup
#     before every start (so before every update)
#   - with PROXY=caddy, Caddy as the HTTPS front (an existing Caddyfile is replaced
#     only with RECONFIGURE=1, after a backup copy)
set -euo pipefail

APP="${APP:-ftc}"
IMAGE_REPO="${IMAGE_REPO:-ghcr.io/cxsmtp/ftc}"
IMAGE_TAG="${IMAGE_TAG:-stable}"
BIND="${BIND:-127.0.0.1}"
HOST_PORT="${HOST_PORT:-3000}"
MEMORY="${MEMORY:-4g}"
CPUS="${CPUS:-4}"
ROOT="/srv/$APP"
ETC="/etc/$APP"
KEY_DIR=/etc/containers/keys
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PUBKEY_SRC="${PUBKEY_SRC:-$HERE/signing.pub}"
CADDYFILE=/etc/caddy/Caddyfile
CADDY_MARK="# Written by the $APP installer (deploy/podman/install.sh)."

die() { echo "install: $*" >&2; exit 1; }
ask() { # ask VAR "Question" [default] [secret]
  local var="$1" q="$2" def="${3:-}" secret="${4:-}" val
  if [ -n "${!var:-}" ]; then return; fi
  if [ -n "$secret" ]; then read -r -s -p "$q: " val </dev/tty; echo
  else read -r -p "$q${def:+ [$def]}: " val </dev/tty; fi
  printf -v "$var" '%s' "${val:-$def}"
}
CONF="$ETC/install.conf"   # the installer's own answers, no secrets: PROXY, DOMAIN, HTTPS_PORT, AUTO_UPDATE
saved() { if [ -f "$CONF" ]; then sed -n "s/^$1=//p" "$CONF" | tail -n1; fi; }
is_ipv4() { printf '%s' "$1" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'; }

[ "$(id -u)" = 0 ] || die "run as root (sudo bash install.sh)"
[ -s "$PUBKEY_SRC" ] || die "signing public key not found at $PUBKEY_SRC (copy signing.pub next to this script)"

echo "== packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq podman skopeo sqlite3 python3 curl >/dev/null
PODMAN_VERSION="$(podman version --format '{{.Client.Version}}')"
PODMAN_MAJOR="${PODMAN_VERSION%%.*}"
echo "podman $PODMAN_VERSION"
# Quadlet (the .container unit below) arrived in podman 4.4.
[ "$(printf '4.4\n%s\n' "$PODMAN_VERSION" | sort -V | head -n1)" = 4.4 ] \
  || die "podman $PODMAN_VERSION is too old: this installer needs 4.4 or later (Quadlet). Use Ubuntu 24.04 or later, or install a newer podman."
if [ "$PODMAN_MAJOR" -lt 5 ]; then
  echo "note: on podman $PODMAN_MAJOR an auto-update is rolled back only when the new container fails to START;"
  echo "      one that starts but never becomes healthy stays (podman 5 and later roll that back too)."
fi

echo "== configuration"
mkdir -p "$ETC" && chmod 700 "$ETC"
if [ ! -s "$ETC/$APP.env" ] || [ "${RECONFIGURE:-0}" = 1 ]; then
  echo "How will people reach it? Sign-in needs HTTPS."
  echo "  caddy = install Caddy here as the HTTPS front;  none = an HTTPS proxy of your own is in front"
  ask PROXY "caddy or none" "$(saved PROXY)"
  PROXY="${PROXY:-caddy}"
  case "$PROXY" in
    caddy)
      ask DOMAIN "Domain name pointing at this server (or its public IPv4 address)" "$(saved DOMAIN)"
      ask HTTPS_PORT "HTTPS port" "$(saved HTTPS_PORT)"
      HTTPS_PORT="${HTTPS_PORT:-443}"
      [ -n "$DOMAIN" ] || die "DOMAIN is required with PROXY=caddy"
      printf '%s' "$DOMAIN" | grep -Eq '^[A-Za-z0-9.-]+$' \
        || die "DOMAIN must be a host name or an IPv4 address, without https:// or a port (got: $DOMAIN)"
      printf '%s' "$HTTPS_PORT" | grep -Eq '^[0-9]+$' || die "HTTPS_PORT must be a number (got: $HTTPS_PORT)"
      BASE_URL="https://$DOMAIN"
      [ "$HTTPS_PORT" = 443 ] || BASE_URL="$BASE_URL:$HTTPS_PORT"
      TRUST_PROXY=1   # Caddy is the one hop in front, and it sets X-Forwarded-Proto
      ;;
    none)
      ask BASE_URL "Public https:// URL of your proxy (e.g. https://arena.example.com)"
      ask TRUST_PROXY "Reverse proxies in front of the app (0 if none)" 1
      ;;
    *) die "PROXY must be caddy or none (got: $PROXY)" ;;
  esac
  BASE_URL="${BASE_URL%/}"
  case "$BASE_URL" in
    https://*)
      [ "$TRUST_PROXY" != 0 ] || die "BASE_URL is https:// but TRUST_PROXY is 0: the app refuses to start that way (it would ignore the proxy's X-Forwarded-Proto and every sign-in would fail). Set TRUST_PROXY to the number of proxies in front (usually 1)."
      ;;
    http://*)
      echo "install: BASE_URL $BASE_URL is plain http://. The image runs with NODE_ENV=production, so the session" >&2
      echo "         cookie is Secure and browsers do not send it back over http: NOBODY CAN SIGN IN (except a" >&2
      echo "         browser reaching it as http://localhost, e.g. through an SSH tunnel). Use PROXY=caddy or your own HTTPS proxy." >&2
      [ "${ALLOW_HTTP:-0}" = 1 ] || die "refusing an http:// BASE_URL (ALLOW_HTTP=1 installs it anyway)"
      ;;
    *) die "BASE_URL must start with https:// (got: ${BASE_URL:-nothing})" ;;
  esac
  echo "The mail relay is optional: without one the app starts with email off (nothing is sent) until a"
  echo "superadmin sets one in Settings → Email (SMTP), which can also replace these settings later."
  ask SMTP_HOST  "SMTP host (empty for none: email off)"
  if [ -n "$SMTP_HOST" ]; then
    ask SMTP_PORT  "SMTP port" 587
    ask SMTP_USER  "SMTP user (empty for none)"
    ask EMAIL_FROM "Sender address" "no-reply@$(printf '%s' "$BASE_URL" | sed -E 's#^[a-z]+://##; s#[:/].*##')"
  else
    echo "install: no SMTP host: the app starts with email OFF. Set a mail server in Settings → Email (SMTP)." >&2
    SMTP_USER=""; EMAIL_FROM=""
  fi
  FROM_DOMAIN="${EMAIL_FROM##*@}"
  if [ -n "$EMAIL_FROM" ] && { is_ipv4 "$FROM_DOMAIN" || printf '%s' "$FROM_DOMAIN" | grep -Eqi '(^|\.)amazonaws\.com$'; }; then
    echo "warning: the sender address $EMAIL_FROM is on $FROM_DOMAIN, which cannot have SPF or DKIM for your relay:" >&2
    echo "         receiving servers will reject or junk its mail. Use an address on a domain your relay sends for" >&2
    echo "         (re-run with RECONFIGURE=1 EMAIL_FROM=..., or change it in Settings → Email (SMTP))." >&2
  fi
  umask 077
  {
    echo "BASE_URL=$BASE_URL"
    if [ -n "$SMTP_HOST" ]; then
      echo "SMTP_HOST=$SMTP_HOST"
      echo "SMTP_PORT=$SMTP_PORT"
      if [ -n "$SMTP_USER" ]; then echo "SMTP_USER=$SMTP_USER"; fi
      echo "EMAIL_FROM=$EMAIL_FROM"
    fi
    if [ "$TRUST_PROXY" != 0 ]; then echo "TRUST_PROXY=$TRUST_PROXY"; fi
    # The superadmin password is read from DATA_DIR/.superadmin-password, never printed to the journal.
    echo "SUPERADMIN_PASSWORD_QUIET=1"
  } > "$ETC/$APP.env"
  {
    echo "PROXY=$PROXY"
    if [ "$PROXY" = caddy ]; then echo "DOMAIN=$DOMAIN"; echo "HTTPS_PORT=$HTTPS_PORT"; fi
  } > "$CONF"
  umask 022
  if [ -n "$SMTP_USER" ]; then
    ask SMTP_PASS "SMTP password" "" secret
    printf '%s' "$SMTP_PASS" | podman secret create --replace "$APP-smtp-pass" - >/dev/null
  elif podman secret exists "$APP-smtp-pass" 2>/dev/null; then
    # No SMTP user any more: never keep handing the old password to the app.
    podman secret rm "$APP-smtp-pass" >/dev/null
  fi
else
  PROXY="$(saved PROXY)"; PROXY="${PROXY:-none}"   # an install from before this question had no proxy step
  DOMAIN="$(saved DOMAIN)"; HTTPS_PORT="$(saved HTTPS_PORT)"; HTTPS_PORT="${HTTPS_PORT:-443}"
  BASE_URL="$(sed -n 's/^BASE_URL=//p' "$ETC/$APP.env" | tail -n1)"
  # An install from before this setting: keep the password out of the journal from now on.
  grep -q '^SUPERADMIN_PASSWORD_QUIET=' "$ETC/$APP.env" || echo "SUPERADMIN_PASSWORD_QUIET=1" >> "$ETC/$APP.env"
  case "$BASE_URL" in
    http://*) echo "warning: BASE_URL is $BASE_URL (plain http): browsers do not send the Secure session cookie back, so nobody can sign in. Re-run with RECONFIGURE=1 PROXY=caddy (or put an HTTPS proxy in front)." >&2 ;;
  esac
fi
AUTO_UPDATE="${AUTO_UPDATE:-$(saved AUTO_UPDATE)}"; AUTO_UPDATE="${AUTO_UPDATE:-1}"
[ "$AUTO_UPDATE" = 0 ] || [ "$AUTO_UPDATE" = 1 ] || die "AUTO_UPDATE must be 0 or 1 (got: $AUTO_UPDATE)"
touch "$CONF" && chmod 600 "$CONF"
sed -i '/^AUTO_UPDATE=/d' "$CONF"
echo "AUTO_UPDATE=$AUTO_UPDATE" >> "$CONF"
HAS_SMTP_SECRET=0
podman secret exists "$APP-smtp-pass" 2>/dev/null && HAS_SMTP_SECRET=1

echo "== registry login (skip if the package is public)"
if [ ! -s "$ETC/auth.json" ] || [ "${RECONFIGURE:-0}" = 1 ]; then
  ask GHCR_USER "GitHub user for ghcr.io (empty if the image is public)"
  if [ -n "$GHCR_USER" ]; then
    ask GHCR_TOKEN "GitHub token with read:packages only" "" secret
    printf '%s' "$GHCR_TOKEN" | podman login --authfile "$ETC/auth.json" ghcr.io -u "$GHCR_USER" --password-stdin
  else
    echo '{"auths":{}}' > "$ETC/auth.json"
  fi
  chmod 600 "$ETC/auth.json"
fi

echo "== signature policy (this repository only)"
install -d -m 755 "$KEY_DIR"
install -m 644 "$PUBKEY_SRC" "$KEY_DIR/$APP.pub"
POLICY=/etc/containers/policy.json
[ -f "$POLICY" ] || echo '{"default":[{"type":"insecureAcceptAnything"}]}' > "$POLICY"
[ -f "$POLICY.before-$APP" ] || cp -a "$POLICY" "$POLICY.before-$APP"
python3 - "$POLICY" "$IMAGE_REPO" "$KEY_DIR/$APP.pub" <<'PY'
import json, os, sys
path, repo, key = sys.argv[1:]
with open(path) as f: d = json.load(f)
d.setdefault("transports", {}).setdefault("docker", {})[repo] = [{
    "type": "sigstoreSigned", "keyPath": key,
    "signedIdentity": {"type": "matchRepository"}}]
tmp = path + ".tmp"
with open(tmp, "w") as f: json.dump(d, f, indent=2); f.write("\n")
os.replace(tmp, path)
PY
install -d -m 755 /etc/containers/registries.d
printf 'docker:\n  %s:\n    use-sigstore-attachments: true\n' "$IMAGE_REPO" > "/etc/containers/registries.d/$APP.yaml"

echo "== app user (the container runs as a dedicated system user, not the host's uid 1000)"
# Inside the image the app runs as `node` (uid/gid 1000). On an Ubuntu cloud host
# uid 1000 is the login user (`ubuntu`), who would then own the data. So the
# container's ids are mapped: its 1000 to the system user $APP_USER, every other
# id (root included) into a subordinate range reserved for that user, never a
# real account. Fixed maps (not UserNS=auto), so the owner on disk never moves.
APP_USER="$APP-app"
id -u "$APP_USER" >/dev/null 2>&1 \
  || useradd --system --user-group --no-create-home --home-dir "$ROOT" --shell /usr/sbin/nologin "$APP_USER"
APP_UID="$(id -u "$APP_USER")"; APP_GID="$(id -g "$APP_USER")"
# The range already reserved for the app user wins (a RECONFIGURE=1 run rewrites
# install.conf), then the one recorded there; a first run takes a free one.
SUBID_BASE="$(sed -n "s/^$APP_USER:\([0-9]*\):.*/\1/p" /etc/subuid 2>/dev/null | head -n1)"
[ -n "$SUBID_BASE" ] || SUBID_BASE="$(saved SUBID_BASE)"
if [ -z "$SUBID_BASE" ]; then
  # The first free 65536 ids after every range /etc/subuid and /etc/subgid already hand out.
  SUBID_BASE="$(cat /etc/subuid /etc/subgid 2>/dev/null | awk -F: 'NF>=3 { e=$2+$3; if (e>m) m=e } END { m=(m<200000?200000:m); print m }')"
fi
for f in /etc/subuid /etc/subgid; do
  touch "$f"
  grep -q "^$APP_USER:" "$f" || echo "$APP_USER:$SUBID_BASE:65536" >> "$f"
done
sed -i '/^SUBID_BASE=/d' "$CONF" && echo "SUBID_BASE=$SUBID_BASE" >> "$CONF"
IDMAP=""
for k in uid gid; do
  host_app="$APP_UID"; [ "$k" = gid ] && host_app="$APP_GID"
  IDMAP="$IDMAP --${k}map=0:$SUBID_BASE:1000 --${k}map=1000:$host_app:1 --${k}map=1001:$((SUBID_BASE + 1001)):64535"
done

echo "== data folders"
# Owner-only, re-owned on every run (an install from before the app user had them as 1000:1000).
install -d -m 700 -o "$APP_UID" -g "$APP_GID" "$ROOT/data" "$ROOT/uploads"
chown -R "$APP_UID:$APP_GID" "$ROOT/data" "$ROOT/uploads"
chmod 700 "$ROOT/data" "$ROOT/uploads"
# The app reads its backups (Settings → About & health: how many, when the newest
# finished): mounted read-only below, so the folder and each backup are the app
# user's group's to list, never to write.
install -d -m 750 -g "$APP_GID" "$ROOT/backups"
chgrp "$APP_GID" "$ROOT/backups" && chmod 750 "$ROOT/backups"
# Backups an earlier install wrote: the same group, read-only.
find "$ROOT/backups" -mindepth 1 -maxdepth 1 -type d -exec chgrp "$APP_GID" {} + -exec chmod 750 {} +

echo "== backup script"
cat > "/usr/local/sbin/$APP-backup" <<EOF
#!/bin/bash
# Consistent copy of the database and the files a restore needs. Runs before
# every start of the app (so before every update). Prunes by AGE: backups older
# than \${KEEP_DAYS:-14} days go, but the newest \${KEEP_MIN:-7} always stay, so a
# restart loop (a backup per start) cannot rotate the last good days out.
set -eu
D=$ROOT/data; B=$ROOT/backups; KEEP_DAYS=\${KEEP_DAYS:-14}; KEEP_MIN=\${KEEP_MIN:-7}
[ -s "\$D/hackathon.db" ] || { echo "no database yet, nothing to back up"; exit 0; }
T="\$B/\$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "\$T"; chmod 750 "\$T"; chgrp $APP_GID "\$T"
sqlite3 -init /dev/null -batch "\$D/hackathon.db" ".backup '\$T/hackathon.db'"
[ "\$(sqlite3 -init /dev/null -batch -noheader -list "\$T/hackathon.db" 'PRAGMA integrity_check')" = ok ] \\
  || { echo "backup failed its integrity check" >&2; exit 1; }
for f in attachments .grading-secret .unsubscribe-secret; do
  [ -e "\$D/\$f" ] && cp -a "\$D/\$f" "\$T/"
done
touch "\$T/BACKUP_COMPLETE"
# Folder names are UTC stamps, so the cutoff compares as text.
CUTOFF="\$(date -u -d "\$KEEP_DAYS days ago" +%Y%m%dT%H%M%SZ)"
n=0
for d in \$(ls -1d "\$B"/2*Z 2>/dev/null | sort -r); do
  n=\$((n+1))
  [ "\$n" -le "\$KEEP_MIN" ] && continue
  if [[ "\$(basename "\$d")" < "\$CUTOFF" ]]; then rm -rf -- "\$d"; fi
done
echo "backup written to \$T"
EOF
chmod 700 "/usr/local/sbin/$APP-backup"

echo "== container unit"
NOTIFY_LINE="# Notify=healthy needs podman 5+: on podman $PODMAN_MAJOR a rollback happens only if the new container fails to start"
[ "$PODMAN_MAJOR" -ge 5 ] && NOTIFY_LINE="Notify=healthy"
SECRET_LINE=""
[ "$HAS_SMTP_SECRET" = 1 ] && SECRET_LINE="Secret=$APP-smtp-pass,type=env,target=SMTP_PASS"
# AUTO_UPDATE=0 leaves the label off, so even a podman-auto-update.timer another
# container on this host relies on never updates this one.
AUTOUPDATE_LINE="AutoUpdate=registry"
[ "$AUTO_UPDATE" = 1 ] || AUTOUPDATE_LINE="# AutoUpdate off (installed with AUTO_UPDATE=0)"
install -d -m 755 /etc/containers/systemd
cat > "/etc/containers/systemd/$APP.container" <<EOF
[Unit]
Description=$APP
Wants=network-online.target
After=network-online.target

[Container]
Image=$IMAGE_REPO:$IMAGE_TAG
ContainerName=$APP
$AUTOUPDATE_LINE
Label=io.containers.autoupdate.authfile=$ETC/auth.json
PublishPort=$BIND:$HOST_PORT:3000
Volume=$ROOT/data:/app/data:Z
Volume=$ROOT/uploads:/app/uploads:Z
Volume=$ROOT/backups:/app/backups:ro,Z
Environment=BACKUP_DIR=/app/backups
EnvironmentFile=$ETC/$APP.env
$SECRET_LINE
ReadOnly=true
DropCapability=ALL
NoNewPrivileges=true
PodmanArgs=--pids-limit=1024 --memory=$MEMORY --cpus=$CPUS$IDMAP
HealthCmd=wget -q -O /dev/null http://127.0.0.1:3000/readyz
HealthInterval=30s
HealthTimeout=5s
HealthStartPeriod=20s
HealthRetries=3
$NOTIFY_LINE

[Service]
Environment=REGISTRY_AUTH_FILE=$ETC/auth.json
ExecStartPre=-/usr/local/sbin/$APP-backup
Restart=always
TimeoutStartSec=300
TimeoutStopSec=25

[Install]
WantedBy=multi-user.target
EOF
/usr/lib/systemd/system-generators/podman-system-generator --dryrun >/dev/null \
  || die "the generated unit did not validate (see the message above)"

CADDY_WRITTEN=0
if [ "$PROXY" = caddy ]; then
  echo "== HTTPS front (Caddy)"
  command -v caddy >/dev/null 2>&1 || apt-get install -y -qq caddy >/dev/null \
    || die "could not install Caddy from apt; add Caddy's own apt repository (caddyserver.com/docs/install) and re-run"
  UPSTREAM="$BIND"; [ "$UPSTREAM" = 0.0.0.0 ] && UPSTREAM=127.0.0.1
  SITE="https://$DOMAIN:$HTTPS_PORT"
  TLS_LINE=""
  is_ipv4 "$DOMAIN" && TLS_LINE="	tls internal   # an IP address gets no public certificate: browsers warn until Caddy's root is trusted"
  NEW_CADDYFILE="$(cat <<EOF
$CADDY_MARK
# Re-run the installer with RECONFIGURE=1 to change it.
$SITE {
$TLS_LINE
	reverse_proxy $UPSTREAM:$HOST_PORT
}
EOF
)"
  # Ours (marked), or the package's untouched default (only :80 serving /usr/share/caddy): replace it.
  # Anyone else's: only with RECONFIGURE=1, after a backup copy.
  if [ ! -s "$CADDYFILE" ] || grep -qF "$CADDY_MARK" "$CADDYFILE" \
     || ! grep -vEq '^[[:space:]]*(#.*)?$|^[[:space:]]*(:80[[:space:]]*\{|root \* /usr/share/caddy|file_server|\})[[:space:]]*$' "$CADDYFILE"; then
    OK_TO_WRITE=1
  elif [ "${RECONFIGURE:-0}" = 1 ]; then
    cp -a "$CADDYFILE" "$CADDYFILE.before-$APP.$(date -u +%Y%m%dT%H%M%SZ)"
    echo "existing $CADDYFILE backed up beside it"
    OK_TO_WRITE=1
  else
    OK_TO_WRITE=0
    echo "warning: $CADDYFILE already holds a configuration this installer did not write; it is left as it is." >&2
    echo "         Add this site to it yourself (or re-run with RECONFIGURE=1 to replace it, after a backup copy):" >&2
    printf '%s\n' "$NEW_CADDYFILE" >&2
  fi
  if [ "$OK_TO_WRITE" = 1 ]; then
    install -d -m 755 /etc/caddy
    printf '%s\n' "$NEW_CADDYFILE" > "$CADDYFILE.tmp"
    caddy validate --config "$CADDYFILE.tmp" --adapter caddyfile >/dev/null 2>&1 \
      || { caddy validate --config "$CADDYFILE.tmp" --adapter caddyfile || true; rm -f "$CADDYFILE.tmp"; die "the Caddy configuration did not validate"; }
    chmod 644 "$CADDYFILE.tmp" && mv "$CADDYFILE.tmp" "$CADDYFILE"
    CADDY_WRITTEN=1
  fi
fi

echo "== first pull (refused if the image is not signed with signing.pub)"
REGISTRY_AUTH_FILE="$ETC/auth.json" podman pull "$IMAGE_REPO:$IMAGE_TAG"

echo "== start"
systemctl daemon-reload
systemctl restart "$APP"
if [ "$AUTO_UPDATE" = 1 ]; then
  systemctl enable --now podman-auto-update.timer >/dev/null
elif systemctl is-enabled --quiet podman-auto-update.timer 2>/dev/null; then
  echo "note: podman-auto-update.timer stays enabled for the host's other containers; $APP has no AutoUpdate label, so it is not updated."
fi

for i in $(seq 1 90); do
  if curl -fsS "http://$BIND:$HOST_PORT/readyz" >/dev/null 2>&1; then break; fi
  [ "$i" = 90 ] && { journalctl -u "$APP" -n 60 --no-pager; die "the app did not become ready (its own log: $ROOT/data/logs/app-*.jsonl)"; }
  sleep 2
done

HTTPS_OK=""
if [ "$CADDY_WRITTEN" = 1 ]; then
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl restart caddy
  # Through Caddy on this host (-k: the certificate may still be on its way, or be Caddy's own).
  for i in $(seq 1 45); do
    if curl -kfsS --resolve "$DOMAIN:$HTTPS_PORT:127.0.0.1" "https://$DOMAIN:$HTTPS_PORT/readyz" >/dev/null 2>&1; then HTTPS_OK=1; break; fi
    sleep 2
  done
  if [ -n "$HTTPS_OK" ]; then echo "HTTPS front answers: $BASE_URL/readyz"
  else echo "warning: the app is up but $BASE_URL/readyz did not answer through Caddy yet; see: journalctl -u caddy -n 50" >&2; fi
fi

if [ "$AUTO_UPDATE" = 1 ]; then
  UPDATE_TEXT="Auto-update checks $IMAGE_REPO:$IMAGE_TAG daily (podman-auto-update.timer) and restarts on a new version,
after a backup. A restart SIGNS EVERYONE OUT and gives the superadmin a new password, so pause it around an event:
  pause / resume      : sudo systemctl stop podman-auto-update.timer ; sudo systemctl start podman-auto-update.timer
                        (the timer is the host's: pausing it pauses every auto-updated container here)
  last update result  : systemctl status podman-auto-update"
  if [ "$PODMAN_MAJOR" -lt 5 ]; then
    UPDATE_TEXT="$UPDATE_TEXT
On podman $PODMAN_MAJOR an update is rolled back only when the new container fails to start."
  else
    UPDATE_TEXT="$UPDATE_TEXT
A new version that fails to start or to become healthy is rolled back."
  fi
else
  UPDATE_TEXT="Auto-update is OFF (AUTO_UPDATE=0): update by hand with 'sudo podman pull $IMAGE_REPO:$IMAGE_TAG && sudo systemctl restart $APP'."
fi
if [ "$PROXY" = caddy ]; then
  FRONT="HTTPS front: Caddy (/etc/caddy/Caddyfile). Open port $HTTPS_PORT to the people who use it$(is_ipv4 "$DOMAIN" || echo ', and port 80 for the certificate')."
  is_ipv4 "$DOMAIN" && FRONT="$FRONT
  $DOMAIN is an IP address, so Caddy uses its own certificate and browsers show a warning; use a domain name for a public one."
else
  FRONT="No HTTPS front installed: your proxy must forward $BASE_URL to http://$BIND:$HOST_PORT with X-Forwarded-Proto set."
fi

cat <<EOF

Ready: $BASE_URL   (the app itself listens on http://$BIND:$HOST_PORT)
$FRONT
  superadmin password : sudo cat $ROOT/data/.superadmin-password
                        username 'superadmin'; a NEW password on every restart, the daily update included
  app logs            : sudo tail -f $ROOT/data/logs/app-\$(date -u +%Y-%m-%d).jsonl   ($ROOT/data/logs/app-*.jsonl;
                        the journal shows only start-up failures: journalctl -u $APP)
  status              : systemctl status $APP
  mail                : Settings → Email (SMTP) in the app can replace the mail settings above
  change a setting    : sudo nano $ETC/$APP.env && sudo systemctl restart $APP
  backups             : $ROOT/backups   (one before every start/update; older than 14 days pruned, the newest 7 always kept)
                        copy them off this host too
$UPDATE_TEXT
EOF
