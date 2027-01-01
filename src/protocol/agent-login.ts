import { z } from "zod";
import { agentSchema } from "./agent-settings.js";

const target = { operation: z.literal("agent-login"), id: z.string().uuid(), agent: agentSchema };
export const agentLoginQuery = z.object({
  ...target, action: z.enum(["start", "status", "cancel", "submit"]),
  code: z.string().regex(/^[A-Za-z0-9._~-]{8,512}(?:#[A-Za-z0-9._~-]{8,256})?$/).optional(),
}).strict().refine(q => q.action === "submit" ? q.agent === "claude" && !!q.code : q.code === undefined);

export function claudeCallback(value: string) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || /[\s\\]/.test(value) ||
        !["https://claude.com/cai/oauth/authorize", "https://claude.ai/oauth/authorize",
          "https://platform.claude.com/oauth/authorize", "https://console.anthropic.com/oauth/authorize"].includes(url.origin + url.pathname) ||
        url.searchParams.getAll("redirect_uri").length !== 1 || !url.searchParams.get("state") ||
        !url.searchParams.get("code_challenge") || url.searchParams.get("response_type") !== "code") return;
    const redirect = url.searchParams.get("redirect_uri")!;
    if (/^https:\/\/(?:platform\.claude\.com|console\.anthropic\.com)\/oauth\/code\/callback$/.test(redirect)) return "manual";
    if (/^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}\/callback$/.test(redirect)) return "local";
  } catch { return; }
}

export const loginState = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("starting") }).strict(),
  z.object({ phase: z.literal("device"), url: z.string().max(320), code: z.string().regex(/^[A-Z0-9]{3,6}-[A-Z0-9]{3,6}$/) }).strict(),
  z.object({ phase: z.literal("browser"), url: z.string().max(4096).refine(value => !!claudeCallback(value)) }).strict(),
  z.object({ phase: z.literal("finishing") }).strict(),
  z.object({ phase: z.literal("complete") }).strict(),
  z.object({ phase: z.literal("cancelled") }).strict(),
  z.object({ phase: z.literal("failed"), reason: z.enum(["expired", "unavailable", "unsupported", "rejected"]) }).strict(),
]);

export function deviceUrl(agent: string, url: string) {
  if (agent === "copilot") return /^https:\/\/(?:github\.com|[a-zA-Z0-9-]+\.ghe\.com)\/login\/device$/.test(url);
  return agent === "codex" && url === "https://auth.openai.com/codex/device";
}
export const agentLoginReply = z.object({ ...target, state: loginState }).strict().refine(({ state, agent }) =>
  state.phase === "device" ? deviceUrl(agent, state.url) : state.phase !== "browser" || agent === "claude");
export type AgentLoginQuery = z.infer<typeof agentLoginQuery>;
export type AgentLoginReply = z.infer<typeof agentLoginReply>;
export type LoginState = AgentLoginReply["state"];
