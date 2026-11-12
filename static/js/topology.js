/**
 * Native Canvas Packet Tracer Network Graph
 * No external CDN / npm dependencies required. Self-contained 2D Canvas force engine.
 */
class TopologyGraph {
    constructor(container) {
        this.container = container;
        this.container.innerHTML = '';

        this.canvas = document.createElement('canvas');
        this.canvas.style.width = '100%';
        this.canvas.style.height = '100%';
        this.canvas.style.display = 'block';
        this.canvas.style.cursor = 'grab';
        this.container.appendChild(this.canvas);

        this.ctx = this.canvas.getContext('2d');

        this.nodes = new Map(); // id -> node object
        this.edges = [];        // [{from, to}]
        this.deviceData = {};

        // Camera transform (Pan & Zoom)
        this.camera = { x: 0, y: 0, zoom: 1 };
        this.isDragging = false;
        this.dragNode = null;
        this.hoverNode = null;
        this.lastMouse = { x: 0, y: 0 };
        this.selectedNodeId = null;
        this.layoutMode = 'hierarchy'; // 'hierarchy' or 'radial'

        this.onNodeClickCallback = null;
        this.onNodeContextCallback = null;

        // Mock vis.js network interface so existing app.js calls work seamlessly
        this.network = {
            selectNodes: (ids) => {
                this.selectedNodeId = ids && ids.length ? ids[0] : null;
                this.requestRender();
            },
            unselectAll: () => {
                this.selectedNodeId = null;
                this.requestRender();
            },
            fit: () => this.fitView(),
            getNodeAt: (pos) => {
                const world = this.screenToWorld(pos.x, pos.y);
                const n = this.findNodeAt(world.x, world.y);
                return n ? n.id : null;
            },
            on: (event, cb) => {
                if (event === 'click') this.onNodeClickCallback = cb;
                if (event === 'oncontext') this.onNodeContextCallback = cb;
            }
        };

        this.resize();
        window.addEventListener('resize', () => this.resize());
        this.bindEvents();
        this.startSimulation();
    }

    resize() {
        const rect = this.container.getBoundingClientRect();
        this.width = rect.width || window.innerWidth;
        this.height = rect.height || window.innerHeight;
        this.canvas.width = this.width * window.devicePixelRatio;
        this.canvas.height = this.height * window.devicePixelRatio;
        this.ctx.scale(window.devicePixelRatio, window.devicePixelRatio);
        this.requestRender();
    }

    screenToWorld(sx, sy) {
        return {
            x: (sx - this.width / 2 - this.camera.x) / this.camera.zoom,
            y: (sy - this.height / 2 - this.camera.y) / this.camera.zoom
        };
    }

    worldToScreen(wx, wy) {
        return {
            x: wx * this.camera.zoom + this.width / 2 + this.camera.x,
            y: wy * this.camera.zoom + this.height / 2 + this.camera.y
        };
    }

    static deviceStyle(type) {
        const map = {
            router:      { color: '#00d4ff', bg: '#002533', shape: 'diamond', label: 'Router', icon: '🌐' },
            gateway:     { color: '#00d4ff', bg: '#002533', shape: 'diamond', label: 'Gateway', icon: '🌐' },
            server:      { color: '#00ff88', bg: '#003319', shape: 'square',  label: 'Server', icon: '🖥️' },
            workstation: { color: '#4488ff', bg: '#001a40', shape: 'circle',  label: 'PC', icon: '💻' },
            printer:     { color: '#ffcc00', bg: '#332600', shape: 'triangle',label: 'Printer', icon: '🖨️' },
            phone:       { color: '#aa66ff', bg: '#25003e', shape: 'circle',  label: 'Phone', icon: '📱' },
            iot:         { color: '#ff8844', bg: '#331600', shape: 'circle',  label: 'IoT', icon: '📡' },
            unknown:     { color: '#8888aa', bg: '#1c1c28', shape: 'circle',  label: 'Host', icon: '❓' }
        };
        return map[type] || map.unknown;
    }

    addNode(dev) {
        const id = dev.ip || dev.id;
        if (!id) return;

        const type = dev.device_type || dev.group || 'unknown';
        const style = TopologyGraph.deviceStyle(type);
        const isGw = type === 'router' || type === 'gateway' || (dev.label && dev.label.toLowerCase().includes('gateway'));

        const ip = dev.ip || id;
        const name = dev.hostname || (dev.label && dev.label !== ip ? dev.label : '') || dev.vendor || '';

        let node = this.nodes.get(id);
        if (!node) {
            // Give initial circular position with generous spacing
            const angle = Math.random() * Math.PI * 2;
            const radius = isGw ? 0 : 250 + Math.random() * 350;
            node = {
                id,
                ip: ip,
                name: name,
                type: type,
                style: style,
                radius: isGw ? 26 : 18,
                x: isGw ? 0 : Math.cos(angle) * radius,
                y: isGw ? 0 : Math.sin(angle) * radius,
                vx: 0,
                vy: 0,
                fixed: isGw
            };
            this.nodes.set(id, node);
        } else {
            node.type = type;
            node.style = style;
            if (name) node.name = name;
        }
        this.deviceData[id] = dev;
        this.requestRender();
    }

    addEdge(from, to, opts = {}) {
        const exists = this.edges.some(e => (e.from === from && e.to === to) || (e.from === to && e.to === from));
        if (!exists) {
            this.edges.push({ from, to, dashes: opts.dashes || false });
            this.requestRender();
        }
    }

    loadTopology(topo) {
        this.clear();
        const nodesArr = topo.nodes || [];
        const edgesArr = topo.edges || [];

        nodesArr.forEach(n => this.addNode(n));
        edgesArr.forEach(e => this.addEdge(e.from, e.to, e));
        this.applyHierarchyLayout();
    }

    toggleLayout() {
        this.layoutMode = this.layoutMode === 'hierarchy' ? 'radial' : 'hierarchy';
        if (this.layoutMode === 'hierarchy') {
            this.applyHierarchyLayout();
        } else {
            this.applyRadialLayout();
        }
        return this.layoutMode;
    }

    applyHierarchyLayout() {
        if (this.nodes.size === 0) return;

        // Group devices into hierarchy tiers:
        // Tier 0: Gateway / Core Routers
        // Tier 1: Infrastructure & Servers (Servers, switches, printers)
        // Tier 2: End-user workstations / PCs
        // Tier 3: Mobile & IoT devices
        const tier0 = [];
        const tier1 = [];
        const tier2 = [];
        const tier3 = [];

        for (const node of this.nodes.values()) {
            node.vx = 0;
            node.vy = 0;
            const t = (node.type || '').toLowerCase();
            if (t === 'router' || t === 'gateway' || node.name.toLowerCase().includes('gateway')) {
                tier0.push(node);
            } else if (t === 'server' || t === 'printer') {
                tier1.push(node);
            } else if (t === 'workstation') {
                tier2.push(node);
            } else {
                // Phone, IoT, Unknown
                tier3.push(node);
            }
        }

        const tiers = [
            { nodes: tier0, y: -260, spacing: 220 },
            { nodes: tier1, y: -90,  spacing: 160 },
            { nodes: tier2, y: 120,  spacing: 140 },
            { nodes: tier3, y: 320,  spacing: 130 }
        ];

        tiers.forEach((tier) => {
            const count = tier.nodes.length;
            if (count === 0) return;
            const totalWidth = (count - 1) * tier.spacing;
            tier.nodes.sort((a, b) => (a.ip || '').localeCompare(b.ip || '', undefined, { numeric: true }));

            tier.nodes.forEach((node, idx) => {
                node.x = -totalWidth / 2 + idx * tier.spacing;
                node.y = tier.y;
                node.targetX = node.x;
                node.targetY = node.y;
            });
        });

        this.fitView();
    }

    applyRadialLayout() {
        if (this.nodes.size === 0) return;
        const nodesArr = Array.from(this.nodes.values());
        let gw = nodesArr.find(n => n.type === 'router' || n.type === 'gateway') || nodesArr[0];

        gw.x = 0;
        gw.y = 0;
        const others = nodesArr.filter(n => n !== gw);
        const count = others.length;
        const radius = Math.max(300, count * 14);

        others.forEach((n, idx) => {
            const angle = (idx / count) * Math.PI * 2;
            n.x = Math.cos(angle) * radius;
            n.y = Math.sin(angle) * radius;
            n.targetX = n.x;
            n.targetY = n.y;
        });

        this.fitView();
    }

    clear() {
        this.nodes.clear();
        this.edges = [];
        this.deviceData = {};
        this.selectedNodeId = null;
        this.dragNode = null;
        this.requestRender();
    }

    findNodeAt(wx, wy) {
        for (const node of this.nodes.values()) {
            const dx = node.x - wx;
            const dy = node.y - wy;
            if (dx * dx + dy * dy <= (node.radius + 6) * (node.radius + 6)) {
                return node;
            }
        }
        return null;
    }

    bindEvents() {
        const getCanvasCoords = (e) => {
            const rect = this.canvas.getBoundingClientRect();
            return { x: e.clientX - rect.left, y: e.clientY - rect.top };
        };

        let clickStartTime = 0;
        let clickStartPos = { x: 0, y: 0 };

        this.canvas.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            const pos = getCanvasCoords(e);
            clickStartTime = Date.now();
            clickStartPos = { x: pos.x, y: pos.y };

            const world = this.screenToWorld(pos.x, pos.y);
            const node = this.findNodeAt(world.x, world.y);

            if (node) {
                this.dragNode = node;
                this.selectedNodeId = node.id;
                this.canvas.style.cursor = 'grabbing';
            } else {
                this.isDragging = true;
                this.canvas.style.cursor = 'grabbing';
            }
            this.lastMouse = pos;
            this.requestRender();
        });

        window.addEventListener('mousemove', (e) => {
            const rect = this.canvas.getBoundingClientRect();
            if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) {
                if (!this.isDragging && !this.dragNode) return;
            }
            const pos = getCanvasCoords(e);
            const dx = pos.x - this.lastMouse.x;
            const dy = pos.y - this.lastMouse.y;
            this.lastMouse = pos;

            if (this.dragNode) {
                this.dragNode.x += dx / this.camera.zoom;
                this.dragNode.y += dy / this.camera.zoom;
                this.dragNode.targetX = this.dragNode.x;
                this.dragNode.targetY = this.dragNode.y;
                this.dragNode.vx = 0;
                this.dragNode.vy = 0;
                this.requestRender();
            } else if (this.isDragging) {
                this.camera.x += dx;
                this.camera.y += dy;
                this.requestRender();
            } else {
                const world = this.screenToWorld(pos.x, pos.y);
                const n = this.findNodeAt(world.x, world.y);
                this.hoverNode = n;
                this.canvas.style.cursor = n ? 'pointer' : 'grab';
                this.requestRender();
            }
        });

        window.addEventListener('mouseup', (e) => {
            const pos = getCanvasCoords(e);
            const moveDist = Math.hypot(pos.x - clickStartPos.x, pos.y - clickStartPos.y);
            const timeDiff = Date.now() - clickStartTime;

            // Trigger click detail if released on a node with minimal drag movement
            if (moveDist < 8 && timeDiff < 600) {
                const world = this.screenToWorld(pos.x, pos.y);
                const clickedNode = this.findNodeAt(world.x, world.y);
                if (clickedNode) {
                    this.selectedNodeId = clickedNode.id;
                    if (this.onNodeClickCallback) {
                        this.onNodeClickCallback({ nodes: [clickedNode.id] });
                    }
                }
            } else if (this.dragNode && this.onNodeClickCallback) {
                this.onNodeClickCallback({ nodes: [this.dragNode.id] });
            }
            this.isDragging = false;
            this.dragNode = null;
            this.canvas.style.cursor = 'grab';
            this.requestRender();
        });

        this.canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            const pos = getCanvasCoords(e);
            const zoomFactor = e.deltaY < 0 ? 1.15 : 0.87;
            const newZoom = Math.min(Math.max(this.camera.zoom * zoomFactor, 0.15), 5.0);

            // Zoom towards mouse pointer
            const wx = (pos.x - this.width / 2 - this.camera.x) / this.camera.zoom;
            const wy = (pos.y - this.height / 2 - this.camera.y) / this.camera.zoom;

            this.camera.zoom = newZoom;
            this.camera.x = pos.x - this.width / 2 - wx * newZoom;
            this.camera.y = pos.y - this.height / 2 - wy * newZoom;

            this.requestRender();
        }, { passive: false });

        this.canvas.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            const pos = getCanvasCoords(e);
            if (this.onNodeContextCallback) {
                this.onNodeContextCallback({
                    pointer: { DOM: pos },
                    event: e
                });
            }
        });

        this.canvas.addEventListener('dblclick', (e) => {
            const pos = getCanvasCoords(e);
            const world = this.screenToWorld(pos.x, pos.y);
            const n = this.findNodeAt(world.x, world.y);
            if (n) {
                n.fixed = !n.fixed;
                this.requestRender();
            }
        });
    }

    zoom(delta) {
        const factor = delta > 0 ? 1.25 : 0.8;
        const newZoom = Math.min(Math.max(this.camera.zoom * factor, 0.1), 6.0);
        this.camera.zoom = newZoom;
        this.requestRender();
    }

    fitView() {
        if (this.nodes.size === 0) {
            this.camera = { x: 0, y: 0, zoom: 1 };
            this.requestRender();
            return;
        }

        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const n of this.nodes.values()) {
            minX = Math.min(minX, n.x - n.radius);
            maxX = Math.max(maxX, n.x + n.radius);
            minY = Math.min(minY, n.y - n.radius);
            maxY = Math.max(maxY, n.y + n.radius);
        }

        const graphW = Math.max(maxX - minX + 120, 200);
        const graphH = Math.max(maxY - minY + 120, 200);

        const zoomX = this.width / graphW;
        const zoomY = this.height / graphH;
        this.camera.zoom = Math.min(zoomX, zoomY, 1.2);

        const centerX = (minX + maxX) / 2;
        const centerY = (minY + maxY) / 2;
        this.camera.x = -centerX * this.camera.zoom;
        this.camera.y = -centerY * this.camera.zoom;

        this.requestRender();
    }

    startSimulation() {
        const step = () => {
            let moved = false;
            const nodesArr = Array.from(this.nodes.values());

            if (this.layoutMode === 'hierarchy') {
                // In hierarchy mode, gently pull nodes to their tier grid position
                for (const n of nodesArr) {
                    if (n === this.dragNode || n.fixed) continue;
                    if (n.targetX !== undefined && n.targetY !== undefined) {
                        const dx = n.targetX - n.x;
                        const dy = n.targetY - n.y;
                        n.vx += dx * 0.05;
                        n.vy += dy * 0.05;
                    }
                }
            } else {
                // Radial / Force mode
                // Repulsion between nodes
                for (let i = 0; i < nodesArr.length; i++) {
                    const n1 = nodesArr[i];
                    if (n1 === this.dragNode || n1.fixed) continue;

                    for (let j = i + 1; j < nodesArr.length; j++) {
                        const n2 = nodesArr[j];
                        const dx = n2.x - n1.x;
                        const dy = n2.y - n1.y;
                        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
                        if (dist < 500) {
                            const force = (500 - dist) / dist * 0.18;
                            n1.vx -= dx * force;
                            n1.vy -= dy * force;
                            if (!n2.fixed && n2 !== this.dragNode) {
                                n2.vx += dx * force;
                                n2.vy += dy * force;
                            }
                        }
                    }
                    n1.vx -= n1.x * 0.001;
                    n1.vy -= n1.y * 0.001;
                }

                // Edges spring attraction
                for (const edge of this.edges) {
                    const n1 = this.nodes.get(edge.from);
                    const n2 = this.nodes.get(edge.to);
                    if (!n1 || !n2) continue;

                    const dx = n2.x - n1.x;
                    const dy = n2.y - n1.y;
                    const dist = Math.sqrt(dx * dx + dy * dy) || 1;
                    const desired = 220;
                    const force = (dist - desired) * 0.008;

                    if (!n1.fixed && n1 !== this.dragNode) {
                        n1.vx += (dx / dist) * force;
                        n1.vy += (dy / dist) * force;
                    }
                    if (!n2.fixed && n2 !== this.dragNode) {
                        n2.vx -= (dx / dist) * force;
                        n2.vy -= (dy / dist) * force;
                    }
                }
            }

            // Apply velocity & damping
            for (const n of nodesArr) {
                if (n === this.dragNode || n.fixed) continue;
                n.vx *= 0.85;
                n.vy *= 0.85;
                if (Math.abs(n.vx) > 0.05 || Math.abs(n.vy) > 0.05) {
                    n.x += n.vx;
                    n.y += n.vy;
                    moved = true;
                }
            }

            if (moved || this.renderPending) {
                this.render();
                this.renderPending = false;
            }

            requestAnimationFrame(step);
        };

        requestAnimationFrame(step);
    }

    requestRender() {
        this.renderPending = true;
    }

    render() {
        const ctx = this.ctx;
        ctx.clearRect(0, 0, this.width, this.height);

        ctx.save();
        ctx.translate(this.width / 2 + this.camera.x, this.height / 2 + this.camera.y);
        ctx.scale(this.camera.zoom, this.camera.zoom);

        // Draw Tier guide lanes in hierarchy mode
        if (this.layoutMode === 'hierarchy') {
            const tiers = [
                { y: -260, label: 'GATEWAYS & CORE ROUTERS' },
                { y: -90,  label: 'INFRASTRUCTURE & SERVERS' },
                { y: 120,  label: 'WORKSTATIONS & PCS' },
                { y: 320,  label: 'MOBILE, IOT & OTHER HOSTS' }
            ];
            tiers.forEach(t => {
                ctx.strokeStyle = 'rgba(42, 42, 64, 0.4)';
                ctx.setLineDash([8, 8]);
                ctx.beginPath();
                ctx.moveTo(-2500, t.y);
                ctx.lineTo(2500, t.y);
                ctx.stroke();
                ctx.setLineDash([]);

                ctx.font = '10px monospace';
                ctx.fillStyle = 'rgba(136, 136, 170, 0.35)';
                ctx.textAlign = 'left';
                ctx.fillText(`[ ${t.label} ]`, -800, t.y - 12);
            });
        }

        // 1. Draw Edges (Network cables)
        for (const edge of this.edges) {
            const n1 = this.nodes.get(edge.from);
            const n2 = this.nodes.get(edge.to);
            if (!n1 || !n2) continue;

            ctx.beginPath();
            ctx.moveTo(n1.x, n1.y);
            ctx.lineTo(n2.x, n2.y);

            const isSelectedEdge = this.selectedNodeId && (edge.from === this.selectedNodeId || edge.to === this.selectedNodeId);
            ctx.strokeStyle = isSelectedEdge ? '#00d4ff' : '#252538';
            ctx.lineWidth = isSelectedEdge ? 2.5 : 1.5;

            if (edge.dashes) {
                ctx.setLineDash([4, 4]);
            } else {
                ctx.setLineDash([]);
            }

            ctx.stroke();
            ctx.setLineDash([]);
        }

        // 2. Draw Nodes (Packet Tracer style)
        for (const node of this.nodes.values()) {
            const isSelected = this.selectedNodeId === node.id;
            const isHover = this.hoverNode === node;
            const r = node.radius + (isHover ? 3 : 0);

            ctx.save();
            ctx.translate(node.x, node.y);

            // Glow ring for selected/hover
            if (isSelected || isHover) {
                ctx.beginPath();
                ctx.arc(0, 0, r + 6, 0, Math.PI * 2);
                ctx.fillStyle = isSelected ? 'rgba(0, 212, 255, 0.25)' : 'rgba(255, 255, 255, 0.1)';
                ctx.fill();
            }

            // Node Body
            ctx.beginPath();
            if (node.style.shape === 'diamond') {
                ctx.moveTo(0, -r * 1.25);
                ctx.lineTo(r * 1.25, 0);
                ctx.lineTo(0, r * 1.25);
                ctx.lineTo(-r * 1.25, 0);
                ctx.closePath();
            } else if (node.style.shape === 'square') {
                ctx.rect(-r, -r, r * 2, r * 2);
            } else if (node.style.shape === 'triangle') {
                ctx.moveTo(0, -r * 1.2);
                ctx.lineTo(r, r);
                ctx.lineTo(-r, r);
                ctx.closePath();
            } else {
                ctx.arc(0, 0, r, 0, Math.PI * 2);
            }

            ctx.fillStyle = node.style.bg;
            ctx.fill();
            ctx.strokeStyle = isSelected ? '#ffffff' : node.style.color;
            ctx.lineWidth = isSelected ? 3 : 2;
            ctx.stroke();

            // Device Icon glyph inside node
            if (node.style.icon) {
                ctx.font = `${Math.round(r * 0.9)}px sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(node.style.icon, 0, 1);
            } else {
                // Inner core indicator
                ctx.beginPath();
                ctx.arc(0, 0, 4, 0, Math.PI * 2);
                ctx.fillStyle = node.style.color;
                ctx.fill();
            }

            // Node IP & Name Label (Packet Tracer Badge Style)
            const isRouter = node.type === 'router' || node.type === 'gateway';
            const primaryText = node.name ? node.name : node.ip;
            const subText = node.name ? node.ip : (node.style.label || '');

            // Truncate long vendor / hostname names cleanly
            const displayTitle = primaryText.length > 20 ? primaryText.substring(0, 18) + '…' : primaryText;

            ctx.font = 'bold 11px Inter, "Segoe UI", sans-serif';
            const titleWidth = ctx.measureText(displayTitle).width;
            ctx.font = '10px monospace';
            const subWidth = ctx.measureText(subText).width;
            const badgeW = Math.max(titleWidth, subWidth) + 16;
            const badgeH = subText ? 28 : 16;
            const badgeY = r + 8;

            // Rounded badge background for clarity
            ctx.fillStyle = 'rgba(10, 10, 15, 0.85)';
            ctx.strokeStyle = isSelected ? '#00d4ff' : 'rgba(42, 42, 64, 0.9)';
            ctx.lineWidth = 1;
            
            ctx.beginPath();
            ctx.roundRect(-badgeW / 2, badgeY, badgeW, badgeH, 4);
            ctx.fill();
            ctx.stroke();

            // Draw primary text (Host / Device Name)
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.font = 'bold 11px Inter, "Segoe UI", sans-serif';
            ctx.fillStyle = isSelected ? '#00d4ff' : (isRouter ? '#00d4ff' : '#ffffff');
            ctx.fillText(displayTitle, 0, badgeY + 3);

            // Draw sub text (IP Address)
            if (subText) {
                ctx.font = '10px monospace';
                ctx.fillStyle = '#8888aa';
                ctx.fillText(subText, 0, badgeY + 16);
            }

            ctx.restore();
        }

        ctx.restore();
    }

    downloadPNG(filename = 'toposcan-network.png') {
        const a = document.createElement('a');
        a.href = this.canvas.toDataURL('image/png');
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    static deviceFA(type) {
        const map = {
            router: 'fa-server',
            gateway: 'fa-door-open',
            server: 'fa-server',
            workstation: 'fa-desktop',
            printer: 'fa-print',
            phone: 'fa-mobile-alt',
            iot: 'fa-microchip',
            unknown: 'fa-question-circle'
        };
        return map[type] || map.unknown;
    }
}
