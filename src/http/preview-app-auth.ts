import { createHash } from "node:crypto";
import { WEB_SESSION_COOKIE } from "./web-auth.js";

const fingerprint = (pair: string) => createHash("sha256").update(pair).digest("base64url");

function applicationPair(part: string) {
  const separator = part.indexOf("=");
  if (separator <= 0) return;
  const name = part.slice(0, separator).trim();
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || name.toLowerCase() === WEB_SESSION_COOKIE ||
    /^(?:__Host-erga-|__Secure-erga-|erga_session$|__cf|cf_)/i.test(name)) return;
  return `${name}=${part.slice(separator + 1).trim()}`;
}

// Cookie request headers carry no domain information. Only accept pairs issued
// to this visitor by the app, not ambient cookies from a parent domain.
export class PreviewAppCookies {
  private readonly issued = new Set<string>();

  request(header: string | undefined) {
    const pairs: string[] = [];
    for (const part of header?.split(";") ?? []) {
      const pair = applicationPair(part);
      if (pair && this.issued.has(fingerprint(pair))) pairs.push(pair);
    }
    return pairs.join("; ");
  }

  response(headers: string[] | undefined) {
    const result: string[] = [];
    for (const header of headers ?? []) {
      const [first, ...rest] = header.split(";");
      const pair = applicationPair(first!);
      if (!pair) continue;
      const attributes = rest.map(item => item.trim()).filter(item => item && !/^domain(?:\s*=|$)/i.test(item));
      if (!attributes.some(item => /^secure$/i.test(item))) attributes.push("Secure");
      const hash = fingerprint(pair);
      this.issued.delete(hash);
      this.issued.add(hash);
      if (this.issued.size > 180) this.issued.delete(this.issued.values().next().value!);
      result.push([pair, ...attributes].join("; "));
    }
    return result;
  }
}
