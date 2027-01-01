#!/usr/bin/env bash
#
# TrustPDF deploy script. Install it once as root (see below) and run:
#
#   sudo trustpdf-deploy            # pull main, install pinned packages, test, migrate, collectstatic, restart, verify
#   sudo trustpdf-deploy --no-pull  # redeploy what is already checked out
#
# Every step is checked. On the first failure the script prints what went
# wrong (including the last service log lines when relevant) and stops.
# If the site does not answer 200 after the restart, the previous commit
# is restored and the service restarted again.
#
# Python packages are installed from requirements.txt, which pins every package
# (and its dependencies) to an exact version with checksums. A deploy therefore
# installs exactly what was tested, never a newer release. To update packages,
# regenerate the file on your computer (see README, "Updating Python packages").
#
# Install on the server as a copy that only root can change:
#   sudo install -o root -g root -m 755 /home/trustpdf/project/trustpdf/deploy/trustpdf.sh /usr/local/sbin/trustpdf-deploy
#
# This script runs as root. It must therefore not be run from the repository (or
# through a link into it): the repository belongs to the app user and is replaced by
# every `git pull`, so whoever can write there, or push to GitHub, would be handed
# root on this server. The script checks this itself and says so in yellow. When the
# repository has a newer version of the script it tells you; read the difference,
# then run the install line above again.
#
# Layout (Oracle Cloud ARM server, Ubuntu 26.04, Python 3.14):
#   app user  : trustpdf
#   project   : /home/trustpdf/project
#   venv      : /home/trustpdf/project/.venv
#   repo      : /home/trustpdf/project/trustpdf          (.env lives here)
#   manage.py : /home/trustpdf/project/trustpdf/trustpdf
#   static    : STATIC_ROOT in .env, /var/www/trustpdf/static (writable by the app user)
#   service   : trustpdf (systemd, gunicorn), started by trustpdf.socket at /run/trustpdf.sock
#   nginx     : 443 only, Cloudflare Origin certificate; www.trustpdf.net runs behind Cloudflare's proxy
#
# The checks after the restart ask this server's own nginx (CHECK_VIA below), not the
# public address: that may still point at the old server, or at Cloudflare, which
# would hide a broken deploy behind its own error page. Once the public address is
# behind Cloudflare, it is checked too (only warnings: no cookies, nothing injected).

set -u

# The whole script is wrapped in a block so bash parses it completely before
# running anything. Without this, `git pull` replacing this very file mid-run
# (it lives in the repo) could make bash execute a mix of old and new lines.
{

APP_USER="trustpdf"
PROJECT_DIR="/home/${APP_USER}/project"
VENV_DIR="${PROJECT_DIR}/.venv"
REPO_DIR="${PROJECT_DIR}/trustpdf"
MANAGE_DIR="${REPO_DIR}/trustpdf"
SERVICE="trustpdf"
BRANCH="main"
SITE_URL="https://www.trustpdf.net"
SITE_HOST="www.trustpdf.net"
# The checks connect here instead of the public address. Empty: use the public address.
CHECK_VIA="127.0.0.1"
CHECK_PATHS="/ /tools/merge-pdf/ /tools/split-pdf/ /tools/compress-pdf/ /privacy/ /sitemap.xml /robots.txt /llms.txt /sw.js /static/css/custom.css /analytics/ignore/"

PULL=1
[[ "${1:-}" == "--no-pull" ]] && PULL=0

STEP=0
step() { STEP=$((STEP + 1)); printf '\n\033[1;34m[%d] %s\033[0m\n' "$STEP" "$*"; }
ok()   { printf '\033[1;32m    OK: %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m    WARN: %s\033[0m\n' "$*"; }
fail() {
  printf '\n\033[1;31mFAILED at step %d: %s\033[0m\n' "$STEP" "$*" >&2
  undo_checkout
  exit 1
}

# A deploy that stops before the restart must not leave its code behind: the running
# service would load it at the next restart or reboot, and the next deploy would take
# it for the version that worked and roll back to it.
UNDO=0            # 1 between the pull and the restart
STATIC_CHANGED=0  # 1 once collectstatic has touched the served files
undo_checkout() {
  [[ $UNDO -eq 1 ]] || return 0
  UNDO=0
  [[ "$(as_app "git rev-parse HEAD")" != "$PREVIOUS_COMMIT" ]] || [[ $STATIC_CHANGED -eq 1 ]] || return 0
  printf '\033[1;33m    Putting back the version that is running (%s) ...\033[0m\n' "$PREVIOUS_COMMIT" >&2
  if as_app "git checkout -q '$PREVIOUS_COMMIT'" && as_app "pip install --quiet --require-hashes -r '$REPO_DIR/requirements.txt'" \
    && { [[ $STATIC_CHANGED -eq 0 ]] || as_app "python manage.py collectstatic --noinput --clear -v 0"; }; then
    printf '\033[1;33m    Done. The site was not restarted and keeps running. Fix the problem, then run the deploy again.\033[0m\n' >&2
  else
    printf '\033[1;31m    That failed too. Do not restart %s before the repository is back at %s.\033[0m\n' "$SERVICE" "$PREVIOUS_COMMIT" >&2
  fi
}

# curl against this server's nginx. The Cloudflare Origin certificate is trusted by Cloudflare
# only, not by curl, so it is not verified here: the connection never leaves this machine.
local_curl() {
  if [[ -n "$CHECK_VIA" ]]; then
    curl -sS --max-time 20 --insecure --noproxy "$SITE_HOST" --resolve "${SITE_HOST}:443:${CHECK_VIA}" "$@"
  else
    curl -sS --max-time 20 "$@"
  fi
}

# Run a command as the app user, inside the venv, in the manage.py directory.
as_app() {
  sudo -u "$APP_USER" -H bash -c "set -euo pipefail; cd '$MANAGE_DIR'; source '$VENV_DIR/bin/activate'; $*"
}

service_logs() {
  echo "---- last 40 lines of 'journalctl -u $SERVICE' ----" >&2
  journalctl -u "$SERVICE" -n 40 --no-pager >&2 || true
}

health_check() {
  local path url code all_ok=1
  for path in $CHECK_PATHS; do
    url="${SITE_URL}${path}"
    code=$(local_curl -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || echo "000")
    if [[ "$code" == "200" ]]; then
      ok "$code $url"
    else
      printf '\033[1;31m    FAIL: %s %s\033[0m\n' "$code" "$url" >&2
      [[ "$code" == "403" && -n "$CHECK_VIA" ]] && printf '\033[1;31m    (nginx refused %s; if it only admits Cloudflare addresses, also allow %s)\033[0m\n' "$CHECK_VIA" "$CHECK_VIA" >&2
      all_ok=0
    fi
  done
  [[ $all_ok -eq 1 ]]
}

# The security headers the site promises. A missing one does not roll the deploy
# back (the site works), but it is printed in yellow so it cannot be overlooked.
header_check() {
  local headers csp
  headers=$(local_curl -D - -o /dev/null -H 'Accept-Encoding: gzip, br' "${SITE_URL}/" 2>/dev/null | tr -d '\r') || { warn "could not read the response headers"; return 0; }
  csp=$(grep -i '^content-security-policy:' <<<"$headers" || true)
  if [[ -z "$csp" ]]; then warn "no Content-Security-Policy header on /"
  elif grep -q "unsafe-inline" <<<"$csp"; then warn "the Content-Security-Policy of / allows 'unsafe-inline'"
  elif ! grep -q "connect-src 'self'" <<<"$csp"; then warn "connect-src is not limited to this site"
  else ok "Content-Security-Policy: scripts can talk to this site only, no inline code"; fi
  # Web workers take their policy from their own script, not from the page.
  local worker
  worker=$(local_curl "${SITE_URL}/tools/merge-pdf/" 2>/dev/null | grep -o 'data-worker-src="[^"]*"' | head -n 1 | cut -d'"' -f2) || true
  if [[ -z "$worker" ]]; then warn "could not find the worker script to check its Content-Security-Policy"
  elif local_curl -D - -o /dev/null "${SITE_URL}${worker}" 2>/dev/null | tr -d '\r' | grep -i '^content-security-policy:' | grep -q "connect-src 'self'"; then ok "the worker script carries the same policy"
  else warn "the worker script ${worker} has no Content-Security-Policy with connect-src 'self'; workers could contact other servers"; fi
  if grep -qi '^permissions-policy:' <<<"$headers"; then ok "Permissions-Policy is set"; else warn "no Permissions-Policy header on /"; fi
  if grep -qi '^strict-transport-security:' <<<"$headers"; then ok "HSTS is set"; else warn "no Strict-Transport-Security header on /"; fi
  if grep -qi '^set-cookie:' <<<"$headers"; then warn "the home page sets a cookie; it must not"; else ok "the home page sets no cookie"; fi
  # Without no-transform Cloudflare may add its own scripts to the pages (see pages/middleware.py).
  if grep -i '^cache-control:' <<<"$headers" | grep -qi 'no-transform'; then ok "Cache-Control: no-transform (Cloudflare may not change the pages)"
  else warn "no 'Cache-Control: no-transform' on /; Cloudflare could add scripts to the pages"; fi
  # no-transform also stops Cloudflare from compressing the pages, so nginx has to (gzip on).
  if grep -qi '^content-encoding:' <<<"$headers"; then ok "pages are sent compressed"
  else warn "pages are sent uncompressed; set 'gzip on;' in nginx (Cloudflare does not compress no-transform pages)"; fi
}

# The public address, once it runs through Cloudflare. Only warnings: the deploy itself is fine.
public_check() {
  local headers body
  headers=$(curl -sS -D - -o /dev/null --max-time 20 "${SITE_URL}/" 2>/dev/null | tr -d '\r') || { warn "the public address ${SITE_URL}/ does not answer"; return 0; }
  if ! grep -qi '^server: cloudflare' <<<"$headers"; then
    ok "the public address does not run through Cloudflare yet (DNS still points elsewhere); skipped"
    return 0
  fi
  body=$(curl -sS --max-time 20 "${SITE_URL}/" 2>/dev/null) || true
  if grep -qi '^set-cookie:' <<<"$headers"; then warn "through Cloudflare the home page sets a cookie ($(grep -i '^set-cookie:' <<<"$headers" | cut -d= -f1 | head -n 1)); turn off Bot Fight Mode, or mention the cookie in the Cookie Policy"
  else ok "through Cloudflare: no cookie"; fi
  if grep -Eq '/cdn-cgi/|cloudflareinsights' <<<"$body"; then warn "Cloudflare adds its own script to the pages (analytics, email obfuscation or Rocket Loader); switch it off in the Cloudflare dashboard"
  else ok "through Cloudflare: nothing added to the page"; fi
  if grep -qi '^content-security-policy:' <<<"$headers"; then ok "through Cloudflare: Content-Security-Policy arrives"
  else warn "through Cloudflare the Content-Security-Policy is missing"; fi
}

restart_and_check() {
  step "Restarting $SERVICE"
  systemctl restart "$SERVICE" || { service_logs; return 1; }
  sleep 3
  if ! systemctl is-active --quiet "$SERVICE"; then
    service_logs
    return 1
  fi
  ok "$SERVICE is active"

  step "Checking the live site"
  health_check || return 1
  header_check
  public_check
}

# ------------------------------------------------------------------ #

echo "TrustPDF deploy, $(date '+%Y-%m-%d %H:%M:%S')"

step "Preflight"
[[ $EUID -eq 0 ]] || fail "run with sudo: sudo trustpdf-deploy"
id "$APP_USER" >/dev/null 2>&1 || fail "user $APP_USER does not exist"
[[ -d "$REPO_DIR/.git" ]] || fail "$REPO_DIR is not a git repository"
[[ -x "$VENV_DIR/bin/python" ]] || fail "virtualenv not found at $VENV_DIR"
[[ -f "$REPO_DIR/.env" ]] || fail "$REPO_DIR/.env is missing (see .env.example)"
[[ -f "$MANAGE_DIR/manage.py" ]] || fail "manage.py not found in $MANAGE_DIR"
systemctl cat "$SERVICE" >/dev/null 2>&1 || fail "systemd service '$SERVICE' not found"
systemctl cat "${SERVICE}.socket" >/dev/null 2>&1 || warn "no ${SERVICE}.socket unit; gunicorn is expected to be started by socket activation at /run/${SERVICE}.sock"
command -v curl >/dev/null || fail "curl is not installed (apt install curl)"
as_app "python -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'" || fail "the virtualenv needs Python 3.10 or newer (Django 5.2)"
ok "paths, user, venv, .env and service are in place"
STATIC_ROOT=$(as_app "DJANGO_SETTINGS_MODULE=trustpdf.settings python -c 'import django; django.setup(); from django.conf import settings; print(settings.STATIC_ROOT)'") || fail "could not read STATIC_ROOT (settings do not load; check .env)"
as_app "mkdir -p '$STATIC_ROOT' && test -w '$STATIC_ROOT'" || fail "$APP_USER cannot write to STATIC_ROOT ($STATIC_ROOT); e.g. sudo install -d -o $APP_USER -g $APP_USER -m 755 $STATIC_ROOT"
ok "static files go to $STATIC_ROOT"
if ! grep -Eq '^ADMIN_PATH=.+' "$REPO_DIR/.env" || grep -Eq '^ADMIN_PATH=(admin|change-me.*)$' "$REPO_DIR/.env"; then
  printf '\033[1;33m    WARN: ADMIN_PATH is not set to a secret value in .env; the admin and analytics dashboard are at /admin/\033[0m\n'
fi

# Other users of this server have no business in the secret key, the admin path or the statistics.
for private in "$REPO_DIR/.env" "$REPO_DIR/db.sqlite3" "$REPO_DIR/db.sqlite3-wal" "$REPO_DIR/db.sqlite3-shm"; do
  [[ -e "$private" ]] || continue
  (( (8#$(stat -c %a "$private") & 8#007) != 0 )) || continue
  if as_app "chmod o-rwx '$private'" 2>/dev/null; then ok "$private was open to every user of this server; closed"
  else warn "$private is open to every user of this server. Close it:  sudo chmod o-rwx $private"; fi
done

# This file runs as root: nobody but root may be able to change it.
SELF=$(readlink -f "${BASH_SOURCE[0]}")
REPO_SCRIPT="$REPO_DIR/deploy/trustpdf.sh"
INSTALL_HINT="sudo install -o root -g root -m 755 $REPO_SCRIPT /usr/local/sbin/trustpdf-deploy   (then run: sudo trustpdf-deploy)"
self_is_root_only() {
  local path="$SELF" mode group writable
  while :; do  # the file and every folder above it: owned by root, not writable by group or others
    [[ "$(stat -c %u "$path")" == "0" ]] || return 1
    mode=$(stat -c %a "$path")
    group=$(stat -c %G "$path")
    writable=$(( 8#$mode & 8#002 ))
    # Group root, and Debian's "staff" on /usr/local (no members unless the admin adds some), count as root.
    [[ "$group" == "root" || "$group" == "staff" ]] || writable=$(( writable | (8#$mode & 8#020) ))
    # A sticky folder such as /tmp is fine: others cannot replace root's files there.
    if (( writable != 0 )) && ! { [[ -d "$path" ]] && (( (8#$mode & 8#1000) != 0 )); }; then return 1; fi
    [[ "$path" == "/" ]] && return 0
    path=$(dirname "$path")
  done
}
if self_is_root_only; then
  ok "this script can be changed by root only ($SELF)"
else
  warn "this script runs as root from $SELF, which is not root-only (the file or a folder above it belongs to another user)."
  warn "Whoever can change it, or push to the repository when it is run from there, gets root on this server. Install a root-owned copy:"
  warn "  $INSTALL_HINT"
fi

PREVIOUS_COMMIT=$(as_app "git rev-parse HEAD") || fail "could not read current commit"
ok "current commit $PREVIOUS_COMMIT"

UNDO=1
if [[ $PULL -eq 1 ]]; then
  step "Pulling latest $BRANCH from GitHub"
  as_app "git fetch --prune origin" || fail "git fetch failed (network or GitHub access?)"
  as_app "git checkout -q '$BRANCH'" || fail "could not switch to branch $BRANCH (local changes?)"
  as_app "git pull --ff-only origin '$BRANCH'" || fail "git pull failed (local commits diverged? try: git status)"
fi
NEW_COMMIT=$(as_app "git rev-parse HEAD") || fail "could not read new commit"
ok "deploying commit $NEW_COMMIT ($(as_app "git log -1 --format=%s"))"
if [[ "$SELF" != "$(readlink -f "$REPO_SCRIPT")" ]] && ! cmp -s "$SELF" "$REPO_SCRIPT"; then
  warn "the repository has a different version of this deploy script. This run uses the installed one."
  warn "  read the changes:  diff $SELF $REPO_SCRIPT"
  warn "  then install it:   $INSTALL_HINT"
fi

step "Installing the pinned Python packages (exact versions, checksums verified)"
as_app "pip install --quiet --require-hashes -r '$REPO_DIR/requirements.txt'" || fail "pip install failed: a package did not match requirements.txt (regenerate it, see README) or the network is down"
as_app "pip check" || fail "installed packages have conflicting requirements (pip check)"
as_app "python -c 'import django, whitenoise, environ, gunicorn, axes, maxminddb, requests'" || fail "a required package does not import after install"
ok "$(as_app "python -c 'import django, importlib.metadata as m; print(\"Django\", django.get_version(), \"/ WhiteNoise\", m.version(\"whitenoise\"))'")"

step "Django configuration check (manage.py check --deploy)"
as_app "python manage.py check --deploy --fail-level ERROR" || fail "Django check failed; fix .env or settings before deploying"
ok "settings load and pass the deployment checks"

step "Running the test suite"
as_app "python manage.py test --noinput -v 1" || fail "tests failed; nothing was deployed"
ok "all tests passed"

step "Applying database migrations (analytics, staff login)"
as_app "python manage.py migrate --noinput -v 1" || fail "migrate failed; check the database file and its permissions"
ok "database is up to date"

step "Analytics: GeoIP database (monthly) and events older than 13 months"
if out=$(as_app "python manage.py update_geoip --if-older 30" 2>&1); then ok "$out"; else printf '\033[1;33m    WARN (deploy continues, locations stay empty or use the old file): %s\033[0m\n' "$out"; fi
if out=$(as_app "python manage.py analytics_prune" 2>&1); then ok "$out"; else printf '\033[1;33m    WARN: %s\033[0m\n' "$out"; fi

step "Collecting static files"
STATIC_CHANGED=1
as_app "python manage.py collectstatic --noinput --clear -v 0" || fail "collectstatic failed"
[[ -f "$STATIC_ROOT/staticfiles.json" ]] || fail "static manifest not found in $STATIC_ROOT"
ok "static files collected to $STATIC_ROOT"

UNDO=0  # from here on the rollback below takes over
if restart_and_check; then
  step "Notifying search engines (IndexNow; skipped when INDEXNOW_KEY is not set)"
  if out=$(as_app "python manage.py indexnow" 2>&1); then ok "$out"; else printf '\033[1;33m    WARN (deploy is fine): %s\033[0m\n' "$out"; fi
  printf '\n\033[1;32mDeploy finished: %s is live.\033[0m\n' "$NEW_COMMIT"
  exit 0
fi

# ------------------------------------------------------------------ #
printf '\n\033[1;31mDeploy failed. Rolling back to %s ...\033[0m\n' "$PREVIOUS_COMMIT" >&2
STEP=90
step "Rollback: checking out $PREVIOUS_COMMIT"
as_app "git checkout -q '$PREVIOUS_COMMIT'" || fail "rollback checkout failed"
as_app "pip install --quiet --require-hashes -r '$REPO_DIR/requirements.txt'" || fail "rollback pip install failed"
warn "database migrations are not rolled back. They only ever add to the statistics database, and the older code runs fine with them."
as_app "python manage.py collectstatic --noinput --clear -v 0" || fail "rollback collectstatic failed"
if restart_and_check; then
  printf '\n\033[1;33mRolled back to %s. The repo is left at that commit (detached); fix the problem, then run the deploy again.\033[0m\n' "$PREVIOUS_COMMIT" >&2
  exit 1
fi
fail "rollback did not bring the site back either. Check: journalctl -u $SERVICE -n 100 and the nginx error log"

exit 1
}
