# 🔍 TopoScan — Network Topology Mapper

A cybersecurity tool that discovers devices on your network and visualizes them in an interactive topology map — like Cisco Packet Tracer, but for real networks.

![Python](https://img.shields.io/badge/Python-3.10+-blue)
![License](https://img.shields.io/badge/License-MIT-green)

## ✨ Features

- **ARP Discovery** — Fast host detection using scapy
- **Port Scanning** — Top-100 port scan via nmap (optional)
- **OS Detection** — Identify operating systems on discovered hosts
- **Device Classification** — Auto-classifies: Router, Server, Workstation, Printer, Phone, IoT
- **MAC Vendor Lookup** — Identifies device manufacturer
- **Interactive Topology** — Drag-and-drop vis.js network graph
- **Real-time Updates** — Live scan progress via WebSocket
- **Dark Cyberpunk UI** — Sleek dark theme with glow effects
- **Export** — Save topology as PNG

## 🚀 Quick Start

```bash
# Clone and enter the project
cd TopoScan

# Create virtual environment
python3 -m venv venv
source venv/bin/activate  # Linux/Mac
# venv\Scripts\activate   # Windows

# Install dependencies
pip install -r requirements.txt

# Install nmap (optional, for port scanning)
# Ubuntu/Debian: sudo apt install nmap
# Fedora:        sudo dnf install nmap
# macOS:         brew install nmap

# Run (needs sudo for ARP scanning)
sudo venv/bin/python app.py
```

Open **http://localhost:8585** in your browser.

## 📸 Usage

1. Select a **network interface** from the dropdown (auto-detected)
2. Verify or edit the **subnet** (e.g., `192.168.1.0/24`)
3. Click **Start Scan**
4. Watch devices appear on the topology map in real-time
5. **Click** a node to see device details (IP, MAC, ports, OS)
6. **Double-click** to pin/unpin a node's position
7. **Right-click** for context menu (Copy IP, View Ports)
8. **Export** the topology as PNG

## 🏗️ Architecture

```
TopoScan/
├── app.py                  # Flask + SocketIO server (port 8585)
├── requirements.txt        # Python dependencies
├── scanner/
│   ├── __init__.py
│   ├── network_scanner.py  # ARP scan, port scan, OS detection
│   └── topology.py         # Builds vis.js graph from scan results
└── static/
    ├── index.html           # Main page
    ├── css/style.css        # Dark cyberpunk theme
    ├── js/
    │   ├── app.js           # Application logic + Socket.IO
    │   └── topology.js      # vis.js Network wrapper
    └── img/                 # Device type SVG icons
```

## 🔧 API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/interfaces` | List network interfaces + subnets |
| POST | `/api/scan` | Start scan `{"subnet": "192.168.1.0/24"}` |
| GET | `/api/scan/status` | Current scan progress |
| GET | `/api/results` | Last scan results + topology |

## ⚡ Device Types & Colors

| Type | Shape | Color | Detection |
|------|-------|-------|-----------|
| 🌐 Router | Diamond | Cyan | Gateway IP, Cisco/Ubiquiti vendor, port 53/161 |
| 🖥️ Server | Square | Green | Linux + multiple service ports |
| 💻 Workstation | Circle | Blue | Windows/macOS, few open ports |
| 🖨️ Printer | Triangle | Yellow | HP/Canon vendor, port 9100/631 |
| 📱 Phone | Ellipse | Purple | Apple/Samsung vendor, port 62078 |
| 📡 IoT | Star | Orange | MQTT ports (1883/8883) |
| ❓ Unknown | Circle | Gray | Fallback |

## 📝 Notes

- **Root/sudo required** for ARP scanning (raw packets)
- **nmap optional** — without it, only basic ARP discovery runs (no port/OS scan)
- Works on **Linux, macOS, Windows** (Linux recommended)
- Scans your **local network** — runs on the subnet you specify

## 📜 License

MIT

