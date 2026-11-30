import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { promisify } from "node:util"
import { gunzipSync, gzip } from "node:zlib"
import type { ActorDatabase, ActorResource } from "terse-sdk/actor"
import {
    createKernel,
    decodeSnapshot,
    directBackend,
    encodeSnapshot,
    fetchDistro,
    loadKernelModule,
    type ExecResult,
    type KernelHandle,
    type KernelSnapshot,
} from "unkernel"
import { ShellSession, type SessionEvents } from "./ShellSession.js"

// Claude Code needs about 360 MB unpacked, and without a data disk the root file system lives in this RAM.
const MEMORY_MIB = 2048
const DISTRO = "debian"
// Guest monotonic time, which a restore continues from the snapshot, so dormancy doesn't eat into it.
const SHELL_DETACH_TIMEOUT_MS = 10 * 60_000
// An idle Debian guest uses a few percent of a host core for timers; real work is well above this.
const BUSY_CPU_SHARE = 0.15
const gzipAsync = promisify(gzip)

// The actor is bundled, so unkernel can't find its wasm or package.json next to its own entry; resolve them from node_modules.
const require = createRequire(import.meta.url)
const kernelModule = loadKernelModule(readFileSync(require.resolve("unkernel/unkernel.wasm")))
const { version: unkernelVersion } = require("unkernel/package.json") as { version: string }
const distroPath = fetchDistro(DISTRO, { releaseUrl: `https://github.com/pithings/unkernel/releases/download/v${unkernelVersion}/` })

export type ShellSize = { cols: number; rows: number }

export class UnkernelVM implements ActorResource {
    private _vm: KernelHandle | undefined
    private readonly sessions = new Map<string, ShellSession>()
    private readonly sessionEvents: SessionEvents
    private outputSinceCheck = false
    private baseline = { cpuMicros: 0, at: 0, io: 0 }

    constructor(
        private readonly db: ActorDatabase,
        events: SessionEvents,
    ) {
        this.sessionEvents = {
            output: (session, data) => {
                this.outputSinceCheck = true
                return events.output(session, data)
            },
            ended: (session, end) => {
                this.sessions.delete(session)
                return events.ended(session, end)
            },
        }
    }

    get vm(): KernelHandle {
        if (this._vm === undefined) throw new Error("VM not running")
        return this._vm
    }

    async onResume(): Promise<void> {
        this.db.exec("CREATE TABLE IF NOT EXISTS machine_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data BLOB NOT NULL, taken_at INTEGER NOT NULL)")
        this.db.exec("CREATE TABLE IF NOT EXISTS shell_session (name TEXT PRIMARY KEY, tty_id TEXT NOT NULL, scrollback TEXT NOT NULL)")
        const [row] = this.db.exec<{ data: Uint8Array }>("SELECT data FROM machine_snapshot WHERE id = 1")
        if (row === undefined) {
            this._vm = await boot()
            console.log(`booted a fresh ${DISTRO} kernel`)
            return
        }
        const snap = decodeSnapshot(new Uint8Array(gunzipSync(row.data)))
        this._vm = await boot(snap)
        console.log(`restored kernel from a ${row.data.byteLength} byte snapshot with ${snap.ttys?.length ?? 0} shells`)
        await this.reattach(snap)
    }

    async onGracefulShutdown(): Promise<void> {
        await this.vm.snapshot({ commit: snap => this.save(snap) })
        this._vm = undefined
        this.sessions.clear()
    }

    async open(name: string, size: ShellSize): Promise<ShellSession> {
        const existing = this.sessions.get(name)
        if (existing !== undefined) {
            existing.resize(size.cols, size.rows)
            return existing
        }
        const pty = await this.vm.spawn(undefined, [], { detachable: true, detachTimeout: SHELL_DETACH_TIMEOUT_MS, ...size })
        const session = new ShellSession(name, pty, this.sessionEvents)
        this.sessions.set(name, session)
        return session
    }

    // Whether the guest did anything since the last call: printed to a shell, used the network or disk, or kept the CPU busy.
    // Each actor has its own host process and the kernel runs on its thread, so the process's CPU time is the guest's.
    isBusy(): boolean {
        const { cpuMicros, at, io } = this.baseline
        const now = { cpuMicros: totalCpuMicros(), at: performance.now(), io: this.ioCounter() }
        this.baseline = now
        const output = this.outputSinceCheck
        this.outputSinceCheck = false
        if (at === 0) return true
        const cpuShare = (now.cpuMicros - cpuMicros) / 1000 / (now.at - at)
        return output || now.io !== io || cpuShare > BUSY_CPU_SHARE
    }

    async write(name: string, data: string, size: ShellSize): Promise<void> {
        const session = await this.open(name, size)
        await session.write(data)
    }

    resize(name: string, size: ShellSize): void {
        this.sessions.get(name)?.resize(size.cols, size.rows)
    }

    close(name: string): void {
        this.sessions.get(name)?.close()
        this.sessions.delete(name)
    }

    listSessions(): string[] {
        return [...this.sessions.keys()]
    }

    async exec(command: string): Promise<ExecResult> {
        const result = await this.vm.exec("sh", ["-c", command])
        await this.checkpoint()
        return result
    }

    async reset(): Promise<void> {
        this.vm.stop()
        this.sessions.clear()
        this.db.exec("DELETE FROM machine_snapshot")
        this.db.exec("DELETE FROM shell_session")
        this._vm = await boot()
    }

    // The actor can crash without onGracefulShutdown, so activity also leaves a snapshot behind.
    async checkpoint(): Promise<void> {
        await this.save(await this.vm.snapshot())
        // Encoding and gzipping the snapshot burns host CPU too; don't let the next heartbeat count it as guest work.
        this.baseline = { cpuMicros: totalCpuMicros(), at: performance.now(), io: this.ioCounter() }
    }

    private async reattach(snap: KernelSnapshot): Promise<void> {
        const saved = this.db.exec<{ name: string; tty_id: string; scrollback: string }>("SELECT name, tty_id, scrollback FROM shell_session")
        for (const row of saved) {
            const tty = snap.ttys?.find(t => t.id === row.tty_id)
            if (tty === undefined) continue
            const pty = await this.vm.attach(tty, { replay: false })
            this.sessions.set(row.name, new ShellSession(row.name, pty, this.sessionEvents, row.scrollback))
        }
    }

    private ioCounter(): number {
        const { net, block } = this.vm.stats()
        return (net?.rx ?? 0) + (net?.tx ?? 0) + block.bytesRead + block.bytesWritten
    }

    // Compression runs on zlib's thread pool: gzipSync on a 2 GB box took ~300 ms (seconds once Claude Code is installed),
    // and this thread is also the guest kernel's, so a synchronous gzip froze the machine and every keystroke with it.
    private async save(snap: KernelSnapshot): Promise<void> {
        const shells = [...this.sessions.values()].flatMap(s => (s.ttyId === undefined ? [] : [{ name: s.name, ttyId: s.ttyId, scrollback: s.scrollback }]))
        const data = await gzipAsync(encodeSnapshot(snap))
        this.db.exec(
            "INSERT INTO machine_snapshot (id, data, taken_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data, taken_at = excluded.taken_at",
            data,
            Date.now(),
        )
        this.db.exec("DELETE FROM shell_session")
        for (const shell of shells) {
            this.db.exec("INSERT INTO shell_session (name, tty_id, scrollback) VALUES (?, ?, ?)", shell.name, shell.ttyId, shell.scrollback)
        }
    }
}

function totalCpuMicros(): number {
    const { user, system } = process.cpuUsage()
    return user + system
}

async function boot(restore?: KernelSnapshot): Promise<KernelHandle> {
    return createKernel({ kernel: await kernelModule, distro: await distroPath, memoryMiB: MEMORY_MIB, net: directBackend(), restore })
}
