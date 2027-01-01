import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { claudeCallback, deviceUrl, type AgentLoginQuery, type AgentLoginReply, type LoginState } from "../protocol/agent-login.js";
import type { Agent } from "../protocol/agent-settings.js";
import { HttpError } from "../shared/service.js";

const commands = {
  copilot: ["login", "--device-code"],
  codex: ["login", "--device-auth"],
  claude: ["auth", "login", "--claudeai"],
};

// Only the public, human-facing challenge leaves the CLI process boundary.
function challenge(agent: Agent, output: string): LoginState | undefined {
  const text = stripVTControlCharacters(output);
  for (const [, url] of text.matchAll(/(https:\/\/[^\s<>"']+)(?=\s)/g)) {
    if (!url) continue;
    if (agent === "claude") {
      if (url.length <= 4096 && claudeCallback(url)) return { phase: "browser", url };
    } else if (deviceUrl(agent, url)) {
      const code = /(?:^|[\s:])([A-Z0-9]{3,6}-[A-Z0-9]{3,6})(?=\s|[.,])/m.exec(text)?.[1];
      if (code) return { phase: "device", url, code };
    }
  }
}

type Attempt = {
  id: string;
  state: LoginState;
  stop(): void;
  submit(code: string): void;
};

function start(agent: Agent, id: string): Attempt {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/(TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|AUTHORIZATION|API_KEY)/i.test(key)));
  const child = spawn(agent, commands[agent], {
    cwd: homedir(), stdio: "pipe", env: { ...env, NO_COLOR: "1", BROWSER: "false" },
  });
  let output = "", bytes = 0, done = false;
  let timeout = setTimeout(() => finish({ phase: "failed", reason: "unsupported" }), 30_000).unref();
  const attempt: Attempt = {
    id, state: { phase: "starting" },
    stop: () => finish({ phase: "cancelled" }),
    submit(code) {
      if (done || attempt.state.phase !== "browser" || claudeCallback(attempt.state.url) !== "manual") {
        throw new HttpError(409, "This sign-in is not waiting for a code.");
      }
      attempt.state = { phase: "finishing" };
      child.stdin.end(`${code}\n`);
    },
  };
  function finish(state: LoginState) {
    if (done) return;
    done = true;
    clearTimeout(timeout);
    output = "";
    attempt.state = state;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill();
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 1500).unref();
      child.once("close", () => clearTimeout(force));
    }
  }
  function read(data: Buffer) {
    if (done) return;
    bytes += data.length;
    if (bytes > 64 * 1024) return finish({ phase: "failed", reason: "unsupported" });
    if (attempt.state.phase !== "starting") return;
    output += data.toString("utf8");
    const state = challenge(agent, output);
    if (!state) return;
    output = "";
    attempt.state = state;
    clearTimeout(timeout);
    timeout = setTimeout(() => finish({ phase: "failed", reason: "expired" }), 15 * 60_000).unref();
  }
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  child.stdin.on("error", () => finish({ phase: "failed", reason: "rejected" }));
  child.on("error", () => finish({ phase: "failed", reason: "unavailable" }));
  child.once("close", code => finish(code === 0 && attempt.state.phase !== "starting"
    ? { phase: "complete" } : { phase: "failed", reason: attempt.state.phase === "starting" ? "unsupported" : "rejected" }));
  return attempt;
}

export class AgentLogins {
  private readonly latest = new Map<Agent, Attempt>();
  private readonly used = new Set<string>();
  get active() { return [...this.latest.values()].some(a => this.pending(a)); }
  private pending(a: Attempt) {
    return !["cancelled", "failed", "complete"].includes(a.state.phase);
  }
  run({ operation, id, agent, action, code }: AgentLoginQuery): AgentLoginReply {
    let attempt = this.latest.get(agent);
    if (attempt?.id !== id) {
      if (this.used.has(id)) throw new HttpError(409, "Sign-in changed or expired. Start again.");
      if (action !== "start" && action !== "cancel") throw new HttpError(409, "Sign-in expired. Start again.");
      if (this.used.size >= 4096) throw new HttpError(429, "Sign-in limit reached.");
      if (action === "cancel") {
        // Cancellation may reach the machine before the start request.
        this.used.add(id);
        return { operation, agent, id, state: { phase: "cancelled" } };
      }
      if (attempt && this.pending(attempt)) throw new HttpError(409, "A sign-in is already in progress for this agent.");
      this.used.add(id);
      attempt = start(agent, id);
      this.latest.set(agent, attempt);
    }
    if (action === "cancel") attempt.stop();
    if (action === "submit" && code) attempt.submit(code);
    return { operation, id, agent, state: attempt.state };
  }
  close() {
    for (const attempt of this.latest.values()) attempt.stop();
    this.latest.clear();
  }
}
