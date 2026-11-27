/**
 * ROOT.WORKS Multi-Stage Engine Benchmark Suite
 *
 * Replaces the arbitrary single-loop FPS crash test with a deterministic,
 * multi-stage benchmark that exercises the actual WASM + JS + Canvas pipeline
 * and collects frame-time percentiles, subsystem timings, and memory metrics.
 */

function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

function computeStats(samples) {
    const n = samples.length;
    if (n === 0) {
        return {
            frames: 0, fpsAvg: 0, fpsMin: 0, fpsMax: 0,
            msAvg: 0, msP50: 0, msP95: 0, msP99: 0, msMax: 0, msStdDev: 0,
            over16msPct: 0, over33msPct: 0
        };
    }

    let sum = 0;
    let minMs = Infinity;
    let maxMs = 0;
    let over16 = 0;
    let over33 = 0;

    for (let i = 0; i < n; i++) {
        const ms = samples[i];
        sum += ms;
        if (ms < minMs) minMs = ms;
        if (ms > maxMs) maxMs = ms;
        if (ms > 16.67) over16++;
        if (ms > 33.33) over33++;
    }

    const mean = sum / n;
    let sqDiff = 0;
    for (let i = 0; i < n; i++) {
        const d = samples[i] - mean;
        sqDiff += d * d;
    }
    const stdDev = Math.sqrt(sqDiff / n);

    const sorted = samples.slice().sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const p99 = percentile(sorted, 99);

    return {
        frames: n,
        fpsAvg: mean > 0 ? 1000 / mean : 0,
        fpsMin: maxMs > 0 ? 1000 / maxMs : 0,
        fpsMax: minMs > 0 ? 1000 / minMs : 0,
        msAvg: mean,
        msP50: p50,
        msP95: p95,
        msP99: p99,
        msMax: maxMs,
        msStdDev: stdDev,
        over16msPct: (over16 / n) * 100,
        over33msPct: (over33 / n) * 100
    };
}

function avgObj(arr, key) {
    if (arr.length === 0) return 0;
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i][key] || 0;
    return s / arr.length;
}

export class BenchmarkSuite {
    constructor(env) {
        this.env = env;
        this.active = false;
        this.complete = false;
        this.stageIdx = 0;
        this.stageElapsed = 0;
        this.inWarmup = true;
        this.lastFrameTs = 0;

        this.frameMsSamples = [];
        this.subSamples = [];
        this.stageResults = [];
        this.microResults = {};
        this.lastReport = null;

        this.currentMachines = 0;
        this.currentBeltItems = 0;
        this.currentRoutes = 0;

        // Per-frame subsystem timings populated by afac.html hooks
        this.timings = {
            updateMs: 0,
            renderMs: 0,
            tickMachinesMs: 0,
            updateBeltsMs: 0,
            powerNetMs: 0
        };

        this.stages = [
            {
                id: 'baseline',
                name: '1. Baseline (Empty World)',
                desc: 'Empty 1500x1500 map + canvas render',
                warmupSec: 1.0,
                sampleSec: 3.0,
                setup: () => this._setupEmptyWorld()
            },
            {
                id: 'wasm_machines',
                name: '2. WASM Machines & Power Grid',
                desc: '1,000 WASM Assemblers + 40 Generators + Wire Grid',
                warmupSec: 1.0,
                sampleSec: 4.0,
                setup: () => this._setupMachinesAndPower(1000)
            },
            {
                id: 'wasm_belts',
                name: '3. WASM Belt Logistics',
                desc: '100 Belt Routes (2,000 tiles) + 1,500 Belt Items',
                warmupSec: 1.0,
                sampleSec: 4.0,
                setup: () => this._setupBelts(100, 20, 1500)
            },
            {
                id: 'combined_megafactory',
                name: '4. Combined Mega-Factory',
                desc: '1,000 WASM Machines + 1,500 WASM Belt Items + Power + Render',
                warmupSec: 1.0,
                sampleSec: 5.0,
                setup: () => {
                    this._setupMachinesAndPower(1000);
                    this._setupBelts(100, 20, 1500, false);
                }
            }
        ];
    }

    start() {
        if (!confirm(
            "START BENCHMARK SUITE?\n\n" +
            "This will ERASE your current world and run 4 deterministic stages (~20s total) " +
            "measuring FPS, frame-time percentiles (p50/p95/p99), WASM subsystem timings, and grid rebuilds.\n\n" +
            "Make sure you save your game first!"
        )) return false;

        this.active = true;
        this.complete = false;
        this.stageIdx = 0;
        this.stageResults = [];
        this.microResults = {};
        this.lastReport = null;
        this.lastFrameTs = performance.now();

        this.env.closeAllMenus();
        const ui = document.getElementById('benchmark-ui');
        const res = document.getElementById('bench-result');
        if (ui) ui.style.display = 'block';
        if (res) res.style.display = 'none';

        this._beginStage(0);
        return true;
    }

    stop() {
        this.active = false;
        this.complete = false;
        const ui = document.getElementById('benchmark-ui');
        if (ui) ui.style.display = 'none';
    }

    _resetWorld() {
        const e = this.env;
        e.worldMap.fill(1);
        for (const n of e.NETWORKS) e.mapPipes[n].fill(0);
        if (e.hasPipeMap) e.hasPipeMap.fill(0);

        e.setActiveMachines([]);
        e.setItemsOnBelts([]);
        e.setActiveRoutes([]);
        e.setFloatingTexts([]);

        if (e.gameState.clear_machines) e.gameState.clear_machines();
        if (e.gameState.clear_belt_items) e.gameState.clear_belt_items();

        e.player.x = Math.floor(e.WORLD_SIZE / 2);
        e.player.y = Math.floor(e.WORLD_SIZE / 2);

        this.currentMachines = 0;
        this.currentBeltItems = 0;
        this.currentRoutes = 0;
    }

    _setupEmptyWorld() {
        this._resetWorld();
        this.env.markGridsDirty();
    }

    _setupMachinesAndPower(machineCount) {
        this._resetWorld();
        const e = this.env;
        const machines = e.getActiveMachines();
        const cx = Math.floor(e.WORLD_SIZE / 2);
        const cy = Math.floor(e.WORLD_SIZE / 2);

        // Deterministic grid of 3x3 assemblers (4-tile pitch) around player
        const cols = 40;
        const startX = cx - Math.floor((cols * 4) / 2);
        const startY = cy - Math.floor((Math.ceil(machineCount / cols) * 4) / 2);

        const assemblerDef = e.MACHINE_DEFS['machine_assembler'];
        const genDef = e.MACHINE_DEFS['machine_generator'];

        for (let i = 0; i < machineCount; i++) {
            const col = i % cols;
            const row = Math.floor(i / cols);
            const sx = startX + col * 4;
            const sy = startY + row * 4;
            const mId = machines.length;

            const m = {
                id: mId,
                type: 'machine_assembler',
                def: assemblerDef,
                rotIndex: 0,
                x: sx,
                y: sy,
                timer: 0,
                underlying: new Uint16Array(9).fill(1),
                inv: { bronze_plate: 99999, bronze_gear: 99999 },
                outBuffer: {},
                energy: 99999
            };
            machines.push(m);
            for (let y = 0; y < 3; y++) {
                for (let x = 0; x < 3; x++) {
                    e.worldMap[(sy + y) * e.WORLD_SIZE + (sx + x)] = 50000 + mId;
                }
            }
            // Connect every machine row with wire_map along sy + 3
            for (let x = 0; x < 4; x++) {
                const wx = sx + x;
                const wy = sy + 3;
                e.mapPipes['wire'][wy * e.WORLD_SIZE + wx] = 1;
                if (e.hasPipeMap) e.hasPipeMap[wy * e.WORLD_SIZE + wx] = 1;
            }
            e.precompileMachine(m);
            this.currentMachines++;
        }

        // Vertical wire spine connecting all rows + 40 coal generators
        const spineX = startX - 1;
        const totalRows = Math.ceil(machineCount / cols);
        for (let y = startY; y <= startY + totalRows * 4; y++) {
            e.mapPipes['wire'][y * e.WORLD_SIZE + spineX] = 1;
            if (e.hasPipeMap) e.hasPipeMap[y * e.WORLD_SIZE + spineX] = 1;
        }
        for (let g = 0; g < 40; g++) {
            const gx = spineX - 6;
            const gy = startY + g * 6;
            const mId = machines.length;
            const m = {
                id: mId,
                type: 'machine_generator',
                def: genDef,
                rotIndex: 0,
                x: gx,
                y: gy,
                timer: 0,
                underlying: new Uint16Array(25).fill(1),
                inv: { coal: 99999 },
                outBuffer: {},
                energy: 50000
            };
            machines.push(m);
            for (let y = 0; y < 5; y++) {
                for (let x = 0; x < 5; x++) {
                    e.worldMap[(gy + y) * e.WORLD_SIZE + (gx + x)] = 50000 + mId;
                }
            }
            // Connect generator to spine
            for (let wx = gx + 5; wx <= spineX; wx++) {
                e.mapPipes['wire'][gy * e.WORLD_SIZE + wx] = 1;
                if (e.hasPipeMap) e.hasPipeMap[gy * e.WORLD_SIZE + wx] = 1;
            }
            e.precompileMachine(m);
            this.currentMachines++;
        }

        e.markGridsDirty();
    }

    _setupBelts(routeCount, routeLen, itemCount, resetFirst = true) {
        if (resetFirst) this._resetWorld();
        const e = this.env;
        const cx = Math.floor(e.WORLD_SIZE / 2);
        const cy = Math.floor(e.WORLD_SIZE / 2);

        // Place belt routes in a clean block offset below/near center
        const startX = cx - Math.floor(routeLen / 2);
        const startY = cy + (resetFirst ? -Math.floor(routeCount / 2) : 65);

        const routeIds = [];
        for (let r = 0; r < routeCount; r++) {
            const ry = startY + r;
            const flatPath = [];
            for (let t = 0; t < routeLen; t++) {
                const tx = startX + t;
                e.mapPipes['iron'][ry * e.WORLD_SIZE + tx] = 1;
                if (e.hasPipeMap) e.hasPipeMap[ry * e.WORLD_SIZE + tx] = 1;
                flatPath.push(tx, ry);
            }
            const rustId = e.gameState.register_route(new Uint16Array(flatPath));
            routeIds.push(rustId);
            this.currentRoutes++;
        }

        const ironOreId = e.ITEM_TO_ID['iron_ore'] || 1;
        let spawned = 0;
        for (let pos = 0; pos < routeLen && spawned < itemCount; pos++) {
            for (let r = 0; r < routeIds.length && spawned < itemCount; r++) {
                e.gameState.spawn_belt_item(ironOreId, 1, routeIds[r], pos);
                spawned++;
                this.currentBeltItems++;
            }
        }
    }

    _runGridMicroBenchmarks() {
        const e = this.env;
        const iters = 10;

        const pTimes = [];
        for (let i = 0; i < iters; i++) {
            const t0 = performance.now();
            e.rebuildPowerGrids();
            pTimes.push(performance.now() - t0);
        }

        const dTimes = [];
        for (let i = 0; i < iters; i++) {
            const t0 = performance.now();
            e.rebuildDataGrids();
            dTimes.push(performance.now() - t0);
        }

        const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
        this.microResults = {
            iterations: iters,
            powerGridRebuildAvgMs: +avg(pTimes).toFixed(3),
            powerGridRebuildMaxMs: +Math.max(...pTimes).toFixed(3),
            dataGridRebuildAvgMs: +avg(dTimes).toFixed(3),
            dataGridRebuildMaxMs: +Math.max(...dTimes).toFixed(3)
        };
    }

    _beginStage(idx) {
        this.stageIdx = idx;
        this.stageElapsed = 0;
        this.inWarmup = true;
        this.frameMsSamples = [];
        this.subSamples = [];
        this.stages[idx].setup();
        this.lastFrameTs = performance.now();
    }

    recordFrame() {
        if (!this.active || this.complete) return;

        const now = performance.now();
        const rawMs = now - this.lastFrameTs;
        this.lastFrameTs = now;

        // Ignore huge tab-switch pauses (>500ms) from skewing stage timer
        const clampedSec = Math.min(rawMs, 500) / 1000;
        this.stageElapsed += clampedSec;

        const stage = this.stages[this.stageIdx];
        if (this.inWarmup) {
            if (this.stageElapsed >= stage.warmupSec) {
                this.inWarmup = false;
                this.stageElapsed = 0;
            }
        } else {
            this.frameMsSamples.push(rawMs);
            this.subSamples.push({ ...this.timings });

            if (this.stageElapsed >= stage.sampleSec) {
                const stats = computeStats(this.frameMsSamples);
                this.stageResults.push({
                    id: stage.id,
                    name: stage.name,
                    desc: stage.desc,
                    entities: {
                        machines: this.currentMachines,
                        beltItems: this.currentBeltItems,
                        routes: this.currentRoutes
                    },
                    ...stats,
                    subsystems: {
                        updateMs: +avgObj(this.subSamples, 'updateMs').toFixed(3),
                        renderMs: +avgObj(this.subSamples, 'renderMs').toFixed(3),
                        tickMachinesMs: +avgObj(this.subSamples, 'tickMachinesMs').toFixed(3),
                        updateBeltsMs: +avgObj(this.subSamples, 'updateBeltsMs').toFixed(3),
                        powerNetMs: +avgObj(this.subSamples, 'powerNetMs').toFixed(3)
                    }
                });

                if (stage.id === 'combined_megafactory') {
                    this._runGridMicroBenchmarks();
                }

                if (this.stageIdx + 1 < this.stages.length) {
                    this._beginStage(this.stageIdx + 1);
                } else {
                    this._finishSuite();
                    return;
                }
            }
        }

        this._updateLiveUI();
    }

    _updateLiveUI() {
        const statsEl = document.getElementById('bench-stats');
        if (!statsEl) return;

        const stage = this.stages[this.stageIdx];
        const total = this.inWarmup ? stage.warmupSec : stage.sampleSec;
        const pct = Math.min(100, (this.stageElapsed / total) * 100).toFixed(0);
        const recent = this.frameMsSamples.slice(-30);
        const recentAvg = recent.length > 0 ? recent.reduce((a, b) => a + b, 0) / recent.length : 16.67;
        const liveFps = recentAvg > 0 ? 1000 / recentAvg : 60;

        statsEl.innerHTML =
            `<div style="color:#ffd700; font-weight:bold; margin-bottom:6px;">Stage ${this.stageIdx + 1}/${this.stages.length}: ${stage.name}</div>` +
            `<div style="font-size:13px; color:#bbb; margin-bottom:10px;">${stage.desc}</div>` +
            `<div style="background:#222; border:1px solid #444; height:12px; border-radius:6px; overflow:hidden; margin-bottom:10px;">` +
            `<div style="width:${pct}%; height:100%; background:${this.inWarmup ? '#ff9800' : '#4caf50'};"></div></div>` +
            `Phase: <b>${this.inWarmup ? 'WARMUP' : 'SAMPLING'}</b> (${this.stageElapsed.toFixed(1)}s / ${total.toFixed(1)}s) | ` +
            `Live FPS: <span style="color:${liveFps < 30 ? '#f44336' : '#4caf50'}; font-weight:bold;">${Math.round(liveFps)}</span> (${recentAvg.toFixed(2)} ms)<br>` +
            `<span style="font-size:13px; color:#aaa;">WASM Machines: ${this.currentMachines} | WASM Belt Items: ${this.currentBeltItems} | Routes: ${this.currentRoutes}</span>`;
    }

    _finishSuite() {
        this.complete = true;
        this.active = false;

        const e = this.env;
        const memInfo = performance.memory ? {
            usedJSHeapMB: +(performance.memory.usedJSHeapSize / 1048576).toFixed(2),
            totalJSHeapMB: +(performance.memory.totalJSHeapSize / 1048576).toFixed(2)
        } : null;

        this.lastReport = {
            timestamp: new Date().toISOString(),
            environment: {
                userAgent: navigator.userAgent,
                cores: navigator.hardwareConcurrency || null,
                canvas: `${e.canvas.width}x${e.canvas.height}`,
                wasmMemoryMB: +(e.wasm.memory.buffer.byteLength / 1048576).toFixed(2),
                jsMemory: memInfo
            },
            stages: this.stageResults,
            gridRebuildMicroBench: this.microResults
        };

        this._renderResultsUI();
    }

    _renderResultsUI() {
        const resEl = document.getElementById('bench-result');
        const statsEl = document.getElementById('bench-stats');
        if (!resEl || !statsEl) return;

        statsEl.innerHTML = `<span style="color:#4caf50; font-weight:bold;">All ${this.stages.length} benchmark stages completed.</span>`;
        resEl.style.display = 'block';

        const rows = this.stageResults.map(s => `
            <tr>
                <td style="text-align:left; padding:6px 8px; border-bottom:1px solid #333;">${s.name}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333; color:${s.fpsAvg < 30 ? '#f44336' : '#4caf50'}; font-weight:bold;">${s.fpsAvg.toFixed(1)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333;">${s.msP50.toFixed(2)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333;">${s.msP95.toFixed(2)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333; color:${s.msP99 > 33.33 ? '#ff9800' : '#ddd'};">${s.msP99.toFixed(2)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333;">${s.msMax.toFixed(2)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333;">${s.subsystems.updateMs.toFixed(2)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333;">${s.subsystems.renderMs.toFixed(2)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333;">${s.subsystems.tickMachinesMs.toFixed(2)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333;">${s.subsystems.updateBeltsMs.toFixed(2)}</td>
                <td style="padding:6px 8px; border-bottom:1px solid #333;">${s.over16msPct.toFixed(1)}%</td>
            </tr>
        `).join('');

        const m = this.microResults;
        const env = this.lastReport.environment;
        const heapTxt = env.jsMemory ? ` | JS Heap: ${env.jsMemory.usedJSHeapMB} MB` : '';

        const tableEl = document.getElementById('bench-table-wrap');
        if (tableEl) {
            tableEl.innerHTML = `
                <table style="width:100%; border-collapse:collapse; font-size:12px; font-family:monospace; margin-top:10px;">
                    <thead>
                        <tr style="background:#222; color:#ffd700;">
                            <th style="text-align:left; padding:6px 8px;">Stage</th>
                            <th style="padding:6px 8px;">Avg FPS</th>
                            <th style="padding:6px 8px;">p50 (ms)</th>
                            <th style="padding:6px 8px;">p95 (ms)</th>
                            <th style="padding:6px 8px;">p99 (ms)</th>
                            <th style="padding:6px 8px;">Max (ms)</th>
                            <th style="padding:6px 8px;">Update</th>
                            <th style="padding:6px 8px;">Render</th>
                            <th style="padding:6px 8px;">WASM Mach</th>
                            <th style="padding:6px 8px;">WASM Belt</th>
                            <th style="padding:6px 8px;">&gt;16.7ms</th>
                        </tr>
                    </thead>
                    <tbody>${rows}</tbody>
                </table>
                <div style="margin-top:12px; font-size:12px; color:#ccc; text-align:left; background:#181818; padding:10px; border-radius:6px; border:1px solid #333;">
                    <b>Grid Rebuild Micro-Benchmark (${m.iterations} iters @ 1,040 machines):</b>
                    Power Grid Avg: <b>${m.powerGridRebuildAvgMs} ms</b> (Max ${m.powerGridRebuildMaxMs} ms) |
                    Data Grid Avg: <b>${m.dataGridRebuildAvgMs} ms</b> (Max ${m.dataGridRebuildMaxMs} ms)<br>
                    <b>Environment:</b> Canvas ${env.canvas} | Cores: ${env.cores || '?'} | WASM Mem: ${env.wasmMemoryMB} MB${heapTxt}
                </div>
            `;
        }
    }

    copyJson() {
        if (!this.lastReport) return;
        const txt = JSON.stringify(this.lastReport, null, 2);
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(txt);
        }
    }

    downloadJson() {
        if (!this.lastReport) return;
        const blob = new Blob([JSON.stringify(this.lastReport, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `rootworks-benchmark-${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
    }
}
