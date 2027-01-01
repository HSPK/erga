import { z } from "zod";

export const previewDomain = z.string().trim().toLowerCase().transform(value => value.replace(/^\*\.(?=.)/, ""))
  .pipe(z.string().max(210).regex(/^(?:$|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/));
export const previewSettings = z.object({ domain: previewDomain, automatic: z.boolean() }).strict();
export const previewSettingsUpdate = z.object({
  domain: previewDomain.nullable(), previous: previewDomain, previousAutomatic: z.boolean().optional(),
}).strict();
export type PreviewSettingsUpdate = z.infer<typeof previewSettingsUpdate>;

export const loopbackHost = z.enum(["localhost", "127.0.0.1", "[::1]"]);
const lanHost = z.ipv4().refine(host => /^(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(host));
const previewHost = z.union([loopbackHost, lanHost]);
export const previewShareTarget = z.object({
  machineId: z.string().min(1).max(128),
  host: loopbackHost,
  port: z.number().int().min(1).max(65535),
}).strict();
export const previewTarget = previewShareTarget.extend({ host: previewHost });
export type PreviewTarget = z.infer<typeof previewTarget>;

const shareIdentity = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/), revision: z.string().uuid() }).strict();
export const previewPassword = z.string().min(12).max(128).refine(value => value.trim().length >= 12 && !/[\r\n\0]/.test(value));
export const previewShareRequest = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list") }).strict(),
  z.object({ operation: z.literal("create"), target: previewShareTarget, password: previewPassword }).strict(),
  shareIdentity.extend({ operation: z.literal("change"), password: previewPassword }),
  shareIdentity.extend({ operation: z.literal("stop") }),
]);
export type PreviewShareRequest = z.infer<typeof previewShareRequest>;
export const previewShare = shareIdentity.extend({
  target: previewShareTarget, url: z.string().regex(/^https:\/\/erga-preview-share-[a-f0-9]{32}\.[a-z0-9.-]+\/$/).nullable(),
});
export type PreviewShare = z.infer<typeof previewShare>;
export const previewShareList = z.object({ shares: z.array(previewShare).max(32) }).strict();

export function samePreviewTarget(left: PreviewTarget, right: PreviewTarget) {
  return left.machineId === right.machineId && left.host === right.host && left.port === right.port;
}

export function previewAddress(input: string) {
  const value = input.trim();
  if (value.length > 8192 || /[\x00-\x1f\\]/.test(value)) return;
  const href = /^\d+(?:[/?#]|$)/.test(value) ? `localhost:${value}` : value;
  // Validate the literal before URL can normalize abbreviated, octal or hexadecimal IPv4.
  const host = /^(?:http:\/\/)?(\[::1\]|[^:/?#]+)(?::\d+)?(?:[/?#]|$)/i.exec(href)?.[1];
  if (!host || !previewHost.safeParse(host.toLowerCase()).success) return;
  try {
    const url = new URL(/^http:\/\//i.test(href) ? href : `http://${href}`);
    if (url.port !== "0") return url;
  } catch { /* Invalid port */ }
}
