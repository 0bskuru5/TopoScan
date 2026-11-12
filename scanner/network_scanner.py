"""
Network Scanner module for TopoScan.
Uses scapy for ARP discovery and python-nmap for port/OS scanning.
Falls back gracefully when nmap is not installed or permissions are insufficient.
"""

import logging
import socket
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

import psutil
from scapy.all import ARP, Ether, srp, conf

logger = logging.getLogger(__name__)

# Try importing optional dependencies
try:
    import netifaces
    NETIFACES_AVAILABLE = True
except ImportError:
    NETIFACES_AVAILABLE = False
    logger.info("netifaces not available — using psutil for interface enumeration")

try:
    import nmap
    NMAP_AVAILABLE = True
except (ImportError, Exception):
    NMAP_AVAILABLE = False
    logger.warning("python-nmap not available – falling back to scapy-only scanning")

try:
    from mac_vendor_lookup import MacLookup
    _mac_lookup = MacLookup()
    MAC_LOOKUP_AVAILABLE = True
except Exception:
    MAC_LOOKUP_AVAILABLE = False
    logger.warning("mac-vendor-lookup not available – vendor resolution disabled")

# Icon mapping for device types (used by the frontend)
DEVICE_ICONS = {
    "router": "🌐",
    "server": "🖥️",
    "workstation": "💻",
    "printer": "🖨️",
    "iot": "📡",
    "phone": "📱",
    "unknown": "❓",
}

# Port-based heuristics for device classification
PORT_DEVICE_HINTS: dict[str, list[int]] = {
    "printer": [515, 631, 9100],
    "server": [22, 80, 443, 8080, 3306, 5432, 6379, 27017, 25, 587, 993, 143],
    "iot": [1883, 8883, 5683, 8266],
    "router": [53, 161, 179],
    "phone": [62078],  # Apple lockdown / iTunes sync
}


class NetworkScanner:
    """Discovers hosts on a subnet and enriches them with port / OS data."""

    def __init__(self, progress_callback: Callable[[dict], None] | None = None):
        self._progress_callback = progress_callback
        self._cancel = threading.Event()
        self._progress: dict[str, Any] = {
            "phase": "idle",
            "percent": 0,
            "message": "",
            "hosts_found": 0,
        }

    # ------------------------------------------------------------------
    # Public helpers
    # ------------------------------------------------------------------

    @property
    def progress(self) -> dict:
        return dict(self._progress)

    def cancel(self) -> None:
        self._cancel.set()

    # ------------------------------------------------------------------
    # Interface enumeration
    # ------------------------------------------------------------------

    @staticmethod
    def get_interfaces() -> list[dict]:
        """Return a list of network interfaces with their IPv4 subnets."""
        interfaces: list[dict] = []

        if NETIFACES_AVAILABLE:
            for iface_name in netifaces.interfaces():
                addrs = netifaces.ifaddresses(iface_name)
                if netifaces.AF_INET not in addrs:
                    continue
                for addr_info in addrs[netifaces.AF_INET]:
                    ip = addr_info.get("addr", "")
                    netmask = addr_info.get("netmask", "")
                    if ip.startswith("127."):
                        continue
                    prefix = sum(bin(int(x)).count("1") for x in netmask.split(".")) if netmask else 24
                    subnet = f"{ip}/{prefix}"
                    interfaces.append({
                        "name": iface_name,
                        "ip": ip,
                        "netmask": netmask,
                        "subnet": subnet,
                    })
        else:
            # Fallback: use psutil
            for iface_name, addrs in psutil.net_if_addrs().items():
                for addr in addrs:
                    if addr.family == socket.AF_INET:
                        ip = addr.address
                        netmask = addr.netmask or ""
                        if ip.startswith("127."):
                            continue
                        prefix = sum(bin(int(x)).count("1") for x in netmask.split(".")) if netmask else 24
                        # Compute network address
                        ip_parts = [int(x) for x in ip.split(".")]
                        mask_parts = [int(x) for x in netmask.split(".")]
                        net_parts = [ip_parts[i] & mask_parts[i] for i in range(4)]
                        net_addr = ".".join(str(x) for x in net_parts)
                        subnet = f"{net_addr}/{prefix}"
                        interfaces.append({
                            "name": iface_name,
                            "ip": ip,
                            "netmask": netmask,
                            "subnet": subnet,
                        })
        return interfaces

    # ------------------------------------------------------------------
    # Full scan pipeline
    # ------------------------------------------------------------------

    def scan(self, subnet: str) -> list[dict]:
        """Run a full scan on *subnet* and return a list of host dicts."""
        self._cancel.clear()
        self._update_progress("arp_scan", 0, f"ARP scanning {subnet}…")

        hosts = self._arp_scan(subnet)
        if not hosts:
            self._update_progress("done", 100, "No hosts found")
            return []

        self._update_progress("enriching", 30, f"Found {len(hosts)} host(s), enriching…")

        total = len(hosts)
        for idx, host in enumerate(hosts):
            if self._cancel.is_set():
                self._update_progress("cancelled", 0, "Scan cancelled")
                return hosts

            pct = 30 + int(60 * (idx + 1) / total)
            self._update_progress(
                "enriching", pct,
                f"Scanning {host['ip']} ({idx + 1}/{total})…",
                hosts_found=total,
            )

            # Resolve hostname via reverse DNS
            host["hostname"] = self._resolve_hostname(host["ip"])

            # MAC vendor lookup
            host["vendor"] = self._lookup_vendor(host["mac"])

            # Port scan + OS detection (nmap or skip)
            port_info = self._port_scan(host["ip"])
            host["open_ports"] = port_info.get("ports", [])
            host["os"] = port_info.get("os", "Unknown")

            # Device-type classification
            host["device_type"] = self._classify_device(host)
            host["icon"] = DEVICE_ICONS.get(host["device_type"], "❓")

        self._update_progress("done", 100, "Scan complete", hosts_found=total)
        return hosts

    # ------------------------------------------------------------------
    # ARP scanning (scapy)
    # ------------------------------------------------------------------

    def _arp_scan(self, subnet: str) -> list[dict]:
        """Send ARP requests and collect responses."""
        try:
            # Suppress scapy verbosity
            conf.verb = 0
            pkt = Ether(dst="ff:ff:ff:ff:ff:ff") / ARP(pdst=subnet)
            answered, _ = srp(pkt, timeout=3, retry=1, verbose=False)
        except PermissionError:
            logger.error("ARP scan requires root/admin privileges")
            self._update_progress("error", 0, "Permission denied – run as root for ARP scanning")
            return []
        except Exception as exc:
            logger.exception("ARP scan failed: %s", exc)
            self._update_progress("error", 0, f"ARP scan error: {exc}")
            return []

        hosts: list[dict] = []
        for _, rcv in answered:
            hosts.append({
                "ip": rcv[ARP].psrc,
                "mac": rcv[Ether].src,
                "hostname": "",
                "vendor": "",
                "os": "Unknown",
                "device_type": "unknown",
                "open_ports": [],
                "icon": DEVICE_ICONS["unknown"],
            })
        logger.info("ARP scan on %s discovered %d host(s)", subnet, len(hosts))
        return hosts

    # ------------------------------------------------------------------
    # Hostname resolution
    # ------------------------------------------------------------------

    @staticmethod
    def _resolve_hostname(ip: str) -> str:
        # 1. Reverse DNS lookup
        try:
            return socket.gethostbyaddr(ip)[0]
        except (socket.herror, socket.gaierror, OSError):
            pass

        # 2. NetBIOS node status query (Windows & Samba hostnames)
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.settimeout(0.3)
            # RFC 1002 NetBIOS status request packet
            req = b'\x80\x00\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x20CKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\x00\x00\x21\x00\x01'
            s.sendto(req, (ip, 137))
            data, _ = s.recvfrom(1024)
            s.close()
            if len(data) > 57:
                num_names = data[56]
                if num_names > 0:
                    netbios_name = data[57:72].decode('latin1', errors='ignore').strip()
                    if netbios_name:
                        return netbios_name
        except Exception:
            pass

        return ""

    # ------------------------------------------------------------------
    # MAC vendor lookup
    # ------------------------------------------------------------------

    @staticmethod
    def _lookup_vendor(mac: str) -> str:
        if not MAC_LOOKUP_AVAILABLE or not mac:
            return ""
        try:
            return _mac_lookup.lookup(mac)
        except Exception:
            return ""

    # ------------------------------------------------------------------
    # Port scanning / OS detection (nmap fallback)
    # ------------------------------------------------------------------

    # ------------------------------------------------------------------
    # Port scanning / OS detection
    # ------------------------------------------------------------------

    # Common service port mapping for fast fallback scanner
    COMMON_PORTS = {
        21: "ftp", 22: "ssh", 23: "telnet", 25: "smtp", 53: "domain",
        80: "http", 110: "pop3", 111: "rpcbind", 135: "msrpc", 139: "netbios-ssn",
        143: "imap", 443: "https", 445: "microsoft-ds", 515: "printer",
        631: "ipp", 993: "imaps", 995: "pop3s", 1433: "ms-sql", 1723: "pptp",
        1883: "mqtt", 3306: "mysql", 3389: "ms-wbt-server", 5432: "postgresql",
        5900: "vnc", 8080: "http-proxy", 8443: "https-alt", 8883: "secure-mqtt",
        9100: "jetdirect", 62078: "iphone-sync"
    }

    def _pure_python_port_scan(self, ip: str) -> list[dict]:
        """Fast multi-threaded TCP connect scanner (runs when nmap is not installed)."""
        open_ports = []

        def probe(port, service):
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.settimeout(0.25)
            try:
                res = s.connect_ex((ip, port))
                if res == 0:
                    return {"port": port, "state": "open", "service": service}
            except Exception:
                pass
            finally:
                s.close()
            return None

        with ThreadPoolExecutor(max_workers=25) as executor:
            futures = [executor.submit(probe, p, s) for p, s in self.COMMON_PORTS.items()]
            for f in futures:
                res = f.result()
                if res:
                    open_ports.append(res)

        return sorted(open_ports, key=lambda x: x["port"])

    def _port_scan(self, ip: str) -> dict:
        """Scan ports and attempt OS detection using nmap or pure Python fallback."""
        if NMAP_AVAILABLE:
            try:
                nm = nmap.PortScanner()
                ports = []
                os_name = "Unknown"

                # --- Port scan (unprivileged TCP connect) ---
                nm.scan(hosts=ip, arguments="--top-ports 100 -T4 --open -sT")
                if ip in nm.all_hosts():
                    for proto in nm[ip].all_protocols():
                        for port in sorted(nm[ip][proto].keys()):
                            info = nm[ip][proto][port]
                            ports.append({
                                "port": port,
                                "state": info.get("state", ""),
                                "service": info.get("name", ""),
                            })

                # --- OS detection ---
                try:
                    nm.scan(hosts=ip, arguments="-O --osscan-guess -T4")
                    if ip in nm.all_hosts():
                        os_matches = nm[ip].get("osmatch", [])
                        if os_matches:
                            os_name = os_matches[0].get("name", "Unknown")
                except Exception:
                    pass

                if ports or os_name != "Unknown":
                    return {"ports": ports, "os": os_name}
            except Exception as exc:
                logger.warning("nmap scan failed for %s, falling back to pure Python: %s", ip, exc)

        # Fallback: High-speed pure Python socket scanner
        ports = self._pure_python_port_scan(ip)
        os_guess = "Unknown"
        port_nums = {p["port"] for p in ports}

        if 445 in port_nums or 139 in port_nums or 135 in port_nums:
            os_guess = "Windows (detected via SMB/RPC)"
        elif 22 in port_nums and (80 in port_nums or 443 in port_nums or 3306 in port_nums):
            os_guess = "Linux / Unix Server"
        elif 62078 in port_nums:
            os_guess = "Apple iOS"

        return {"ports": ports, "os": os_guess}

    # ------------------------------------------------------------------
    # Device-type classification
    # ------------------------------------------------------------------

    @staticmethod
    def _classify_device(host: dict) -> str:
        """Heuristic classification based on open ports, OS string, and vendor."""
        os_lower = (host.get("os") or "").lower()
        vendor_lower = (host.get("vendor") or "").lower()
        open_port_numbers = {p["port"] for p in host.get("open_ports", []) if isinstance(p, dict)}

        # OS-string hints
        if any(kw in os_lower for kw in ("ios", "routeros", "junos", "vyos", "pfsense", "openwrt")):
            return "router"
        if any(kw in os_lower for kw in ("android", "iphone", "ios")):
            return "phone"
        if any(kw in os_lower for kw in ("printer", "jetdirect")):
            return "printer"
        if "linux" in os_lower or "ubuntu" in os_lower or "debian" in os_lower or "centos" in os_lower:
            # Could be server or workstation – check ports
            server_ports = open_port_numbers & {22, 80, 443, 8080, 3306, 5432}
            if len(server_ports) >= 2:
                return "server"
            return "workstation"
        if "windows" in os_lower or "microsoft" in os_lower:
            server_ports = open_port_numbers & {80, 443, 135, 445, 3389}
            if len(server_ports) >= 3:
                return "server"
            return "workstation"
        if "mac os" in os_lower or "apple" in os_lower:
            return "workstation"

        # Vendor hints
        if any(kw in vendor_lower for kw in ("cisco", "juniper", "mikrotik", "ubiquiti", "netgear", "tp-link", "asus")):
            return "router"
        if any(kw in vendor_lower for kw in ("hp", "canon", "epson", "brother", "xerox", "lexmark")):
            if open_port_numbers & {515, 631, 9100}:
                return "printer"
        if any(kw in vendor_lower for kw in ("apple", "samsung", "huawei", "xiaomi", "oneplus")):
            if 62078 in open_port_numbers:
                return "phone"

        # Port-based fallback
        for dtype, hint_ports in PORT_DEVICE_HINTS.items():
            if open_port_numbers & set(hint_ports):
                return dtype

        return "unknown"

    # ------------------------------------------------------------------
    # Progress helpers
    # ------------------------------------------------------------------

    def _update_progress(self, phase: str, percent: int, message: str, hosts_found: int | None = None):
        self._progress.update({
            "phase": phase,
            "percent": percent,
            "message": message,
        })
        if hosts_found is not None:
            self._progress["hosts_found"] = hosts_found
        logger.debug("Progress: %s", self._progress)
        if self._progress_callback:
            try:
                self._progress_callback(self._progress)
            except Exception:
                pass
