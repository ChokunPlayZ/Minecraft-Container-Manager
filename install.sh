#!/usr/bin/env bash
# One-command MCM installer for Linux with systemd.
#
#   curl -fsSL https://raw.githubusercontent.com/ChokunPlayZ/Minecraft-Container-Manager/main/install.sh | bash
#
# Prepares the machine (packages, account, user services), then hands over to
# mcmctl, which owns building, configuring, and running the panel. Safe to
# re-run. Everything lives in functions so a truncated download runs nothing.
set -Eeuo pipefail

REPO_URL="${MCM_REPO_URL:-https://github.com/ChokunPlayZ/Minecraft-Container-Manager.git}"
BRANCH="${MCM_BRANCH:-main}"
SYSTEM_COMMAND=/usr/local/bin/mcmctl

ASSUME_YES=false
CUSTOM=false
OPEN_FIREWALL=ask
ENGINE=""
TARGET_USER=""
TARGET_UID=""
TARGET_HOME=""
INTERACTIVE=false
ROOT_AVAILABLE=true
CREATE_USER=false
REINSTALL=false
PACKAGE_MANAGER=""
SCRIPT_DIR=""
SOURCE_DIR=""
LOG=""
STAGE="starting"
ANSWER=""
PACKAGES=()
OPTIONAL_PACKAGES=()
MCMCTL_ARGS=()

BOLD="" GREEN="" YELLOW="" RED="" RESET=""
if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
    BOLD=$'\033[1m' GREEN=$'\033[32m' YELLOW=$'\033[33m' RED=$'\033[31m' RESET=$'\033[0m'
fi

say() { printf '%s\n' "$*"; }
stage() { STAGE="$1"; printf '\n%s%s%s\n' "$BOLD" "$1" "$RESET"; }
ok() { printf '  %s✓%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '  %s!%s %s\n' "$YELLOW" "$RESET" "$*"; }
die() { trap - ERR; printf '\n%sError:%s %s\n' "$RED" "$RESET" "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

on_error() {
    trap - ERR
    printf '\n%sInstallation stopped during:%s %s\n' "$RED" "$RESET" "$STAGE" >&2
    if [[ -n "$LOG" && -s "$LOG" ]]; then tail -n 20 "$LOG" >&2; fi
    say 'Fix the problem above and run the same command again. Repeating it is safe.' >&2
    exit 1
}

usage() {
    cat <<'USAGE'
Install MCM and everything it needs on Linux with systemd.

  curl -fsSL https://raw.githubusercontent.com/ChokunPlayZ/Minecraft-Container-Manager/main/install.sh | bash
  curl -fsSL .../install.sh | bash -s -- [options]

  -y, --yes            Accept the defaults without asking.
      --custom         Walk through every setting instead of the quick setup.
      --runtime NAME   podman (default) or docker. Docker must already be installed.
      --port PORT      Web panel port (default 8080).
      --data-dir DIR   Absolute folder for servers and worlds.
      --backup-dir DIR Absolute folder for backups.
      --user NAME      When run as root: account that runs MCM (default mcm).
      --open-firewall  Open the panel and Minecraft TCP ports without asking.
  -h, --help           Show this help.

MCM never runs as root. As a normal user, sudo is used only to prepare the machine.
USAGE
}

parse_options() {
    local flag
    while (($#)); do
        flag="$1"; shift
        case "$flag" in
            -y|--yes) ASSUME_YES=true ;;
            --custom) CUSTOM=true ;;
            --open-firewall) OPEN_FIREWALL=yes ;;
            -h|--help) usage; exit 0 ;;
            --runtime|--port|--data-dir|--backup-dir|--user)
                (($#)) || die "Missing value for $flag"
                case "$flag" in
                    --runtime)
                        [[ "$1" == podman || "$1" == docker ]] || die 'Runtime must be podman or docker.'
                        ENGINE="$1" ;;
                    --user)
                        [[ "$1" =~ ^[a-z_][a-z0-9_-]*$ && "$1" != root ]] || die "Choose a regular account name, not '$1'."
                        TARGET_USER="$1" ;;
                    --port)
                        [[ "$1" =~ ^[0-9]{1,5}$ ]] && ((10#$1 >= 1024 && 10#$1 <= 65535)) || die 'Port must be between 1024 and 65535.'
                        MCMCTL_ARGS+=("$flag" "$1") ;;
                    *)
                        [[ "$1" == /* ]] || die "Use an absolute path for $flag."
                        MCMCTL_ARGS+=("$flag" "$1") ;;
                esac
                shift ;;
            *) die "Unknown option: $flag (see --help)" ;;
        esac
    done
    [[ "$ASSUME_YES" != true || "$CUSTOM" != true ]] || die 'Choose only one of --yes and --custom.'
}

# Standard input is the script itself under curl | bash, so prompts and child
# processes use the terminal directly.
open_terminal() {
    if [[ "$ASSUME_YES" != true ]] && { : </dev/tty; } 2>/dev/null; then
        exec 3</dev/tty
        INTERACTIVE=true
    elif [[ "$ASSUME_YES" != true && -t 1 ]]; then
        # su -c detaches from /dev/tty, but someone is still watching.
        exec 3<&1
        INTERACTIVE=true
    else
        exec 3</dev/null
        [[ "$CUSTOM" != true ]] || die '--custom needs a terminal.'
        [[ "$ASSUME_YES" == true ]] || say 'No terminal found; continuing with the defaults.'
    fi
}

confirm() {
    while true; do
        printf '%s [Y/n]: ' "$1"
        IFS= read -r ANSWER <&3 || die 'Input ended.'
        case "${ANSWER:-yes}" in
            y|Y|yes|YES) return 0 ;;
            n|N|no|NO) return 1 ;;
            *) say 'Enter yes or no.' ;;
        esac
    done
}

as_root() { if [[ $(id -u) == 0 ]]; then "$@"; else sudo "$@"; fi; }

as_user() {
    local -a session=("XDG_RUNTIME_DIR=/run/user/$TARGET_UID" "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$TARGET_UID/bus")
    if [[ $(id -u) == "$TARGET_UID" ]]; then
        env "${session[@]}" "$@"
    else
        # Drop root's own locations so files land in the account's home.
        runuser -u "$TARGET_USER" -- env -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u ZDOTDIR -u MCM_BIN_DIR -u DOCKER_HOST \
            "HOME=$TARGET_HOME" "USER=$TARGET_USER" "LOGNAME=$TARGET_USER" "${session[@]}" \
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" "$@"
    fi
}

# Quiet unless it fails: on_error shows the output of the last failed command.
logged() {
    "$@" >"$LOG" 2>&1 </dev/null || return
    : >"$LOG"
}

check_system() {
    local memory disk
    [[ $(uname -s) == Linux ]] || die 'This installer needs Linux. For macOS, see the Docker Compose section of the README.'
    [[ -d /run/systemd/system ]] || die 'This installer needs systemd, which is not running here. See the README for Docker Compose.'
    case "$(uname -m)" in
        x86_64|aarch64|arm64) ;;
        *) die "MCM supports 64-bit x86 and ARM machines, not $(uname -m)." ;;
    esac
    for PACKAGE_MANAGER in apt-get dnf zypper pacman none; do
        if have "$PACKAGE_MANAGER"; then break; fi
    done
    memory=$(awk '/^(MemTotal|SwapTotal):/ {total += $2} END {print int(total / 1024)}' /proc/meminfo)
    disk=$(df -Pk /home 2>/dev/null | awk 'NR == 2 {print int($4 / 1024 / 1024)}') || disk=""
    if ((memory < 1900)); then warn "Only ${memory} MiB of memory and swap. Building the panel can need about 2 GiB; add swap if it fails."; fi
    if [[ -n "$disk" ]] && ((disk < 6)); then warn "Only ${disk} GiB of disk space is free. Allow at least 6 GiB, plus room for worlds."; fi
}

choose_account() {
    if [[ $(id -u) != 0 ]]; then
        [[ -z "$TARGET_USER" || "$TARGET_USER" == "$(id -un)" ]] || die 'Run as root to install for a different account with --user.'
        TARGET_USER=$(id -un)
        have sudo || ROOT_AVAILABLE=false
    elif [[ -z "$TARGET_USER" ]]; then
        TARGET_USER=mcm
        if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != root ]]; then TARGET_USER="$SUDO_USER"; fi
    fi
    if getent passwd "$TARGET_USER" >/dev/null; then
        TARGET_UID=$(id -u "$TARGET_USER")
        [[ "$TARGET_UID" != 0 ]] || die 'MCM cannot run as root. Choose another account with --user.'
        TARGET_HOME=$(getent passwd "$TARGET_USER" | cut -d: -f6)
        [[ -d "$TARGET_HOME" ]] || die "The home folder of $TARGET_USER is missing: $TARGET_HOME"
    else
        CREATE_USER=true
    fi
}

config_dir() {
    if [[ $(id -u) == "$TARGET_UID" ]]; then
        printf '%s/mcm' "${XDG_CONFIG_HOME:-$TARGET_HOME/.config}"
    else
        printf '%s/.config/mcm' "$TARGET_HOME"
    fi
}

saved_value() {
    local file="$1" key="$2"
    [[ -f "$file" ]] || return 0
    sed -n "s/^$key=//p" "$file" | tail -n 1
}

choose_engine() {
    local saved=""
    if [[ "$CREATE_USER" == false ]]; then
        saved=$(saved_value "$(config_dir)/mcm.env" MCM_CONTAINER_RUNTIME)
        [[ ! -f "$(config_dir)/install.conf" ]] || REINSTALL=true
    fi
    if [[ -n "$saved" ]]; then
        [[ -z "$ENGINE" || "$ENGINE" == "$saved" ]] || die "MCM already uses $saved here. Switching engines is a manual migration; see docs/operations.md."
        ENGINE="$saved"
    elif [[ -z "$ENGINE" ]]; then
        ENGINE=podman
        if ! have podman && [[ "$CREATE_USER" == false ]] && have docker && as_user docker info >/dev/null 2>&1; then
            ENGINE=docker
        fi
    fi
    if [[ "$ENGINE" == docker ]]; then
        [[ "$CREATE_USER" == false ]] || die "Docker needs an existing account with access to it. Pass one with --user."
        have docker || die 'Install Docker first (https://docs.docker.com/engine/install/), or leave out --runtime to use Podman.'
        as_user docker info >/dev/null 2>&1 || die "$TARGET_USER cannot use Docker. Check that Docker is running and the account has access, or leave out --runtime to use Podman."
    fi
}

# Only packages whose commands are missing: installing over variants such as
# curl-minimal would create conflicts.
find_missing_packages() {
    local uidmap=shadow timezone=tzdata
    case "$PACKAGE_MANAGER" in
        apt-get) uidmap=uidmap ;;
        dnf) uidmap=shadow-utils ;;
        zypper) timezone=timezone ;;
    esac
    have git || PACKAGES+=(git)
    have curl || PACKAGES+=(curl)
    have flock || PACKAGES+=(util-linux)
    [[ -f /usr/share/zoneinfo/UTC ]] || PACKAGES+=("$timezone")
    if [[ "$PACKAGE_MANAGER" == apt-get ]]; then
        [[ -s /etc/ssl/certs/ca-certificates.crt ]] || PACKAGES+=(ca-certificates)
    fi
    [[ "$ENGINE" == podman ]] || return 0
    have podman || PACKAGES+=(podman)
    have newuidmap || PACKAGES+=("$uidmap")
    if [[ "$PACKAGE_MANAGER" == apt-get && ! -e /usr/lib/systemd/user/dbus.socket ]]; then
        PACKAGES+=(dbus-user-session)
    fi
    # Older releases lack some of these; Podman works without them.
    have pasta || OPTIONAL_PACKAGES+=(passt)
    have slirp4netns || OPTIONAL_PACKAGES+=(slirp4netns)
}

has_subordinate_ids() { grep -qsE "^($TARGET_USER|$TARGET_UID):" "$1"; }

needs_subordinate_ids() {
    [[ "$ENGINE" == podman ]] || return 1
    [[ "$CREATE_USER" == false ]] || return 0
    ! has_subordinate_ids /etc/subuid || ! has_subordinate_ids /etc/subgid
}

lingering() { [[ -e "/var/lib/systemd/linger/$TARGET_USER" ]]; }

show_plan() {
    local -a packages=(${PACKAGES[@]+"${PACKAGES[@]}"} ${OPTIONAL_PACKAGES[@]+"${OPTIONAL_PACKAGES[@]}"})
    say ''
    if [[ "$REINSTALL" == true ]]; then
        say "MCM is already installed for $TARGET_USER. Your settings, servers, and worlds are kept."
    fi
    say 'This will:'
    if ((${#packages[@]})); then say "  - install ${packages[*]}"; fi
    if [[ "$CREATE_USER" == true ]]; then say "  - create the account '$TARGET_USER' to run MCM, because it should not run as root"; fi
    if [[ "$CREATE_USER" == true ]] || ! lingering; then say "  - let services of $TARGET_USER start at boot"; fi
    say "  - download MCM and build it with $ENGINE (usually several minutes)"
    if [[ "$ROOT_AVAILABLE" == true ]]; then say '  - make the mcmctl command available in every terminal'; fi
    say ''
}

obtain_root() {
    [[ $(id -u) != 0 ]] || return 0
    if [[ "$ROOT_AVAILABLE" == true ]]; then
        if sudo -n true 2>/dev/null; then return 0; fi
        if [[ "$INTERACTIVE" == true ]]; then
            say 'Preparing the machine needs your sudo password.'
            if sudo -v; then return 0; fi
        fi
        ROOT_AVAILABLE=false
    fi
    if ((${#PACKAGES[@]})) || needs_subordinate_ids || ! lingering; then
        die "Preparing this machine needs administrator access, which $TARGET_USER does not have here. Run the same command as root and add: --user $TARGET_USER"
    fi
    warn 'No administrator access; the machine is already prepared, so continuing without it.'
}

version_at_least() {
    [[ "$1" =~ ([0-9]+)\.([0-9]+) ]] || return 1
    ((BASH_REMATCH[1] > $2 || (BASH_REMATCH[1] == $2 && BASH_REMATCH[2] >= $3)))
}

require_podman_version() {
    # MCM maps file ownership with keep-id:uid=, added in Podman 4.3.
    version_at_least "$1" 4 3 || die "MCM needs Podman 4.3 or later; this system provides ${1:-an unknown version}. Upgrade the distribution (Debian 12+, Ubuntu 24.04+), or install Docker and add: --runtime docker"
}

install_packages() {
    local package
    local -a install
    if ((${#PACKAGES[@]} + ${#OPTIONAL_PACKAGES[@]} == 0)); then
        ok 'Everything needed is already installed'
        return 0
    fi
    [[ "$ROOT_AVAILABLE" == true ]] || return 0
    case "$PACKAGE_MANAGER" in
        # New cloud machines often hold the lock for their first updates.
        apt-get) install=(env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get -o DPkg::Lock::Timeout=600 install -y) ;;
        dnf) install=(dnf install -y) ;;
        zypper) install=(zypper --non-interactive install) ;;
        pacman) install=(pacman -S --needed --noconfirm) ;;
        *)
            ((${#PACKAGES[@]})) || return 0
            die "Unsupported package manager. Install these yourself, then run this again: ${PACKAGES[*]}" ;;
    esac
    if [[ "$PACKAGE_MANAGER" == apt-get ]]; then
        say '  Refreshing the package list...'
        logged as_root apt-get -o DPkg::Lock::Timeout=600 update
        if [[ " ${PACKAGES[*]-} " == *' podman '* ]]; then
            require_podman_version "$(apt-cache policy podman | awk '/Candidate:/ {print $2}')"
        fi
    fi
    if ((${#PACKAGES[@]})); then
        say "  Installing ${PACKAGES[*]}..."
        logged as_root "${install[@]}" "${PACKAGES[@]}"
        ok "Installed ${PACKAGES[*]}"
    fi
    for package in ${OPTIONAL_PACKAGES[@]+"${OPTIONAL_PACKAGES[@]}"}; do
        if logged as_root "${install[@]}" "$package"; then ok "Installed $package"; else warn "$package is not available here; continuing without it"; fi
    done
}

# First ID after every existing range in the given files.
next_subordinate_id() {
    { cat -- "$@" 2>/dev/null || true; } | awk -F: 'BEGIN {next_id = 100000} NF == 3 && $2 + $3 > next_id {next_id = $2 + $3} END {print next_id}'
}

prepare_account() {
    local first last waited
    if [[ "$CREATE_USER" == true ]]; then
        as_root useradd --create-home --shell /bin/bash "$TARGET_USER"
        TARGET_UID=$(id -u "$TARGET_USER")
        TARGET_HOME=$(getent passwd "$TARGET_USER" | cut -d: -f6)
        CREATE_USER=false
        ok "Created the account $TARGET_USER"
    fi
    if needs_subordinate_ids; then
        first=$(next_subordinate_id /etc/subuid /etc/subgid)
        last=$((first + 65535))
        if ! has_subordinate_ids /etc/subuid; then as_root usermod --add-subuids "$first-$last" "$TARGET_USER"; fi
        if ! has_subordinate_ids /etc/subgid; then as_root usermod --add-subgids "$first-$last" "$TARGET_USER"; fi
        ok 'Reserved user IDs for rootless containers'
    fi
    if ! lingering; then
        # Minimal systems do not start a bus that was only just installed.
        if ! systemctl is-active --quiet systemd-logind.service; then
            logged as_root systemctl start dbus.socket systemd-logind.service
        fi
        as_root loginctl enable-linger "$TARGET_USER"
    fi
    for ((waited = 0; waited < 30; waited++)); do
        if as_user systemctl --user show-environment >/dev/null 2>&1; then break; fi
        sleep 1
    done
    ((waited < 30)) || die "The service manager for $TARGET_USER did not start. Check: systemctl status user@$TARGET_UID"
    # Picks up a D-Bus user session installed moments ago.
    as_user systemctl --user daemon-reload
    as_user systemctl --user start dbus.socket >/dev/null 2>&1 || true
    ok "Services of $TARGET_USER start at boot"
}

check_podman() {
    [[ "$ENGINE" == podman ]] || return 0
    require_podman_version "$(podman --version)"
    # Applies ID ranges added after Podman was first used; harmless otherwise.
    logged as_user podman system migrate || true
    if ! logged as_user podman info; then
        die "Podman does not work for $TARGET_USER:"$'\n'"$(tail -n 5 "$LOG")"
    fi
    ok "$(podman --version) works for $TARGET_USER"
}

is_checkout() { [[ -e "$1/.git" && -f "$1/Dockerfile" && -f "$1/go.mod" && -f "$1/mcmctl" ]]; }

refresh_source() {
    if [[ -n "$(as_user git -C "$SOURCE_DIR" status --porcelain)" ]]; then
        warn "Building $SOURCE_DIR as it is, because it has local changes"
    elif logged as_user git -C "$SOURCE_DIR" pull --quiet --ff-only; then
        ok "Updated the source in $SOURCE_DIR"
    else
        warn "Could not update $SOURCE_DIR; building the version already there"
    fi
}

fetch_source() {
    local base partial
    if [[ -n "$SCRIPT_DIR" && $(id -u) == "$TARGET_UID" ]] && is_checkout "$SCRIPT_DIR"; then
        SOURCE_DIR="$SCRIPT_DIR"
        ok "Using the source in $SOURCE_DIR"
        return 0
    fi
    SOURCE_DIR=$(saved_value "$(config_dir)/install.conf" SOURCE_DIR)
    if [[ -n "$SOURCE_DIR" ]] && is_checkout "$SOURCE_DIR"; then refresh_source; return 0; fi
    base="$TARGET_HOME/.local/share"
    if [[ $(id -u) == "$TARGET_UID" ]]; then base="${XDG_DATA_HOME:-$base}"; fi
    SOURCE_DIR="$base/mcm-source"
    if is_checkout "$SOURCE_DIR"; then refresh_source; return 0; fi
    [[ ! -e "$SOURCE_DIR" ]] || die "$SOURCE_DIR exists but is not an MCM checkout. Move it away and run this again."
    # Clone beside the destination so an interrupted download is never mistaken
    # for a complete one.
    partial="$SOURCE_DIR.partial"
    as_user mkdir -p -- "$base"
    as_user rm -rf -- "$partial"
    logged as_user git clone --quiet --branch "$BRANCH" -- "$REPO_URL" "$partial"
    as_user mv -- "$partial" "$SOURCE_DIR"
    ok "Downloaded MCM to $SOURCE_DIR"
}

# A system-wide command works in every shell straight away. For root it also
# supplies the account's session, which plain sudo -u leaves out.
command_script() {
    cat <<SCRIPT
#!/bin/sh
# Installed by the MCM installer. Runs mcmctl as the account that owns MCM.
owner='$TARGET_USER'
SCRIPT
    cat <<'SCRIPT'
if [ "$(id -u)" != 0 ]; then
    if [ -x "$HOME/.local/bin/mcmctl" ]; then exec "$HOME/.local/bin/mcmctl" "$@"; fi
    if [ "$(id -un)" = "$owner" ]; then
        echo "MCM is not installed for $owner. Run the MCM installer again." >&2
    else
        echo "MCM runs as $owner. Use: sudo mcmctl $*" >&2
    fi
    exit 1
fi
uid=$(id -u "$owner") || exit 1
home=$(getent passwd "$owner" | cut -d: -f6)
if [ ! -x "$home/.local/bin/mcmctl" ]; then
    echo "MCM is not installed for $owner. Run the MCM installer again." >&2
    exit 1
fi
cd "$home" || exit 1
exec runuser -u "$owner" -- env -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u MCM_BIN_DIR \
    HOME="$home" USER="$owner" LOGNAME="$owner" XDG_RUNTIME_DIR="/run/user/$uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" "$home/.local/bin/mcmctl" "$@"
SCRIPT
}

install_command() {
    [[ "$ROOT_AVAILABLE" == true ]] || return 0
    if [[ -e "$SYSTEM_COMMAND" ]] && ! grep -qs '^# Installed by the MCM installer' "$SYSTEM_COMMAND"; then
        warn "Left the existing $SYSTEM_COMMAND in place"
        return 0
    fi
    as_root mkdir -p -- "$(dirname -- "$SYSTEM_COMMAND")"
    command_script | as_root tee "$SYSTEM_COMMAND" >/dev/null
    as_root chmod 755 "$SYSTEM_COMMAND"
    ok 'Added the mcmctl command for every terminal'
}

run_mcmctl() {
    local mode=--quick
    # A reinstall keeps the saved answers instead of asking again.
    if [[ "$INTERACTIVE" != true || "$REINSTALL" == true ]]; then mode=--non-interactive; fi
    if [[ "$CUSTOM" == true ]]; then mode=--interactive; fi
    as_user env MCM_INSTALLER=1 bash "$SOURCE_DIR/mcmctl" install "$mode" --runtime "$ENGINE" ${MCMCTL_ARGS[@]+"${MCMCTL_ARGS[@]}"} <&3
}

open_firewall() {
    local config address range kind="" port
    local -a ports=()
    [[ "$ROOT_AVAILABLE" == true ]] || return 0
    if have ufw && as_root ufw status 2>/dev/null | grep '^Status: active' >/dev/null; then
        kind=ufw
    elif have firewall-cmd && as_root firewall-cmd --state >/dev/null 2>&1; then
        kind=firewalld
    else
        return 0
    fi
    config="$(config_dir)/mcm.env"
    address=$(saved_value "$config" MCM_ADDR)
    range=$(saved_value "$config" MCM_PORT_RANGE)
    case "$address" in 127.*|localhost:*|'[::1]:'*) ;; *) ports+=("${address##*:}") ;; esac
    ports+=("${range:-25565-25665}")
    stage 'Firewall'
    if [[ "$OPEN_FIREWALL" != yes ]]; then
        if [[ "$INTERACTIVE" != true ]] || ! confirm "Allow connections to TCP ports ${ports[*]} through $kind?"; then
            warn "Players and other computers need TCP ports ${ports[*]} opened in $kind"
            return 0
        fi
    fi
    for port in "${ports[@]}"; do
        if [[ "$kind" == ufw ]]; then
            as_root ufw allow "${port/-/:}/tcp" >/dev/null
        else
            as_root firewall-cmd --quiet --permanent --add-port="$port/tcp"
        fi
    done
    [[ "$kind" != firewalld ]] || as_root firewall-cmd --quiet --reload
    ok "Opened TCP ports ${ports[*]} in $kind"
}

finish() {
    local url
    url=$(as_user bash "$SOURCE_DIR/mcmctl" url)
    stage 'MCM is running'
    say "  Open ${BOLD}${url}${RESET} and create your administrator account."
    case "$url" in https:*) say '  Your browser will warn about the certificate, because MCM made it itself.' ;; esac
    say '  On a rented server, use its public IP address, and allow the ports in the'
    say "  provider's firewall."
    say ''
    say '  mcmctl status    check the panel'
    say '  mcmctl url       show this address again'
    say '  mcmctl logs      follow the log'
    say '  mcmctl config    change settings'
    say '  mcmctl update    install the latest version'
}

main() {
    parse_options "$@"
    trap on_error ERR
    say "${BOLD}MCM - Minecraft Container Manager${RESET}"
    if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
        SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
    fi
    # The account that runs MCM may not be able to read the current directory.
    cd /
    check_system
    open_terminal
    LOG=$(mktemp)
    trap 'rm -f -- "$LOG"' EXIT
    choose_account
    choose_engine
    find_missing_packages
    show_plan
    if [[ "$INTERACTIVE" == true ]] && ! confirm 'Continue?'; then say 'Nothing was changed.'; exit 0; fi
    obtain_root
    stage '1/4 Installing packages'
    install_packages
    stage '2/4 Preparing the account'
    prepare_account
    check_podman
    stage '3/4 Downloading MCM'
    fetch_source
    install_command
    stage '4/4 Setting up the panel'
    run_mcmctl
    open_firewall
    finish
}

main "$@"
