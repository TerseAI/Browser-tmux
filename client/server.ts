import { actors } from "./generated"

const port = Number(process.env.PORT ?? 7181)

Bun.serve({
    port,
    development: true,
    routes: {
        "/": () => new Response(Bun.file(new URL("./tmux.html", import.meta.url)), { headers: { "content-type": "text/html" } }),
        "/grant/box": async req => {
            const params = new URL(req.url).searchParams
            const metadata = { session: required(params, "session"), cols: Number(params.get("cols") ?? 80), rows: Number(params.get("rows") ?? 24) }
            const { websocketUrl } = await actors.LinuxBox.prepareWebsocket({ actorId: required(params, "box"), metadata })
            return Response.json({ websocketUrl })
        },
        "/grant/workspace": async req => {
            const id = required(new URL(req.url).searchParams, "ws")
            const { websocketUrl } = await actors.Workspace.prepareWebsocket({ actorId: id, metadata: null })
            return Response.json({ websocketUrl })
        },
        "/workspace": {
            GET: async req => Response.json(await actors.Workspace.get(required(new URL(req.url).searchParams, "ws")).getState()),
            PUT: async req => {
                await actors.Workspace.get(required(new URL(req.url).searchParams, "ws")).setLayout(await req.json())
                return new Response(null, { status: 204 })
            },
        },
        "/workspace/rename": {
            POST: async req => {
                const { name, label } = renameBody(await req.json())
                await actors.Workspace.get(required(new URL(req.url).searchParams, "ws")).renameBox(name, label)
                return new Response(null, { status: 204 })
            },
        },
    },
})

console.log(`tmux at http://127.0.0.1:${port}/?ws=main`)

function renameBody(body: unknown): { name: string; label: string } {
    if (typeof body === "object" && body !== null && "name" in body && "label" in body && typeof body.name === "string" && typeof body.label === "string") {
        return { name: body.name, label: body.label }
    }
    throw new Error("expected { name, label }")
}

function required(params: URLSearchParams, name: string): string {
    const value = params.get(name)
    if (!value) throw new Error(`missing ?${name}=`)
    return value
}
