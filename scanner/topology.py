"""
Topology builder for TopoScan.
Converts scan results into a vis.js-compatible graph (nodes + edges).
"""

import logging
from typing import Any

logger = logging.getLogger(__name__)

try:
    import netifaces
    NETIFACES_AVAILABLE = True
except ImportError:
    NETIFACES_AVAILABLE = False

# vis.js shapes per device type
SHAPE_MAP: dict[str, str] = {
    "router": "diamond",
    "server": "box",
    "workstation": "dot",
    "printer": "triangle",
    "iot": "star",
    "phone": "ellipse",
    "unknown": "dot",
}

# Colours per device type (vis.js node colour)
COLOR_MAP: dict[str, str] = {
    "router": "#e74c3c",
    "server": "#3498db",
    "workstation": "#2ecc71",
    "printer": "#9b59b6",
    "iot": "#f39c12",
    "phone": "#1abc9c",
    "unknown": "#95a5a6",
}


def _get_default_gateway() -> str | None:
    """Return the default gateway IP, or None."""
    # Try netifaces first
    if NETIFACES_AVAILABLE:
        try:
            gateways = netifaces.gateways()
            default = gateways.get("default", {})
            if netifaces.AF_INET in default:
                return default[netifaces.AF_INET][0]
        except Exception as exc:
            logger.warning("Could not determine default gateway via netifaces: %s", exc)

    # Fallback: parse `ip route` on Linux
    try:
        import subprocess
        result = subprocess.run(
            ["ip", "route", "show", "default"],
            capture_output=True, text=True, timeout=5
        )
        for line in result.stdout.splitlines():
            parts = line.split()
            if "default" in parts and "via" in parts:
                return parts[parts.index("via") + 1]
    except Exception as exc:
        logger.warning("Could not determine default gateway via ip route: %s", exc)
    return None


def build_topology(scan_results: list[dict]) -> dict[str, Any]:
    """Build a vis.js-compatible topology graph from scan results.

    Returns::

        {
            "nodes": [
                {
                    "id": <int>,
                    "label": "<display label>",
                    "shape": "<vis.js shape>",
                    "title": "<hover tooltip HTML>",
                    "group": "<device_type>",
                    "color": "<hex colour>",
                    "ip": "<ip>",
                    "mac": "<mac>",
                }
            ],
            "edges": [
                {"from": <int>, "to": <int>}
            ]
        }
    """
    if not scan_results:
        return {"nodes": [], "edges": []}

    gateway_ip = _get_default_gateway()

    nodes: list[dict] = []
    edges: list[dict] = []

    # Map IP → node id (use IP as id for frontend compatibility)
    ip_to_id: dict[str, str] = {}
    gateway_node_id: str | None = None

    for idx, host in enumerate(scan_results):
        ip = host.get("ip", "")
        node_id = ip
        ip_to_id[ip] = node_id

        label = host.get("hostname") or ip
        device_type = host.get("device_type", "unknown")

        # Mark gateway
        is_gateway = ip == gateway_ip or device_type == "router"
        if is_gateway and gateway_node_id is None:
            gateway_node_id = node_id
            device_type = "router"  # ensure gateway is typed as router

        # Tooltip
        open_ports_str = ", ".join(
            f"{p['port']}/{p.get('service', '')}" for p in host.get("open_ports", []) if isinstance(p, dict)
        ) or "none"
        title = (
            f"<b>{label}</b><br>"
            f"IP: {ip}<br>"
            f"MAC: {host.get('mac', 'N/A')}<br>"
            f"Vendor: {host.get('vendor', 'N/A')}<br>"
            f"OS: {host.get('os', 'Unknown')}<br>"
            f"Type: {device_type}<br>"
            f"Ports: {open_ports_str}"
        )

        nodes.append({
            "id": node_id,
            "label": label,
            "shape": SHAPE_MAP.get(device_type, "dot"),
            "title": title,
            "group": device_type,
            "device_type": device_type,
            "color": COLOR_MAP.get(device_type, "#95a5a6"),
            "ip": ip,
            "mac": host.get("mac", ""),
            "hostname": host.get("hostname", ""),
            "vendor": host.get("vendor", ""),
            "os": host.get("os", "Unknown"),
            "open_ports": host.get("open_ports", []),
            "icon": host.get("icon", ""),
            "font": {"size": 14},
            "size": 30 if is_gateway else 20,
        })

    # If no gateway was found among hosts, create a synthetic gateway node
    if gateway_node_id is None and gateway_ip:
        gateway_node_id = gateway_ip
        nodes.append({
            "id": gateway_node_id,
            "label": f"Gateway ({gateway_ip})",
            "shape": SHAPE_MAP["router"],
            "title": f"<b>Gateway</b><br>IP: {gateway_ip}",
            "group": "router",
            "color": COLOR_MAP["router"],
            "ip": gateway_ip,
            "mac": "",
            "icon": "🌐",
            "font": {"size": 14},
            "size": 35,
        })

    # Build edges: every non-gateway node connects to the gateway
    if gateway_node_id is not None:
        for node in nodes:
            if node["id"] != gateway_node_id:
                edges.append({"from": node["id"], "to": gateway_node_id})
    else:
        # No gateway at all — star topology around first node
        if nodes:
            center = nodes[0]["id"]
            for node in nodes[1:]:
                edges.append({"from": node["id"], "to": center})

    logger.info(
        "Topology built: %d node(s), %d edge(s), gateway=%s",
        len(nodes), len(edges), gateway_ip,
    )
    return {"nodes": nodes, "edges": edges}
