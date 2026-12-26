#!/usr/bin/env bash
# Install MCM on a bare distribution booted in a container, from the working tree.
#
#   deploy/tests/fresh-machine.sh [IMAGE] [root|user] [podman|docker] [host|container]
#
# Needs Docker, about 6 GiB of disk, and several minutes: it really installs
# packages, builds the panel, and starts the service.
# Set KEEP=1 to leave the machine running for inspection.
set -euo pipefail

image="${1:-ubuntu:24.04}"
account="${2:-root}"
engine="${3:-podman}"
panel="${4:-host}"
root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
name="mcm-fresh-$(printf '%s' "$image-$account-$engine-$panel" | tr -c 'a-z0-9\n' '-')"
work=$(mktemp -d)

cleanup() {
    local result=$?
    rm -rf -- "$work"
    # The machine is about to go, so keep the reason a service failed.
    if ((result != 0)); then
        echo '== Service logs after the failure' >&2
        docker exec "$name" journalctl --no-pager --priority=warning --lines=40 >&2 || true
        docker exec "$name" journalctl --no-pager --unit=docker --lines=40 >&2 || true
    fi
    [[ -n "${KEEP:-}" ]] || docker rm -fv "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

inside() { docker exec "$name" "$@"; }
as_owner() { inside su - "$owner" -c "$1"; }

# Only systemd and sudo are added, so the installer has to supply the rest.
case "$image" in
    # These images drop the file capabilities that installed systems have.
    *fedora*|*rocky*|*alma*) prepare='dnf install -y systemd sudo util-linux && dnf clean all && rpm --setcaps shadow-utils' ;;
    *) prepare='apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv sudo && rm -rf /var/lib/apt/lists/*' ;;
esac
docker build --tag "$name" - <<DOCKERFILE
FROM $image
RUN $prepare
RUN useradd --create-home --shell /bin/bash admin && echo 'admin ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/admin
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
DOCKERFILE

docker rm -fv "$name" >/dev/null 2>&1 || true
# Overlay mounts for rootless storage and builds cannot sit on the container's
# own overlay, so these locations get a volume.
docker run --detach --name "$name" --hostname minecraft --privileged --cgroupns=private \
    --tmpfs /run --tmpfs /tmp --volume /home --volume /var/tmp --volume /var/lib/docker --volume /var/lib/containerd "$name" >/dev/null
for _ in $(seq 30); do
    if inside systemctl is-system-running 2>/dev/null | grep -E 'running|degraded' >/dev/null; then break; fi
    sleep 1
done

# Serve the working tree, including uncommitted changes, as the repository.
git -C "$root" ls-files -z --cached --others --exclude-standard | (cd "$root" && COPYFILE_DISABLE=1 tar --no-xattrs --null -cf - -T -) | tar -xf - -C "$work"
git -C "$work" init --quiet --initial-branch=main
git -C "$work" add --all
git -C "$work" -c user.name=test -c user.email=test@localhost commit --quiet --message 'Working tree'
COPYFILE_DISABLE=1 tar --no-xattrs -C "$work" -cf - . | docker exec --interactive "$name" sh -c 'mkdir -p /srv/mcm.git && tar -xf - --no-same-owner -C /srv/mcm.git && chmod -R a+rX /srv/mcm.git'
inside sh -c 'printf "[safe]\n\tdirectory = *\n" > /etc/gitconfig'

[[ -z "${PREPARE_ONLY:-}" ]] || { echo "$name is ready"; KEEP=1; exit 0; }

if [[ "$account" == root ]]; then owner=mcm; login=root; else owner=admin; login=admin; fi
install="su - $login -c 'MCM_REPO_URL=file:///srv/mcm.git bash -s -- --yes --runtime $engine --panel $panel'"
echo "== Installing on $image as $login, with $engine and the panel in: $panel"
docker exec --interactive "$name" sh -c "$install" < "$root/install.sh"

echo '== Checking the result'
inside curl --fail --silent --insecure https://127.0.0.1:8080/readyz
echo
status=$(inside su - "$login" -c 'command -v mcmctl && mcmctl status --no-pager')
grep -E '^/.*/bin/mcmctl$' <<< "$status"
inside test -x /usr/local/bin/mcmctl
inside su - "$login" -c 'mcmctl url' | grep -E '^https://.+:8080$'
grep -F 'Active: active' <<< "$status"
# Fresh logins, because an account has to log in again to use Docker.
running() { as_owner "$engine ps --format '{{.Names}}'"; }
if [[ "$panel" == container ]]; then
    running | grep -x mcm-panel
    # One panel process, owned by the same account as a direct install.
    test "$(inside sh -c 'for p in $(grep -lx mcm /proc/[0-9]*/comm); do stat -c %U "$p"; done')" = "$owner"
    as_owner '~/.local/bin/mcmctl stop'
    if running | grep -x mcm-panel; then echo 'The panel container kept running after stop' >&2; exit 1; fi
    as_owner '~/.local/bin/mcmctl update --local'
    as_owner '~/.local/bin/mcmctl rollback'
    running | grep -x mcm-panel
else
    if running | grep -x mcm-panel; then echo 'The panel should not run in a container' >&2; exit 1; fi
fi
as_owner 'test -d ~/.local/share/mcm-source/.git && test "$(stat -c %a ~/.config/mcm/mcm.env)" = 600'
[[ "$account" != root || -z "$(inside find /root -path '*mcm*' -print -quit)" ]] || { echo 'Files were left in /root' >&2; exit 1; }

echo '== Running it again'
again=$(docker exec --interactive "$name" sh -c "$install" < "$root/install.sh" 2>&1) || { printf '%s\n' "$again" >&2; exit 1; }
grep -F 'already installed for' <<< "$again"
inside curl --fail --silent --insecure https://127.0.0.1:8080/readyz >/dev/null

echo '== Surviving a reboot'
docker restart "$name" >/dev/null
for _ in $(seq 60); do
    if inside curl --fail --silent --insecure https://127.0.0.1:8080/readyz >/dev/null 2>&1; then
        echo "PASS: $image as $login, $engine, panel in $panel"
        exit 0
    fi
    sleep 2
done
echo 'MCM did not come back after a reboot' >&2
exit 1
