# Counts UDP packets that reach this server on 51820 and 20003 for 25 s. Run on the relay by the probe step.
import select
import socket
import time

socks = [socket.socket(socket.AF_INET, socket.SOCK_DGRAM) for _ in (0, 1)]
socks[0].bind(('', 51820))
socks[1].bind(('', 20003))
seen = {51820: 0, 20003: 0}
end = time.time() + 25
while time.time() < end:
    ready, _, _ = select.select(socks, [], [], 1)
    for s in ready:
        s.recv(2000)
        seen[s.getsockname()[1]] += 1
print('packets', seen[51820], seen[20003])
