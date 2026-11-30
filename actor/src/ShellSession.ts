import type { Pty, PtyEnd } from "unkernel"

const SCROLLBACK_CHARS = 64 * 1024
// Long enough to gather one burst of output (a keystroke's echo, a line of a listing) into one message.
const OUTPUT_FLUSH_MS = 2

export type SessionEvents = {
    output: (session: string, data: string) => Promise<void>
    ended: (session: string, end: PtyEnd) => Promise<void>
}

// One named shell in the guest: its pty, its scrollback, and the batching of its output to the actor's sockets.
export class ShellSession {
    private pending = ""
    private flushTimer: ReturnType<typeof setTimeout> | undefined
    private sending: Promise<void> | undefined

    constructor(
        readonly name: string,
        private pty: Pty,
        private readonly events: SessionEvents,
        public scrollback = "",
    ) {
        void this.pump()
    }

    get ttyId(): string | undefined {
        return this.pty.sessionId
    }

    write(data: string): Promise<void> {
        return this.pty.write(data)
    }

    resize(cols: number, rows: number): void {
        this.pty.resize(cols, rows)
    }

    close(): void {
        this.pty.close()
    }

    private async pump(): Promise<void> {
        const decoder = new TextDecoder()
        try {
            for await (const chunk of this.pty.output) this.emit(decoder.decode(chunk, { stream: true }))
        } catch (error) {
            console.log(`shell ${this.name} output ended:`, error)
        }
        // "lost" is the snapshot stop or a restore taking the session over, not the shell exiting.
        const end = await this.pty.ended.catch((): PtyEnd => ({ type: "lost" }))
        if (end.type === "lost") return
        await this.sending
        await this.events.ended(this.name, end).catch(error => console.log("broadcast failed:", error))
    }

    // Output arrives between actor calls, so it can't use this.broadcast; it goes through the actor's reference instead.
    private emit(text: string): void {
        if (text === "") return
        this.scrollback = (this.scrollback + text).slice(-SCROLLBACK_CHARS)
        this.pending += text
        if (this.sending === undefined) this.flushTimer ??= setTimeout(() => this.startSending(), OUTPUT_FLUSH_MS)
    }

    // One broadcast in flight at a time; whatever arrives meanwhile goes out together in the next one, so a slow broadcast
    // can't queue a backlog of tiny messages that then land all at once.
    private startSending(): void {
        this.flushTimer = undefined
        if (this.sending !== undefined) return
        this.sending = this.drain().finally(() => {
            this.sending = undefined
            if (this.pending !== "") this.startSending()
        })
    }

    private async drain(): Promise<void> {
        while (this.pending !== "") {
            const data = this.pending
            this.pending = ""
            await this.events.output(this.name, data).catch(error => console.log("broadcast failed:", error))
        }
    }
}
