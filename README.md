# Durable tmux: unkernel in Durable Actors

A tmux-style terminal in the browser where every pane is its own Linux machine. Each machine is a `LinuxBox` Durable Actor running its own [unkernel](https://github.com/pithings/unkernel) VM (Linux compiled to wasm, booting Debian 13 with networking) inside the actor's Bun process. New panes and windows get a fresh box. A `Workspace` actor stores the layout and a permanent list of every box the workspace has used. Closing a pane never drops its box, so a machine with files or a login on it can always be reopened from the Boxes panel (`Ctrl+B, M`). The layout survives reloads and stays in sync across tabs.

Boxes stay awake only while the guest is doing something, and they sleep as soon as it isn't. Clicking a pane wakes its box in the background, and typing never waits on that.

## Run it

Needs [Bun](https://bun.sh) 1.4.2+ (for JSPI) and the Terse CLI:

```sh
bun add -g terse-cli
```

Terminal 1, the actors:

```sh
cd actor && bun install && terse actor dev
```

Terminal 2, the page server:

```sh
cd client && bun install && terse actor generate && bun run terminal
```

Open http://127.0.0.1:7181/?ws=main. The first box downloads the Debian image (cached in `~/.cache/unkernel`) and boots in a few seconds.

Every shortcut is two steps: hold Ctrl and press B, let go, then press the key. The bar at the top of the page shows the basic ones, and each hint there is also clickable.

| Keys | Does |
| --- | --- |
| `Ctrl+B, %` / `Ctrl+B, "` | split right / down; the new pane is a fresh Linux box |
| `Ctrl+B, M` | Boxes panel: every box in the workspace; reopen one, rename it, or open another shell on it |
| `Ctrl+B, ←↑→↓`, `Ctrl+B, O` | move between panes |
| `Ctrl+B, Z` / `Ctrl+B, X` | zoom / close pane |
| `Ctrl+B, C` | new window on a fresh box |
| `Ctrl+B, N` / `P` / `0-9` / `,` | next, previous, pick, rename window |
| `Ctrl+B, H` | show or hide the shortcut bar |
| `Ctrl+B, Ctrl+B` | send Ctrl+B to the shell |
| `Ctrl+B, ?` | all shortcuts |

Drag the gaps between panes to resize them.

There is also a one-shot CLI: `bun index.ts exec --id box 'uname -a'`, `bun index.ts reset --id box`.

## How it works

- **`LinuxBox`** (`actor/src/actors.ts`): one WebSocket per pane. The socket's metadata names the shell session the pane shows. All of a box's output goes to all of its sockets, and each pane keeps only its own session's messages.
- **`UnkernelVM`** (`actor/src/UnkernelVM.ts`) is an `ActorResource`:
  - `onResume` restores the VM from the snapshot in SQLite and reattaches every saved shell with `vm.attach()`.
  - `onGracefulShutdown` takes a final snapshot before the actor sleeps.
- **`ShellSession`** (`actor/src/ShellSession.ts`): one detachable pty plus its last 64 KB of scrollback. Each shell's scrollback is stored next to the snapshot.
- **Shell output** arrives between actor calls, where `this.broadcast` isn't allowed, so it goes out through the actor's own reference (`LinuxBox.get(id).broadcast`), one broadcast in flight per shell.
- **Awake only while busy.** A heartbeat alarm runs every 5 s, which is under the runtime's idle timeout. It counts the guest as busy if, since the last heartbeat:
  - it printed to a shell,
  - it moved bytes over the network or disk (Claude Code waiting on its API counts), or
  - the host process used more than 15% of a core.

  While the guest is busy, the heartbeat schedules the next one, and it takes a snapshot at most every 30 s. Once the guest is idle, it takes a snapshot and stops, so the actor sleeps on the idle timeout. Measured: a 25 s CPU-only job ran without interruption, and the box parked shortly after it ended.
- **Wake without blocking.** Clicking or focusing a pane, or returning to the tab, sends a `wake` message, which starts the restore. Keystrokes are sent right away and queue until the box is up. Measured: the boxes were restored about 0.4 s after the click.
- **`Workspace`**: one `@Persisted @Emittable` layout. The page writes it through the page server (`PUT /workspace`) and every open tab receives `state_update`.
- **Snapshots** are the guest's whole memory with free pages left out, then gzipped. That's about 6 MB for Debian. Taking one costs 50 to 180 ms.
- **JSPI:** unkernel needs it (`WebAssembly.Suspending`). Bun 1.4.2 has it. Node 24 does not, unless you pass a flag.
- **Bundling:** the actor gets bundled, so the resource reads `unkernel.wasm` from `node_modules`, and it gives `fetchDistro` an explicit `releaseUrl` built from unkernel's version.

## Not done yet

- **Full-size saves:** every save rewrites the whole snapshot. Storing 64 KB chunks by content hash would make saves incremental.
- **Distro image source:** the image comes from GitHub releases via `fetchDistro`, cached under `~/.cache/unkernel`. A deployment should host it, and it has to be the same image on every restore.
- **No auth:** the page server gives anyone a shell on any box.
- **Not deployed.** This has only run under `terse actor dev`.
