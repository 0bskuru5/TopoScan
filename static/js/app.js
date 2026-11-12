/**
 * TopoScan — Main Application Logic
 */
(function () {
    'use strict';

    /* ================================================================== */
    /*  DOM references                                                     */
    /* ================================================================== */
    const $ = (sel) => document.querySelector(sel);
    const interfaceSelect  = $('#interface-select');
    const subnetInput      = $('#subnet-input');
    const btnScan          = $('#btn-scan');
    const btnFit           = $('#btn-fit');
    const btnZoomIn        = $('#btn-zoom-in');
    const btnZoomOut       = $('#btn-zoom-out');
    const btnLayout        = $('#btn-layout');
    const btnExport        = $('#btn-export');
    const btnClear         = $('#btn-clear');
    const deviceListEl     = $('#device-list');
    const deviceCountEl    = $('#device-count');
    const canvasOverlay    = $('#canvas-overlay');
    const detailSidebar    = $('#detail-sidebar');
    const btnCloseDetail   = $('#btn-close-detail');
    const statusIndicator  = $('#status-indicator');
    const statusText       = $('#status-text');
    const statusStats      = $('#status-stats');
    const progressBar      = $('#progress-bar');
    const contextMenu      = $('#context-menu');

    /* Detail pane fields */
    const detailIP       = $('#detail-ip');
    const detailMAC      = $('#detail-mac');
    const detailHostname = $('#detail-hostname');
    const detailVendor   = $('#detail-vendor');
    const detailOS       = $('#detail-os');
    const detailType     = $('#detail-type');
    const detailPorts    = $('#detail-ports');
    const detailIcon     = $('#detail-icon');

    /* ================================================================== */
    /*  State                                                              */
    /* ================================================================== */
    let topo;            // TopologyGraph instance
    let socket;          // Socket.IO client
    let devices = {};    // ip → device dict
    let scanning = false;
    let contextNodeId = null;

    /* ================================================================== */
    /*  Initialise                                                         */
    /* ================================================================== */
    function init() {
        topo = new TopologyGraph($('#topology-canvas'));
        connectSocket();
        loadInterfaces();
        loadPreviousResults();
        bindEvents();
    }

    async function loadPreviousResults() {
        try {
            const res = await fetch('/api/results');
            const data = await res.json();
            if (data && data.topology && data.topology.nodes && data.topology.nodes.length > 0) {
                renderTopology(data);
                setStatus('success', `Loaded previous scan (${data.topology.nodes.length} devices)`);
            }
        } catch (e) {
            console.log(e);
        }
    }

    /* ================================================================== */
    /*  Socket.IO                                                          */
    /* ================================================================== */
    function connectSocket() {
        if (typeof io === 'undefined') {
            console.warn('[TopoScan] Socket.IO client library not loaded, using HTTP polling fallback.');
            return;
        }
        socket = io({ transports: ['websocket', 'polling'] });

        socket.on('connect', () => {
            console.log('[TopoScan] Socket.IO connected');
        });

        socket.on('scan_progress', (data) => {
            updateProgress(data);
        });

        socket.on('device_found', (dev) => {
            addDevice(dev);
        });

        socket.on('scan_complete', (data) => {
            onScanComplete(data);
        });

        socket.on('scan_error', (data) => {
            setStatus('error', data.message || 'Scan error');
            setScanActive(false);
        });
    }

    /* ================================================================== */
    /*  API calls                                                          */
    /* ================================================================== */
    async function loadInterfaces() {
        try {
            const res = await fetch('/api/interfaces');
            const data = await res.json();
            const ifaces = data.interfaces || data || [];
            interfaceSelect.innerHTML = '';
            if (!ifaces.length) {
                interfaceSelect.innerHTML = '<option value="">No interfaces found</option>';
                return;
            }
            ifaces.forEach(iface => {
                const opt = document.createElement('option');
                opt.value = iface.subnet || '';
                opt.textContent = `${iface.name} — ${iface.subnet || 'no subnet'}`;
                interfaceSelect.appendChild(opt);
            });
            // Auto-fill subnet from first interface
            if (ifaces[0].subnet) subnetInput.value = ifaces[0].subnet;
        } catch (e) {
            console.error('[TopoScan] Failed to load interfaces', e);
            interfaceSelect.innerHTML = '<option value="">Error loading</option>';
        }
    }

    async function startScan() {
        const subnet = subnetInput.value.trim();
        if (!subnet) {
            subnetInput.focus();
            subnetInput.classList.add('shake');
            setTimeout(() => subnetInput.classList.remove('shake'), 500);
            return;
        }
        if (scanning) return;

        setScanActive(true);
        setStatus('scanning', 'Starting scan...');
        setProgress(0);
        clearDevices();
        if (topo && typeof topo.clear === 'function') {
            topo.clear();
        }
        canvasOverlay.classList.add('hidden');

        try {
            const res = await fetch('/api/scan', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ subnet })
            });
            const data = await res.json();

            if (!res.ok) {
                setStatus('error', data.error || 'Scan failed');
                setScanActive(false);
                return;
            }

            // If the response includes topology directly (non-streaming fallback)
            if (data.topology) {
                renderTopology(data);
                setScanActive(false);
            } else {
                // Poll until complete
                pollScanStatus();
            }
        } catch (e) {
            console.error('[TopoScan] Scan error', e);
            setStatus('error', 'Connection error');
            setScanActive(false);
        }
    }

    async function pollScanStatus() {
        const interval = setInterval(async () => {
            try {
                const res = await fetch('/api/scan/status');
                const status = await res.json();
                updateProgress(status);

                if (status.phase === 'done' || status.percent >= 100 || (status.phase === 'idle' && status.hosts_found > 0)) {
                    clearInterval(interval);
                    const resResults = await fetch('/api/results');
                    const resultsData = await resResults.json();
                    onScanComplete(resultsData);
                } else if (status.phase === 'error') {
                    clearInterval(interval);
                    setStatus('error', status.message || 'Scan error');
                    setScanActive(false);
                }
            } catch (err) {
                console.error(err);
            }
        }, 1000);
    }

    /* ================================================================== */
    /*  Scan lifecycle                                                     */
    /* ================================================================== */
    function updateProgress(data) {
        const pct = data.percent || 0;
        setProgress(pct);
        setStatus('scanning', data.message || `Scanning... ${pct}%`);
    }

    function onScanComplete(data) {
        setScanActive(false);
        if (data && data.topology) {
            renderTopology(data);
        }
        const count = Object.keys(devices).length;
        setStatus('success', `Scan complete — ${count} device${count !== 1 ? 's' : ''} found`);
        setProgress(100);
        if (topo && topo.fitView) setTimeout(() => topo.fitView(), 200);
    }

    function renderTopology(data) {
        const results = data.hosts || data.results || data.devices || [];
        const topology = data.topology || {};

        // Register devices
        results.forEach(dev => {
            devices[dev.ip] = dev;
            if (topo && topo.deviceData) topo.deviceData[dev.ip] = dev;
        });

        // Load graph
        if (topo && typeof topo.loadTopology === 'function') {
            topo.loadTopology(topology);
        }

        // Rebuild sidebar list
        refreshDeviceList();
        canvasOverlay.classList.add('hidden');
    }

    function addDevice(dev) {
        devices[dev.ip] = dev;
        if (topo && typeof topo.addNode === 'function') {
            topo.addNode(dev);

            // If backend tells us about edges, add them
            if (dev.gateway) {
                topo.addEdge(dev.gateway, dev.ip, {
                    dashes: dev.connection === 'wireless'
                });
            }
        }

        appendDeviceListItem(dev);
        deviceCountEl.textContent = Object.keys(devices).length;
        canvasOverlay.classList.add('hidden');
    }

    /* ================================================================== */
    /*  Device list sidebar                                                */
    /* ================================================================== */
    function clearDevices() {
        devices = {};
        deviceListEl.innerHTML = '';
        deviceCountEl.textContent = '0';
    }

    function refreshDeviceList() {
        deviceListEl.innerHTML = '';
        const sorted = Object.values(devices).sort((a, b) => {
            return ipToNum(a.ip) - ipToNum(b.ip);
        });
        sorted.forEach(dev => appendDeviceListItem(dev));
        deviceCountEl.textContent = sorted.length;
    }

    function appendDeviceListItem(dev) {
        // Remove empty-state if present
        const empty = deviceListEl.querySelector('.empty-state');
        if (empty) empty.remove();

        const existing = deviceListEl.querySelector(`[data-ip="${dev.ip}"]`);
        if (existing) existing.remove();

        const fa = TopologyGraph.deviceFA(dev.device_type || 'unknown');
        const typeClass = `type-${dev.device_type || 'unknown'}`;
        const item = document.createElement('div');
        item.className = 'device-item';
        item.dataset.ip = dev.ip;
        item.innerHTML = `
            <div class="device-item-icon ${typeClass}"><i class="fas ${fa}"></i></div>
            <div class="device-item-info">
                <div class="device-item-ip">${dev.ip}</div>
                <div class="device-item-meta">${dev.vendor || dev.hostname || dev.device_type || ''}</div>
            </div>
        `;
        item.addEventListener('click', () => showDeviceDetail(dev.ip));
        deviceListEl.appendChild(item);
    }

    /* ================================================================== */
    /*  Device detail right sidebar                                        */
    /* ================================================================== */
    function showDeviceDetail(ip) {
        const dev = devices[ip] || (topo && topo.deviceData ? topo.deviceData[ip] : null);
        if (!dev) return;

        // Highlight in list
        deviceListEl.querySelectorAll('.device-item').forEach(el => el.classList.remove('active'));
        const active = deviceListEl.querySelector(`[data-ip="${ip}"]`);
        if (active) active.classList.add('active');

        // Select in graph
        if (topo && topo.network) topo.network.selectNodes([ip]);

        // Populate detail pane
        const fa = TopologyGraph.deviceFA(dev.device_type || 'unknown');
        detailIcon.className = `fas ${fa} detail-device-icon type-${dev.device_type || 'unknown'}`;
        detailIP.textContent       = dev.ip || '—';
        detailMAC.textContent      = dev.mac || '—';
        detailHostname.textContent = dev.hostname || '—';
        detailVendor.textContent   = dev.vendor || '—';
        detailOS.textContent       = dev.os || '—';
        detailType.textContent     = dev.device_type || 'unknown';

        // Ports
        const ports = dev.open_ports || [];
        if (ports.length) {
            detailPorts.innerHTML = ports.map(p => {
                const label = typeof p === 'object' ? `${p.port}/${p.proto} ${p.service || ''}` : p;
                return `<span class="port-tag">${label}</span>`;
            }).join('');
        } else {
            detailPorts.innerHTML = '<span style="color:var(--text-muted)">No open ports</span>';
        }

        detailSidebar.classList.remove('closed');
    }

    function closeDetail() {
        detailSidebar.classList.add('closed');
        deviceListEl.querySelectorAll('.device-item').forEach(el => el.classList.remove('active'));
        if (topo && topo.network) topo.network.unselectAll();
    }

    /* ================================================================== */
    /*  Context menu                                                       */
    /* ================================================================== */
    function showContextMenu(x, y, nodeId) {
        contextNodeId = nodeId;
        contextMenu.style.left = x + 'px';
        contextMenu.style.top  = y + 'px';
        contextMenu.classList.remove('hidden');
    }
    function hideContextMenu() {
        contextMenu.classList.add('hidden');
        contextNodeId = null;
    }

    function handleContextAction(action) {
        if (!contextNodeId) return;
        const dev = devices[contextNodeId];
        switch (action) {
            case 'copy-ip':
                navigator.clipboard.writeText(contextNodeId).then(() => {
                    setStatus('success', `Copied ${contextNodeId}`);
                });
                break;
            case 'view-ports':
                if (dev) showDeviceDetail(contextNodeId);
                break;
            case 'rescan':
                setStatus('scanning', `Rescanning ${contextNodeId}...`);
                // Could POST to a per-device rescan endpoint if backend supports it
                break;
        }
        hideContextMenu();
    }

    /* ================================================================== */
    /*  Event binding                                                      */
    /* ================================================================== */
    function bindEvents() {
        btnScan.addEventListener('click', startScan);
        if (btnZoomIn) {
            btnZoomIn.addEventListener('click', () => { if (topo && topo.zoom) topo.zoom(1); });
        }
        if (btnZoomOut) {
            btnZoomOut.addEventListener('click', () => { if (topo && topo.zoom) topo.zoom(-1); });
        }
        btnFit.addEventListener('click', () => { if (topo && topo.fitView) topo.fitView(); });
        if (btnLayout) {
            btnLayout.addEventListener('click', () => {
                if (topo && topo.toggleLayout) {
                    const mode = topo.toggleLayout();
                    btnLayout.querySelector('span').textContent = mode === 'hierarchy' ? 'Hierarchy' : 'Radial';
                    setStatus('idle', `Switched layout to ${mode}`);
                }
            });
        }
        btnExport.addEventListener('click', () => { if (topo && topo.downloadPNG) topo.downloadPNG(); });
        btnClear.addEventListener('click', () => {
            if (topo && topo.clear) topo.clear();
            clearDevices();
            closeDetail();
            canvasOverlay.classList.remove('hidden');
            setStatus('idle', 'Ready');
            setProgress(0);
        });
        btnCloseDetail.addEventListener('click', closeDetail);

        // Interface selector updates subnet field
        interfaceSelect.addEventListener('change', () => {
            if (interfaceSelect.value) subnetInput.value = interfaceSelect.value;
        });

        // Enter key in subnet input triggers scan
        subnetInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') startScan();
        });

        if (topo && topo.network) {
            // Graph node click → detail
            topo.network.on('click', (params) => {
                hideContextMenu();
                if (params.nodes.length) {
                    showDeviceDetail(params.nodes[0]);
                }
            });

            // Right-click context menu
            topo.network.on('oncontext', (params) => {
                params.event.preventDefault();
                const nodeId = topo.network.getNodeAt(params.pointer.DOM);
                if (nodeId) {
                    showContextMenu(params.event.pageX, params.event.pageY, nodeId);
                } else {
                    hideContextMenu();
                }
            });
        }

        // Hide context menu on click elsewhere
        document.addEventListener('click', (e) => {
            if (!contextMenu.contains(e.target)) hideContextMenu();
        });

        // Context menu item clicks
        contextMenu.querySelectorAll('.context-menu-item').forEach(el => {
            el.addEventListener('click', () => handleContextAction(el.dataset.action));
        });
    }

    /* ================================================================== */
    /*  UI helpers                                                         */
    /* ================================================================== */
    function setScanActive(active) {
        scanning = active;
        btnScan.classList.toggle('scanning', active);
        const loadingSpan = btnScan.querySelector('.btn-loading');
        const labelSpan   = btnScan.querySelector('.btn-label');
        if (active) {
            loadingSpan.classList.remove('hidden');
            labelSpan.classList.add('hidden');
        } else {
            loadingSpan.classList.add('hidden');
            labelSpan.classList.remove('hidden');
        }
    }

    function setStatus(state, message) {
        statusIndicator.className = `status-indicator ${state}`;
        statusText.textContent = message;
    }

    function setProgress(pct) {
        progressBar.style.width = Math.min(100, Math.max(0, pct)) + '%';
    }

    function ipToNum(ip) {
        return ip.split('.').reduce((acc, oct) => (acc << 8) + parseInt(oct, 10), 0) >>> 0;
    }

    /* ================================================================== */
    /*  Boot                                                               */
    /* ================================================================== */
    document.addEventListener('DOMContentLoaded', init);
})();
