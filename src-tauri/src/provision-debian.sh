# Only a pending, verified Debian 13 disk reaches this script.
set -eu
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
. /etc/os-release
test "$ID:$VERSION_CODENAME" = debian:trixie
# A failed startup after installation can be retried without upgrading
# packages or restarting a daemon that may already be serving requests.
if [ ! -f /var/lib/pier/configured ]; then
    export DEBIAN_FRONTEND=noninteractive
    apt() {
        apt-get -o Acquire::Retries=3 -o Acquire::Languages=none \
            -o APT::Update::Error-Mode=any -o DPkg::Lock::Timeout=45 "$@"
    }
    dpkg --configure -a
    apt update
    apt install -y --no-install-recommends ca-certificates systemd systemd-sysv \
        dbus dbus-user-session libpam-systemd procps netcat-openbsd kmod iptables

    # Scope Docker's signing key to its own repository. The base image
    # already contains APT's downloader, so no extra web client is needed.
    install -d -m 0755 /etc/apt/keyrings
    temp=$(mktemp -d)
    trap 'rm -f "$temp/docker.asc"; rmdir "$temp"' EXIT
    /usr/lib/apt/apt-helper -o Acquire::Retries=3 download-file \
        https://download.docker.com/linux/debian/gpg "$temp/docker.asc"
    echo "1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570  $temp/docker.asc" | sha256sum -c -
    install -m 0644 "$temp/docker.asc" /etc/apt/keyrings/docker.asc
    echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable' > /etc/apt/sources.list.d/docker.list
    apt update
    apt install -y --no-install-recommends docker-ce docker-ce-cli containerd.io \
        docker-compose-plugin docker-buildx-plugin
    docker compose version
    docker buildx version

    # WSL kernels without nftables need the legacy iptables binaries.
    if ! iptables -t nat -L >/dev/null 2>&1; then
        update-alternatives --set iptables /usr/sbin/iptables-legacy
        update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy
    fi
    # The OCI image blocks service starts while installing packages.
    # On later boots Pier explicitly starts Docker when needed.
    systemctl --root=/ disable docker.service docker.socket containerd.service
    apt clean
    find /var/lib/apt/lists -type f ! -name lock -delete
    rm -f /usr/sbin/policy-rc.d
    install -d /var/lib/pier
    printf '[boot]\nsystemd=true\n' > /etc/wsl.conf
    touch /var/lib/pier/configured
fi
cat /proc/1/comm
