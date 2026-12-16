#!/bin/bash
# ovpn-speed.sh: why OpenVPN is slow in Docker on this machine. Two containers, no chain, no money.
# Measures: AES speed on the machine and inside Docker's VM, cost of small system calls, then iperf3 between two
# containers with no tunnel, through kernel WireGuard and through OpenVPN (AES-256-GCM, UDP, as the node serves it),
# with the CPU time the OpenVPN processes used.
set -uo pipefail
t() { echo "== $*"; }
IMG=ovpn-speed:1
NET=ospd

t machine
uname -m; uname -s
if [ "$(uname -s)" = Darwin ]; then
  sysctl -n machdep.cpu.brand_string
  echo "AES in CPU: $(sysctl -n machdep.cpu.features | tr ' ' '\n' | grep -c -x AES)"
  echo "hypervisor allowed here (kern.hv_support): $(sysctl -n kern.hv_support 2>/dev/null)"
  echo "this machine is itself a VM (kern.hv_vmm_present): $(sysctl -n kern.hv_vmm_present 2>/dev/null)"
  pgrep -fl 'com.docker.virtualization|com.docker.hyperkit|qemu-system|com.docker.krun' | cut -c1-120 || echo 'no Docker VM process seen'
else
  grep -m1 'model name' /proc/cpuinfo; echo "AES in CPU: $(grep -m1 -o -w aes /proc/cpuinfo | wc -l)"
fi
t "AES-256-GCM on the machine itself (16 KB blocks)"
openssl speed -evp aes-256-gcm -bytes 16384 -seconds 3 2>/dev/null | tail -1

t image
cat > /tmp/ospd.Dockerfile <<'EOF'
FROM alpine:3.20
RUN apk add --no-cache openvpn iperf3 openssl wireguard-tools iproute2 procps coreutils
EOF
docker build -q -t "$IMG" -f /tmp/ospd.Dockerfile /tmp > /dev/null || { echo 'image not built'; exit 1; }

t "inside Docker's VM"
docker run --rm "$IMG" sh -c '
  grep -m1 "model name" /proc/cpuinfo
  echo "CPUs: $(nproc); AES flag: $(grep -m1 -o -w aes /proc/cpuinfo | wc -l); hypervisor flag: $(grep -m1 -o -w hypervisor /proc/cpuinfo | wc -l)"
  uname -r
  echo "AES-256-GCM, 16 KB blocks: $(openssl speed -evp aes-256-gcm -bytes 16384 -seconds 3 2>/dev/null | tail -1)"
  echo "AES-256-GCM, 1400 B blocks (one packet each): $(openssl speed -evp aes-256-gcm -bytes 1400 -seconds 3 2>/dev/null | tail -1)"
  S=$(date +%s%N); dd if=/dev/zero of=/dev/null bs=64 count=1000000 2>/dev/null; E=$(date +%s%N)
  echo "1,000,000 small read+write system calls: $(( (E - S) / 1000000 )) ms"
'

docker network rm "$NET" > /dev/null 2>&1 || true
docker network create "$NET" > /dev/null
cleanup() { docker rm -f ospd-s ospd-c > /dev/null 2>&1 || true; docker network rm "$NET" > /dev/null 2>&1 || true; }
trap cleanup EXIT
run() { docker run -d --name "$1" --network "$NET" --cap-add NET_ADMIN --device /dev/net/tun --sysctl net.ipv4.conf.all.src_valid_mark=1 "$IMG" sleep 3600 > /dev/null; }
run ospd-s; run ospd-c
S_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ospd-s)
docker exec -d ospd-s iperf3 -s
sleep 1
speed() { docker exec ospd-c iperf3 -c "$1" -t 10 -f m ${2:-} 2>&1 | grep -E 'receiver' | awk '{print $7, $8}'; }

t "no tunnel, container to container"
echo "down $(speed "$S_IP" -R) | up $(speed "$S_IP")"

t "kernel WireGuard"
docker exec ospd-s sh -c 'wg genkey > /k; wg pubkey < /k > /p'; docker exec ospd-c sh -c 'wg genkey > /k; wg pubkey < /k > /p'
SP=$(docker exec ospd-s cat /p); CP=$(docker exec ospd-c cat /p)
if docker exec ospd-s sh -c "ip link add wg0 type wireguard && wg set wg0 listen-port 51820 private-key /k peer $CP allowed-ips 10.8.0.2/32 && ip addr add 10.8.0.1/24 dev wg0 && ip link set wg0 mtu 1420 up" \
  && docker exec ospd-c sh -c "ip link add wg0 type wireguard && wg set wg0 private-key /k peer $SP allowed-ips 10.8.0.1/32 endpoint $S_IP:51820 && ip addr add 10.8.0.2/24 dev wg0 && ip link set wg0 mtu 1420 up"; then
  echo "down $(speed 10.8.0.1 -R) | up $(speed 10.8.0.1)"
else echo 'kernel WireGuard not available'; fi

t "OpenVPN, UDP, AES-256-GCM, TLS (as the node serves it)"
docker exec ospd-s sh -c 'cd / && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=s -keyout s.key -out s.crt 2>/dev/null && openvpn --genkey tls-crypt tc.key'
docker exec ospd-s cat /s.crt > /tmp/ospd-s.crt; docker exec ospd-s cat /tc.key > /tmp/ospd-tc.key
docker cp /tmp/ospd-s.crt ospd-c:/ca.crt > /dev/null; docker cp /tmp/ospd-tc.key ospd-c:/tc.key > /dev/null
docker exec ospd-c sh -c 'cd / && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=c -keyout c.key -out c.crt 2>/dev/null'
docker exec ospd-c cat /c.crt > /tmp/ospd-c.crt; docker cp /tmp/ospd-c.crt ospd-s:/ca.crt > /dev/null
docker exec -d ospd-s openvpn --dev tun0 --proto udp --port 1194 --tls-server --dh none --ca /ca.crt --cert /s.crt --key /s.key --tls-crypt /tc.key --ifconfig 10.9.0.1 10.9.0.2 --data-ciphers AES-256-GCM --log /ovpn.log --verb 3
sleep 2
docker exec -d ospd-c openvpn --dev tun0 --proto udp --remote "$S_IP" 1194 --nobind --tls-client --ca /ca.crt --cert /c.crt --key /c.key --tls-crypt /tc.key --ifconfig 10.9.0.2 10.9.0.1 --data-ciphers AES-256-GCM --log /ovpn.log --verb 3
for i in $(seq 1 20); do docker exec ospd-c grep -q 'Initialization Sequence Completed' /ovpn.log 2>/dev/null && break; sleep 1; done
docker exec ospd-c grep -E 'Initialization Sequence Completed|Data Channel: cipher|AUTH_FAILED|error' /ovpn.log | cut -c1-160 | tail -3
cpu() { docker exec "$1" sh -c 'awk "{print \$14+\$15}" /proc/$(pidof openvpn)/stat'; }
TCK=$(docker exec ospd-s getconf CLK_TCK)
A1=$(cpu ospd-s); B1=$(cpu ospd-c); T0=$(date +%s)
DOWN=$(speed 10.9.0.1 -R); UP=$(speed 10.9.0.1)
T1=$(date +%s); A2=$(cpu ospd-s); B2=$(cpu ospd-c)
echo "down $DOWN | up $UP"
echo "OpenVPN CPU over $((T1 - T0)) s of traffic: server $(( (A2 - A1) * 100 / TCK / (T1 - T0) ))% of one core, client $(( (B2 - B1) * 100 / TCK / (T1 - T0) ))% of one core"
