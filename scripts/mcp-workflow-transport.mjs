import { spawn } from "node:child_process";
import { once } from "node:events";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

// The SDK's stream transport handles JSON-RPC framing in either direction.
// Own the child here so terminal group signals reach the CLI alone, even during startup.
class WorkflowTransport extends StdioServerTransport {
  constructor(child) {
    super(child.stdout, child.stdin);
    this.child = child;
    this.exited = new Promise(resolve => child.once("close", resolve));
  }

  close() {
    return this.closing ??= this.closeChild();
  }

  async closeChild() {
    await super.close();
    this.child.stdin.end();
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      if (this.child.exitCode !== null || this.child.signalCode !== null) break;
      let timer;
      await Promise.race([this.exited, new Promise(resolve => { timer = setTimeout(resolve, 2_000); timer.unref(); })]);
      clearTimeout(timer);
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill(signal);
    }
    await this.exited;
  }
}

export async function openWorkflowTransport({ command, args, cwd, env }) {
  const child = spawn(command, args, { cwd, env: { ...getDefaultEnvironment(), ...env }, detached: true,
    windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const transport = new WorkflowTransport(child);
  await once(child, "spawn");
  return transport;
}
