import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

export function shareLogin(response: ServerResponse, status: 200 | 401 | 429 = 200, path = "/") {
  const nonce = randomBytes(18).toString("hex");
  const next = path.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  const error = status === 401 ? "Incorrect password." : status === 429 ? "Too many attempts. Try again in one minute." : "";
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff", "x-robots-tag": "noindex, nofollow",
    "content-security-policy": `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`,
  });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shared preview</title><style nonce="${nonce}">
:root{color-scheme:light dark;font:15px/1.5 system-ui,sans-serif}
body{display:grid;place-items:center;margin:0;min-height:100dvh;background:light-dark(#fafaf9,#191918);color:light-dark(#242423,#e6e6e4)}
form{display:grid;gap:12px;width:min(320px,calc(100vw - 48px))}
h1{font-size:20px;margin:0 0 4px}label{display:grid;gap:6px;font-size:14px}
input,button{box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid light-dark(#ddd,#444);border-radius:8px;font:inherit}
input{font-size:16px}button{background:light-dark(#242423,#eee);color:light-dark(white,#222);border:0;border-radius:24px;cursor:pointer}
p{margin:0;font-size:14px}
</style><form method="post" action="/.erga/unlock">
<h1>Shared preview</h1><label>Share password<input type="password" name="password" autocomplete="current-password" required maxlength="128"></label>
<input type="hidden" name="next" value="${next}">${error ? `<p role="alert">${error}</p>` : ""}
<button>Open preview</button></form>
<script nonce="${nonce}">const next=document.querySelector('[name=next]');
if(location.pathname!=="/.erga/unlock")next.value=location.pathname+location.search+location.hash;</script></html>`);
}
