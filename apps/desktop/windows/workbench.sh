#!/bin/bash
# Called from the per-user Windows launcher, in its version directory.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin
unset NODE_OPTIONS NODE_PATH
action=$1 id=$2 digest=$3
[[ $action =~ ^(install|update|start|uninstall)$ && $id =~ ^[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{16}$ && $digest =~ ^[a-f0-9]{64}$ ]] || exit 2
[[ $EUID != 0 && $(uname -m) == x86_64 && -d /run/systemd/system ]] || exit 3
root="$HOME/.local/share/threads-desktop"
home="$HOME/.threads-local/workbench"
db="$home/workbench.sqlite"
unit=threads-web.service
units="$HOME/.config/systemd/user"
base="$units/$unit"
conf="$base.d/90-threads-desktop.conf"
marker='# Managed by Threads Desktop'
version="$root/versions/$id"
build="$version/Threads-linux-x64/resources/workbench"
node="$build/bin/node"
src=$PWD
mkdir -p "$root"
[[ -O $root && ! -L $root && ! -L $home && ! -L $db ]] || exit 4
exec 9>"$root/install.lock"
flock -w 90 9 || exit 5
ctl() { systemctl --user "$@"; }
for i in {1..50}; do
  if ctl show -p Version --value >/dev/null 2>&1; then break; fi
  sleep .2
done
ctl show -p Version --value >/dev/null || exit 6

own_service() {
  local pid
  pid=$(ctl show "$unit" -p MainPID --value) || return 1
  [[ $pid =~ ^[1-9][0-9]*$ ]] &&
    ss -H -ltnp 'sport = :4317' | grep -F "pid=$pid," | grep -F '127.0.0.1:4317' >/dev/null &&
    [[ -n $(find "/proc/$pid/fd" -lname "$db" -print -quit 2>/dev/null) ]]
}
ready() {
  own_service &&
    [[ /proc/$(ctl show "$unit" -p MainPID --value)/exe -ef $node ]] &&
    [[ $(curl -q --noproxy '*' -fsS --max-time 2 http://127.0.0.1:4317/api/desktop 2>/dev/null) == '{"app":"threads","protocol":1}' ]]
}
start() {
  ctl start "$unit" || return 1
  for i in {1..100}; do
    if ready; then return 0; fi
    sleep .2
  done
  return 1
}
managed() { [[ -f $1 && ! -L $1 ]] && grep -Fxq "$marker" "$1"; }
selected() { managed "$conf" && grep -Fq "/versions/$id/" "$conf"; }

if [[ $action == start ]]; then
  selected || exit 7
  start || exit 8
  # A systemd unit alone does not keep a WSL distribution alive.
  flock -u 9
  echo READY
  cat >/dev/null
  exit 0
fi

mkdir -p "$root/versions" "$root/backups"
if [[ $action != uninstall && ! -e $version ]]; then
  printf '%s  %s\n' "$digest" linux.tar.gz | sha256sum --check --status || exit 9
  stage=$(mktemp -d "$root/versions/.stage-XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  tar -xzf linux.tar.gz --no-same-owner --no-same-permissions -C "$stage" \
    Threads-linux-x64/threads-workbench Threads-linux-x64/resources/workbench
  [[ -x "$stage/Threads-linux-x64/threads-workbench" && -x "$stage/Threads-linux-x64/resources/workbench/bin/node" ]] || exit 9
  printf '%s\n' "$digest" > "$stage/archive.sha256"
  mv -T "$stage" "$version"
  trap - EXIT
fi
[[ ! -L $version && -x $node && $(<"$version/archive.sha256") == "$digest" ]] || exit 9
if [[ $action != uninstall ]] && selected; then start || exit 8; echo OK; exit 0; fi
[[ ! -L $conf && ! -L $base && ! -L $base.d ]] || exit 10
if [[ -e $conf ]]; then managed "$conf" || exit 10; fi
if [[ $action == update ]]; then managed "$conf" || exit 10; fi
if [[ $action == uninstall ]]; then selected || exit 10; fi
# Only adopt a running user service proven to own both this port and database.
# Preserve its unit, environment and other drop-ins. Never adopt a custom home.
active=0
if ctl is-active --quiet "$unit"; then
  own_service || exit 11
  active=1
elif [[ -n $(ss -H -ltn 'sport = :4317') ]]; then
  exit 11
elif [[ -f $base ]] && ! managed "$conf" && ! managed "$base"; then
  exit 11
fi
if [[ -f $base ]]; then
  [[ $(ctl show "$unit" -p FragmentPath --value) == "$base" ]] || exit 11
elif [[ $(ctl show "$unit" -p LoadState --value) != not-found ]]; then
  exit 11
fi
guard() { "$node" "$src/migrate.mjs" "$@"; }
if [[ -f $db ]]; then guard check "$home" || exit 12; fi
backup=$(mktemp -d "$root/backups/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
if [[ -f $conf ]]; then cp "$conf" "$backup/previous.conf"; fi
if managed "$base"; then cp "$base" "$backup/previous.service"; fi
new_unit=0
changed=0
rollback() {
  rc=$?
  trap - EXIT
  set +e
  if [[ $changed == 1 ]]; then
    ctl stop "$unit" || exit 19
    [[ $(ctl show "$unit" -p MainPID --value) == 0 ]] || exit 19
    if [[ -f $backup/previous.conf ]]; then
      cp "$backup/previous.conf" "$conf"
    else
      rm -f "$conf"
    fi
    if [[ $new_unit == 1 ]]; then rm -f "$base"; fi
    if [[ -f $backup/previous.service ]]; then cp "$backup/previous.service" "$base"; fi
    # Retain the upgraded database too. Never discard a write made during startup.
    if [[ -f $backup/workbench.sqlite ]] && { ! cmp -s "$db" "$backup/workbench.sqlite" || [[ -e $db-wal || -e $db-journal ]]; }; then
      mkdir "$backup/interrupted" || exit 19
      for suffix in '' -wal -shm -journal; do
        if [[ -e $db$suffix ]]; then mv "$db$suffix" "$backup/interrupted/" || exit 19; fi
      done
      cp "$backup/workbench.sqlite" "$db" || exit 19
    fi
    ctl daemon-reload
  fi
  if [[ $active == 1 ]]; then ctl start "$unit"; fi
  exit "$rc"
}
trap rollback EXIT
if [[ $active == 1 ]]; then ctl stop "$unit"; fi
if [[ -f $db ]]; then
  guard check "$home" > "$backup/before.json" || exit 12
  cp -- "$db" "$backup/workbench.sqlite"
  guard prepare "$home" "$backup" "$build" > "$backup/rehearsal.json" || exit 13
fi
mkdir -p "$base.d"
changed=1
if [[ $action == uninstall ]]; then
  rm "$conf"
  if managed "$base"; then rm "$base"; fi
  ctl daemon-reload
  if [[ -f $base && $active == 1 ]]; then ctl start "$unit"; fi
else
  if [[ ! -f $base ]]; then
    new_unit=1
    cat > "$base" <<'UNIT'
# Managed by Threads Desktop
[Unit]
Description=Threads Workbench
[Service]
Type=simple
Environment="PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin"
Restart=on-failure
RestartSec=3
UNIT
  fi
  tmp=$(mktemp "$base.d/.threads-XXXXXXXX")
  cat > "$tmp" <<UNIT
$marker
[Service]
ExecStart=
ExecStart="%h/.local/share/threads-desktop/versions/$id/Threads-linux-x64/threads-workbench"
WorkingDirectory=%h/.local/share/threads-desktop/versions/$id/Threads-linux-x64/resources/workbench
Environment="THREADS_HOME=%h/.threads-local/workbench" "PORT=4317"
UNIT
  mv -T "$tmp" "$conf"
  ctl daemon-reload
  start || exit 14
  if [[ -f $backup/workbench.sqlite ]]; then
    guard verify "$home" "$backup" > "$backup/after.json" || exit 15
  fi
fi
trap - EXIT
echo OK
