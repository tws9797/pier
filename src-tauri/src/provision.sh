# Only for pending Alpine imports from older versions and the legacy fixture.
set -eu
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
test -f /etc/alpine-release
# The base archive fixes the release branch and the trusted apk keys.
# Temporary network failures can be retried without replacing the disk.
apk add --no-cache docker docker-cli-compose netcat-openbsd coreutils procps-ng ca-certificates iptables-legacy
docker compose version
command -v dockerd >/dev/null
mkdir -p /usr/local/sbin
cat > /usr/local/sbin/pier-docker <<'SERVICE'
#!/bin/sh
# WSL's init is PID 1 in this minimal distribution, not OpenRC or systemd.
set -eu
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
case "$1" in
  start)
    if ! pgrep -x dockerd >/dev/null; then
      # Some WSL kernels have legacy iptables but no nftables support.
      if ! iptables -t nat -L >/dev/null 2>&1; then
        mkdir -p /run/pier-xtables
        for tool in iptables ip6tables; do
          ln -sf "$(command -v "$tool-legacy")" "/run/pier-xtables/$tool"
        done
        export PATH=/run/pier-xtables:$PATH
      fi
      nohup dockerd </dev/null >/var/log/pier-dockerd.log 2>&1 &
    fi
    for i in $(seq 1 35); do
      if timeout 2 docker --host unix:///var/run/docker.sock info >/dev/null 2>&1; then exit 0; fi
      if ! pgrep -x dockerd >/dev/null; then break; fi
      sleep 1
    done
    tail -n 6 /var/log/pier-dockerd.log >&2
    exit 1
    ;;
  stop)
    if ! pgrep -x dockerd >/dev/null; then exit 0; fi
    pid=$(cat /run/docker.pid)
    test "$(cat "/proc/$pid/comm")" = dockerd
    kill -TERM "$pid"
    for i in $(seq 1 35); do
      if ! kill -0 "$pid" 2>/dev/null; then exit 0; fi
      sleep 1
    done
    echo "Docker is still stopping" >&2
    exit 1
    ;;
  *) exit 2 ;;
esac
SERVICE
chmod 755 /usr/local/sbin/pier-docker
