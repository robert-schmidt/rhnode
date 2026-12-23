#!/bin/sh
# Node box hardening (Ubuntu): SSH keys only for one user, root locked, ufw letting in only SSH from the LAN, fail2ban,
# kernel network sysctls, a reboot instead of a hang after a kernel panic, automatic updates, and the rhnode port
# firewall at boot. Idempotent. Run as root from the repo:
#   LAN=192.168.0.0/16 SSH_USER=<you> sh ops/harden.sh   (SSH_USER defaults to the repo's owner)
# Optional: POWER_W=<watts> (CPU package cap), SWAP_GB=<size> (swap file, swappiness 10).
set -eux
cd "$(dirname "$0")/.."
LAN=${LAN:-192.168.0.0/16}; SSH_USER=${SSH_USER:-$(stat -c %U .)}

# SSH: keys only, one user, no root, no forwarding, short grace, few tries.
cat > /etc/ssh/sshd_config.d/10-rhnode.conf <<EOF
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PermitEmptyPasswords no
AllowUsers $SSH_USER
MaxAuthTries 3
MaxSessions 10
LoginGraceTime 20
X11Forwarding no
AllowAgentForwarding no
AllowTcpForwarding no
PermitTunnel no
ClientAliveInterval 300
ClientAliveCountMax 2
EOF
sshd -t
systemctl reload ssh || systemctl restart ssh

# Root: no password (already '*'), keep it locked.
passwd -l root

# Host firewall: nothing in except SSH from the private LAN ranges. Docker-published ports bypass ufw; ops/firewall.sh
# (DOCKER-USER) restricts those to API_HOST.
ufw --force reset
ufw default deny incoming
ufw default allow outgoing
ufw allow from "$LAN" to any port 22 proto tcp comment 'SSH from the LAN'
ufw --force enable

# Repeated SSH failures get banned (belt and braces on a key-only box).
DEBIAN_FRONTEND=noninteractive apt-get install -y -q fail2ban
cat > /etc/fail2ban/jail.d/sshd.local <<'EOF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
bantime = 1h
EOF
systemctl enable --now fail2ban
systemctl restart fail2ban

# Kernel: no redirects/source routing, rp_filter, hidden kernel pointers and dmesg.
cat > /etc/sysctl.d/90-rhnode.conf <<'EOF'
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv6.conf.all.accept_source_route = 0
net.ipv4.conf.all.rp_filter = 1
net.ipv4.tcp_syncookies = 1
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
EOF
# Reboot 10 s after a kernel panic. The default (0) hangs until someone presses reset: 7 hours on 2026-12-22.
printf 'kernel.panic = 10\nkernel.panic_on_oops = 1\n' > /etc/sysctl.d/92-rhnode-panic.conf
sysctl -q --system

# Hardware watchdog: a box that hangs without a panic is reset after 2 minutes. Ubuntu deny-lists the driver, so a unit
# loads it by name (no TCO timer on the board: the unit fails and nothing else changes); systemd opens and feeds it.
mkdir -p /etc/systemd/system.conf.d
printf '[Manager]\nRuntimeWatchdogSec=2min\n' > /etc/systemd/system.conf.d/10-rhnode-watchdog.conf
cat > /etc/systemd/system/rhnode-watchdog.service <<'EOF'
[Unit]
Description=Load the hardware watchdog driver (Ubuntu deny-lists it); systemd feeds it (RuntimeWatchdogSec)
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/sbin/modprobe iTCO_wdt
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now rhnode-watchdog.service || echo "no hardware watchdog on this board"

# Updates: unattended-upgrades installs Ubuntu's security fixes daily; this adds its regular updates. Docker's repo stays
# out (an engine upgrade restarts every container, Nitro included), and a new kernel waits for a planned reboot.
DEBIAN_FRONTEND=noninteractive apt-get install -y -q unattended-upgrades
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
cat > /etc/apt/apt.conf.d/52rhnode-updates <<'EOF'
Unattended-Upgrade::Allowed-Origins { "${distro_id}:${distro_codename}-updates"; };
EOF

# The rhnode port firewall, now and at every boot.
install -m 644 ops/rhnode-firewall.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now rhnode-firewall.service

# Docker gets 5.5 minutes to stop at a shutdown or reboot, not systemd's 90 s: it waits for each container's
# stop_grace_period, and Nitro's is 5 minutes (it persists its state first; killed, it replays what it had not saved).
mkdir -p /etc/systemd/system/docker.service.d
printf '[Service]\nTimeoutStopSec=330\n' > /etc/systemd/system/docker.service.d/10-rhnode-stop.conf
systemctl daemon-reload

# Optional CPU package power cap (POWER_W watts, both RAPL limits) at every boot, for a small box whose cooler can't
# hold the firmware's limit: it then sits at Tjmax and throttles, which costs more than the cap does.
if [ -n "${POWER_W:-}" ]; then
  cat > /etc/systemd/system/rhnode-power.service <<EOF
[Unit]
Description=rhnode CPU package power cap (${POWER_W} W)
# thermald puts the limit back to what it read at its own start, so the cap must be written first (2026-11-27)
Before=thermald.service
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'echo ${POWER_W}000000 > /sys/class/powercap/intel-rapl:0/constraint_0_power_limit_uw'
ExecStart=/bin/sh -c 'echo ${POWER_W}000000 > /sys/class/powercap/intel-rapl:0/constraint_1_power_limit_uw'
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable rhnode-power.service
  systemctl restart rhnode-power.service
fi

# Optional swap file (SWAP_GB) as a buffer against the kernel's OOM killer, not as memory: a sudden spike pushes idle
# pages out instead of killing Nitro, which then replays tens of thousands of unsaved blocks (2026-11-01, 2026-11-03).
# Swappiness 10 keeps hot pages in RAM. Nitro can't swap itself (memswap_limit = mem_limit in compose.yaml), so it still
# reaches ops/heal.sh's clean restart instead of slowing down.
if [ -n "${SWAP_GB:-}" ] && ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  [ -f /swapfile ] || { fallocate -l "${SWAP_GB}G" /swapfile; chmod 600 /swapfile; mkswap /swapfile; }
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
[ -n "${SWAP_GB:-}" ] && { echo 'vm.swappiness = 10' > /etc/sysctl.d/91-rhnode-swap.conf; sysctl -q -w vm.swappiness=10; }
ufw status verbose
iptables -L RHNODE -n
