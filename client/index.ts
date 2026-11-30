import { Command } from "commander"
import { actors } from "./generated"

const program = new Command().description("Run commands on a durable Linux box (unkernel inside a Durable Actor)")

program
    .command("exec")
    .argument("<command...>", "shell command to run in the guest")
    .option("--id <id>", "box ID; the same ID is the same machine", "box")
    .action(async (command: string[], { id }: { id: string }) => {
        const { stdout, stderr, exitCode } = await actors.LinuxBox.get(id).exec(command.join(" "))
        process.stdout.write(stdout)
        process.stderr.write(stderr)
        process.exitCode = exitCode ?? 1
    })

program
    .command("reset")
    .option("--id <id>", "box ID", "box")
    .action(async ({ id }: { id: string }) => {
        await actors.LinuxBox.get(id).reset()
        console.log(`reset ${id}`)
    })

await program.parseAsync()
