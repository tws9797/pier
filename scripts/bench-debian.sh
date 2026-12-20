# Disposable Debian 13 slim guest only. Use the same Engine and Compose
# versions as the Alpine run. Refuse a comparison if the versions differ.
set -eu
export DEBIAN_FRONTEND=noninteractive
apt() { apt-get -o Acquire::Retries=3 -o Acquire::Languages=none "$@"; }
apt update
apt install -y --no-install-recommends ca-certificates systemd systemd-sysv dbus dbus-user-session libpam-systemd procps netcat-openbsd kmod iptables
install -d -m 0755 /etc/apt/keyrings
cp docker.asc /etc/apt/keyrings/docker.asc
chmod 0644 /etc/apt/keyrings/docker.asc
echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable' > /etc/apt/sources.list.d/docker.list
apt update
v='5:29.10.2-1~debian.13~trixie'
apt install -y --no-install-recommends "docker-ce=$v" "docker-ce-cli=$v" containerd.io \
    docker-compose-plugin=5.8.1-1~debian.13~trixie docker-buildx-plugin=0.39.1-1~debian.13~trixie
# This rootfs was made for an OCI container. Services run under systemd
# after the first boot. Discard the build-time package cache and policy.
rm -f /usr/sbin/policy-rc.d
apt clean
find /var/lib/apt/lists -type f -delete
if ! iptables -t nat -L >/dev/null 2>&1; then
    update-alternatives --set iptables /usr/sbin/iptables-legacy
    update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy
fi
systemctl --root=/ enable docker.service
printf '[boot]\nsystemd=true\n' > /etc/wsl.conf
