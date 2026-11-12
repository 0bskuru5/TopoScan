#!/usr/bin/env bash
# TopoScan launcher — sets up venv and runs the server
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Create venv if needed
if [ ! -d "venv" ]; then
    echo "📦 Creating virtual environment..."
    python3 -m venv venv
fi

source venv/bin/activate

# Install deps
echo "📦 Installing dependencies..."
pip install -q flask flask-cors flask-socketio scapy psutil

# Optional deps (don't fail if unavailable)
pip install -q python-nmap mac-vendor-lookup netifaces 2>/dev/null || true

# Check if running as root (needed for ARP scanning)
if [ "$EUID" -ne 0 ]; then
    echo "⚠️  Warning: Not running as root. ARP scanning requires root privileges."
    echo "   Run with: sudo ./run.sh"
    echo ""
fi

echo "🚀 Starting TopoScan on http://localhost:8585"
python app.py

