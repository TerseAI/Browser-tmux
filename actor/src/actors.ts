import { Actor, Compute, Emittable, Ephemeral, Interleave, Persisted, Resource, unchecked, type ActorSocket, type Unchecked } from "terse-sdk/actor"
import type { PtyEnd } from "unkernel"
import { z } from "zod"
import { UnkernelVM } from "./UnkernelVM.js"

export type ExecOutput = { stdout: string; stderr: string; exitCode: number | null }

// One socket per pane: the metadata names the shell session on this box that the pane shows.
export type PaneMetadata = { session: string; cols: number; rows: number }
export type TerminalIn = { type: "input"; data: string } | { type: "resize"; cols: number; rows: number } | { type: "close" } | { type: "wake" }
export type TerminalOut = { type: "output"; session: string; data: string } | { type: "ended"; session: string; reason: string }

export type LayoutNode = { kind: "pane"; id: string; box: string } | { kind: "split"; dir: "row" | "column"; ratio: number; a: LayoutNode; b: LayoutNode }
export type LayoutWindow = { name: string; root: LayoutNode; active: string }
export type WorkspaceLayout = { windows: LayoutWindow[]; activeWindow: number }
export type BoxRecord = { name: string; label: string; createdAt: number }
export type WorkspaceState = { layout: Unchecked<WorkspaceLayout> | null; boxes: BoxRecord[] }

// Under the runtime's idle timeout, so a heartbeat that finds work keeps the actor awake.
const HEARTBEAT_MS = 5_000
const CHECKPOINT_WHILE_BUSY_MS = 30_000

type PaneSocket = ActorSocket<PaneMetadata, TerminalOut>

@Compute({ cpu: 1, memoryMiB: 3072 })
export class LinuxBox extends Actor<PaneMetadata, TerminalIn, TerminalOut> {
    @Ephemeral private lastCheckpointAt = 0
    @Ephemeral private changedSinceCheckpoint = false
    @Resource private machine = new UnkernelVM(this.db, {
        output: (session, data) => LinuxBox.get(this.id).broadcast({ type: "output", session, data }),
        ended: (session, end) => LinuxBox.get(this.id).broadcast({ type: "ended", session, reason: describeEnd(end) }),
    })

    async exec(command: string): Promise<ExecOutput> {
        const { stdout, stderr, exitCode } = await this.machine.exec(command)
        return { stdout: String(stdout), stderr: String(stderr), exitCode }
    }

    async sessions(): Promise<string[]> {
        return this.machine.listSessions()
    }

    async reset(): Promise<void> {
        await this.machine.reset()
    }

    async onConnect(socket: PaneSocket): Promise<void> {
        const { session, cols, rows } = socket.metadata
        const shell = await this.machine.open(session, { cols, rows })
        socket.send({ type: "output", session, data: shell.scrollback })
        this.changedSinceCheckpoint = true
        this.#scheduleHeartbeat()
    }

    async onMessage(socket: PaneSocket, message: TerminalIn): Promise<void> {
        const { session } = socket.metadata
        // A wake (a click, or the focused pane's client heartbeat) only needs to be a call: that alone resets the idle timeout.
        if (message.type === "wake") return
        this.changedSinceCheckpoint = true
        this.#scheduleHeartbeat()
        if (message.type === "close") return this.machine.close(session)
        if (message.type === "resize") {
            socket.metadata = { session, cols: message.cols, rows: message.rows }
            return this.machine.resize(session, message)
        }
        await this.machine.write(session, message.data, socket.metadata)
    }

    // Stays awake while the guest is working (a build, Claude Code waiting on its API), sleeps as soon as it isn't.
    // Snapshots only when something changed, since one can be 100+ MB once Claude Code is installed.
    // @Interleave lets keystrokes through while a checkpoint compresses, which takes seconds on a big box.
    @Interleave
    async onAlarm(): Promise<void> {
        const busy = this.machine.isBusy()
        if (busy) this.changedSinceCheckpoint = true
        const due = busy ? Date.now() - this.lastCheckpointAt > CHECKPOINT_WHILE_BUSY_MS : this.changedSinceCheckpoint
        if (due) {
            // Cleared before the await, so input that arrives during the checkpoint marks the box changed again.
            this.changedSinceCheckpoint = false
            this.lastCheckpointAt = Date.now()
            await this.machine.checkpoint()
        }
        if (busy) this.alarm.set(Date.now() + HEARTBEAT_MS)
    }

    // Keystrokes don't push a pending heartbeat back, so a long burst of typing still gets checked and checkpointed.
    #scheduleHeartbeat(): void {
        if (this.alarm.get() === null) this.alarm.set(Date.now() + HEARTBEAT_MS)
    }
}

// The tmux layout plus every box the workspace has ever used. Closing panes never drops a box, so a machine with a login on it
// can't be lost track of. Every open tab stays in sync through @Emittable.
export class Workspace extends Actor<null, null, null> {
    @Persisted @Emittable layout: Unchecked<WorkspaceLayout> | null = null
    @Persisted @Emittable boxes: BoxRecord[] = []
    @Persisted private boxesCreated = 0

    async getState(): Promise<WorkspaceState> {
        return { layout: this.layout, boxes: this.boxes }
    }

    async setLayout(layout: Unchecked<WorkspaceLayout>): Promise<void> {
        const parsed = workspaceLayoutSchema.parse(layout)
        const known = new Set(this.boxes.map(b => b.name))
        const added = layoutBoxes(parsed).filter(name => !known.has(name))
        if (added.length > 0) this.boxes = [...this.boxes, ...added.map(name => this.#newRecord(name))]
        this.layout = unchecked(parsed)
    }

    async renameBox(name: string, label: string): Promise<void> {
        this.boxes = this.boxes.map(b => (b.name === name ? { ...b, label: label.trim() || b.label } : b))
    }

    #newRecord(name: string): BoxRecord {
        this.boxesCreated += 1
        return { name, label: `box ${this.boxesCreated}`, createdAt: Date.now() }
    }
}

const boxNameSchema = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
const layoutNodeSchema: z.ZodType<LayoutNode> = z.lazy(() =>
    z.union([
        z.object({ kind: z.literal("pane"), id: z.string(), box: boxNameSchema }),
        z.object({ kind: z.literal("split"), dir: z.enum(["row", "column"]), ratio: z.number(), a: layoutNodeSchema, b: layoutNodeSchema }),
    ]),
)
const workspaceLayoutSchema: z.ZodType<WorkspaceLayout> = z.object({
    windows: z.array(z.object({ name: z.string(), root: layoutNodeSchema, active: z.string() })),
    activeWindow: z.number().int(),
})

function layoutBoxes(layout: WorkspaceLayout): string[] {
    const names: string[] = []
    const walk = (node: LayoutNode): void => {
        if (node.kind === "pane") names.push(node.box)
        else { walk(node.a); walk(node.b) }
    }
    for (const window of layout.windows) walk(window.root)
    return [...new Set(names)]
}

function describeEnd(end: PtyEnd): string {
    if (end.type === "exit") return `exited with code ${end.code}`
    if (end.type === "signal") return `killed by signal ${end.signal}`
    return end.type
}
