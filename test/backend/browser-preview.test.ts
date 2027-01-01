import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { startServer } from "../../dist/server.js";
import { startDaemon } from "../../dist/daemon.js";
import { PreviewSettings } from "../../dist/http/preview-settings.js";
import { previewAddress, previewTarget } from "../../dist/protocol/browser-preview.js";

const port = (server: Server) => {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
};

const client = (url: string) =>
  (host: string, path: string, headers: Record<string, string> = {}, body?: string, method = body === undefined ? "GET" : "POST") =>
    new Promise<{ status: number; text: string; cookies: string[]; cookie?: string | undefined;
      location?: string | undefined; challenge?: string | undefined }>((resolve, reject) => {
      const req = request(url + path, { method, headers: { ...headers, host } }, res => {
        let text = "";
        res.on("data", chunk => text += chunk);
        res.on("end", () => resolve({ status: res.statusCode!, text, cookies: res.headers["set-cookie"] ?? [],
          cookie: res.headers["set-cookie"]?.[0]?.split(";")[0], location: res.headers.location, challenge: res.headers["www-authenticate"] }));
      });
      req.on("error", reject);
      req.end(body);
    });

test("browser addresses allow only loopback and literal private IPv4 HTTP services", () => {
  assert.equal(previewAddress("5173/app?q=1#here")?.href, "http://localhost:5173/app?q=1#here");
  assert.equal(previewAddress("http://[::1]:8000")?.port, "8000");
  assert.equal(previewAddress("10.1.2.3:8928/app?q=1#top")?.href, "http://10.1.2.3:8928/app?q=1#top");
  for (const host of ["10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.0.1"]) {
    assert.equal(previewAddress(`http://${host}/`)?.hostname, host);
    assert.ok(previewTarget.safeParse({ machineId: "machine", host, port: 80 }).success);
  }
  for (const host of ["172.15.1.1", "172.32.1.1", "192.169.1.1", "169.254.1.1", "10.0.0.256", "10.0.1",
    "10.0.01.1", "10.0.0.1.", "0xa000001", "10.0.0.1.example.org", "10.0.0.1@localhost", "user@10.0.0.1"]) {
    assert.equal(previewAddress(`http://${host}:80/`), undefined, host);
    assert.equal(previewTarget.safeParse({ machineId: "machine", host, port: 80 }).success, false, host);
  }
  for (const value of ["localhost:0", "65536", "https://localhost", "localhost.test", "127.0.0.1@host", "0.0.0.0:8000",
    "10.0.0.1:0", "10.0.0.1:65536", "https://10.0.0.1"]) {
    assert.equal(previewAddress(value), undefined);
  }
});

test("preview settings pin the HTTPS console and retain explicit edits over deployment defaults", async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-preview-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const origin = "https://console.example.test";
  const settings = await PreviewSettings.load(home);
  assert.deepEqual(settings.resolve("abr.hway.eu.org"), { domain: "hway.eu.org", automatic: true });
  assert.equal(settings.resolve("console.dev.example.co.uk:8443").domain, "example.co.uk");
  assert.equal(settings.resolve("example.com").domain, "example.com");
  assert.equal(settings.resolve("site.github.io").domain, "site.github.io");
  for (const host of ["localhost:7789", "127.0.0.1", "[::1]", "co.uk", "erga-preview-abc.example.org", "host.local"]) {
    assert.equal(settings.resolve(host).domain, "");
  }
  await assert.rejects(settings.save("http://console.example.test", { previous: "", domain: "example.test" }), { status: 403 });
  for (const domain of ["https://example.test", "example.test:123", "example.test/path", "example.test; frame-src *", "*."]) {
    await assert.rejects(settings.save(origin, { previous: "", domain }), { status: 400 });
  }
  await settings.save(origin, { previous: "", domain: "*.Preview.Example.Test" });
  const restored = await PreviewSettings.load(home);
  const saved = restored.resolve("console.example.test");
  assert.deepEqual(saved, { domain: "preview.example.test", automatic: false });
  assert.equal(restored.origin, origin);
  await assert.rejects(restored.save(origin, { previous: "", domain: "example.test" }), { status: 409 });
  await assert.rejects(restored.save("https://another.example.test", { previous: saved.domain, domain: "" }), { status: 403 });
  await restored.save(origin, { previous: saved.domain, domain: "" });
  const disabled = await PreviewSettings.load(home, { origin, domain: "example.test" });
  assert.deepEqual(disabled.resolve("app.example.com"), { domain: "", automatic: false });
  assert.equal(disabled.origin, origin);
  await disabled.save(origin, { previous: "", previousAutomatic: false, domain: null });
  const reset = await PreviewSettings.load(home, { origin: "https://app.example.com", domain: "override.test" });
  assert.deepEqual(reset.resolve("app.example.com"), { domain: "example.com", automatic: true });
});

test("isolated preview streams the owning daemon's HTTP and WebSocket service until revoked", { timeout: 20000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-preview-"));
  const local = createServer(async (req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { location: `http://${req.headers.host}/app` }); res.end(); return; }
    let length = 0;
    for await (const chunk of req) length += chunk.length;
    res.writeHead(200, { "set-cookie": "private=1", "www-authenticate": "Basic", "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url, cookie: req.headers.cookie, auth: req.headers.authorization, length, host: req.headers.host }));
  });
  const echo = new WebSocketServer({ server: local });
  echo.on("connection", socket => socket.on("message", data => socket.send(data)));
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  const host = "127.0.0.1", token = "preview-fixture".repeat(5), machineId = "preview-machine";
  const origin = "https://app.example.co.uk";
  const server = await startServer({ home, host, port: 0, token });
  const url = `http://${host}:${port(server.server)}`;
  const daemon = await startDaemon({ home, host, port: 0, token, machineId, workspaceRoot: home, upstream: { url, token } });
  t.after(async () => {
    await daemon.close(); await server.close();
    for (const client of echo.clients) client.terminate();
    echo.close(); local.close();
    await rm(home, { recursive: true, force: true });
  });
  const call = client(url);
  const app = new URL(origin).host;
  const login = await call(app, "/api/auth/login", { origin, authorization: `Bearer ${token}` }, "");
  assert.ok(login.cookie);
  const auth = { origin, cookie: login.cookie };
  assert.equal((await call(app, "/api/browser/settings")).status, 401);
  assert.equal((await call(app, "/api/browser/settings", { cookie: login.cookie }, "{}", "PUT")).status, 403);
  assert.deepEqual(JSON.parse((await call(app, "/api/browser/settings", auth)).text), { domain: "example.co.uk", automatic: true });
  const target = { machineId, host: "localhost", port: port(local) };
  const issue = () => call(app, "/api/browser", auth, JSON.stringify(target));
  let reply = await issue();
  for (let n = 0; n < 50 && reply.status === 409; n++) { await delay(30); reply = await issue(); }
  assert.equal(reply.status, 200, reply.text);
  const grant = JSON.parse(reply.text);
  assert.match(grant.host, /^erga-preview-[a-f0-9]+\.example\.co\.uk$/);
  assert.match((await call(grant.host, "/.erga/start")).text, /https:\/\/app\.example\.co\.uk/);
  const site = `https://${grant.host}`;
  assert.equal((await call(grant.host, "/api/sessions", auth)).status, 403);
  assert.equal((await call(app, "/api/browser", auth, JSON.stringify({ ...target, host: "example.test" }))).status, 400);
  assert.equal((await call(app, "/api/browser", auth, JSON.stringify({ ...target, host: "10.1.2.3" }))).status, 200);
  const activate = () => call(grant.host, "/.erga/authorize", { origin: site }, grant.ticket);
  const opened = await activate();
  assert.equal(opened.status, 204);
  assert.ok(opened.cookie);
  assert.equal((await activate()).status, 403);
  const headers = { origin: site, cookie: `${opened.cookie}; app=unrelated`, authorization: "Bearer private-fixture" };
  const result = await call(grant.host, "/api/test?q=2", headers, "a".repeat(300000));
  assert.equal(result.status, 200, result.text);
  assert.equal(result.cookie, undefined);
  assert.equal(result.challenge, undefined);
  assert.deepEqual(JSON.parse(result.text), { path: "/api/test?q=2", length: 300000, host: `localhost:${port(local)}` });
  assert.equal((await call(grant.host, "/redirect", headers)).location, site + "/app");
  const unavailable = await listenThenClose();
  const down = await call(app, "/api/browser", auth, JSON.stringify({ ...target, port: unavailable }));
  const offline = JSON.parse(down.text);
  const offlineOrigin = `https://${offline.host}`;
  const session = await call(offline.host, "/.erga/authorize", { origin: offlineOrigin }, offline.ticket);
  assert.ok(session.cookie);
  const access = { origin: offlineOrigin, cookie: session.cookie };
  assert.equal((await call(offline.host, "/api", access)).status, 502);
  assert.equal((await call(offline.host, "/", { ...access, "sec-fetch-dest": "iframe" })).status, 424);
  const ws = new WebSocket(url.replace("http:", "ws:") + "/hmr", "vite-hmr", { headers: { ...headers, host: grant.host } });
  await once(ws, "open");
  ws.send("update");
  assert.equal(String((await once(ws, "message"))[0]), "update");
  const closed = once(ws, "close");
  await call(app, "/api/browser", auth, JSON.stringify({ close: grant.host }));
  await closed;
  assert.equal((await call(grant.host, "/", headers)).status, 403);
  const change = await call(app, "/api/browser/settings", auth, JSON.stringify({ domain: "another.test", previous: "example.co.uk" }), "PUT");
  assert.equal(change.status, 200);
  assert.equal((await call(offline.host, "/.erga/check", access)).status, 403);
  assert.match(JSON.parse((await issue()).text).host, /\.another\.test$/);
});

async function listenThenClose() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const reserved = port(server);
  await new Promise<void>(resolve => server.close(() => resolve()));
  return reserved;
}

test("password shares persist independently, protect interactive traffic and revoke active visitors", { timeout: 30000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-share-"));
  const host = "127.0.0.1", machineId = "only-this-machine", token = randomBytes(32).toString("hex");
  const password = randomBytes(18).toString("hex"), replacement = randomBytes(18).toString("hex");
  let hits = 0;
  const website = createServer(async (req, res) => {
    hits++;
    if (req.url === "/login") {
      res.writeHead(303, { location: "/profile", "set-cookie": [
        "sid=abc==; Domain=localhost; Path=/; HttpOnly; SameSite=Lax",
        "xsrf=def; Path=/; Secure; Expires=Wed, 15 Apr 2037 12:00:00 GMT; DOMAIN = .example.co.uk",
        "__Host-erga-shared=wrong; Path=/; Secure", "__Host-erga-preview=wrong", "abr_session=wrong", "CF_Authorization=wrong",
      ] });
      res.end();
      return;
    }
    if (req.url === "/challenge") {
      res.writeHead(401, { "www-authenticate": 'Basic realm="example"' });
      res.end();
      return;
    }
    let data = "";
    for await (const chunk of req) data += chunk;
    res.end(JSON.stringify({ data, url: req.url, cookie: req.headers.cookie, auth: req.headers.authorization, csrf: req.headers["x-xsrf-token"] }));
  });
  const echo = new WebSocketServer({ server: website });
  echo.on("headers", headers => headers.push("Set-Cookie: ws=ready; Domain=localhost; HttpOnly"));
  echo.on("connection", (socket, req) => socket.on("message", message => socket.send(JSON.stringify({
    message: String(message), cookie: req.headers.cookie, auth: req.headers.authorization,
  }))));
  website.listen(0, host);
  await once(website, "listening");
  let server = await startServer({ home, host, port: 0, token });
  const servicePort = port(server.server);
  const url = `http://${host}:${servicePort}`, call = client(url);
  const start = () => startDaemon({ home, host, port: 0, token, machineId, workspaceRoot: home, upstream: { url, token } });
  let daemon = await start();
  t.after(async () => {
    await daemon.close(); await server.close();
    for (const peer of echo.clients) peer.terminate();
    echo.close(); website.close();
    await rm(home, { recursive: true, force: true });
  });
  const app = "console.example.com", origin = `https://${app}`, route = "/api/browser/shares";
  async function login() {
    const result = await call(app, "/api/auth/login", { origin, authorization: `Bearer ${token}` }, "");
    assert.ok(result.cookie);
    return { cookie: result.cookie, origin };
  }
  let owner = await login();
  const manage = (input: object) => call(app, route, owner, JSON.stringify(input));
  const target = { machineId, host, port: port(website) };
  const create = () => manage({ operation: "create", password, target });
  assert.equal((await call(app, route, {}, "{}")).status, 403);
  assert.equal((await manage({ operation: "create", target, password: "short" })).status, 400);
  assert.equal((await manage({ operation: "create", target: { ...target, host: "external.test" }, password })).status, 400);
  assert.equal((await manage({ operation: "create", target: { ...target, host: "10.1.2.3" }, password })).status, 400);
  const result = await create();
  assert.equal(result.status, 200);
  assert.ok(!result.text.includes(password) && !result.text.includes("digest"));
  const share = JSON.parse(result.text).shares[0];
  const site = new URL(share.url);
  const path = join(home, "preview-shares.json");
  assert.ok(!(await readFile(path, "utf8")).includes(password));
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await create()).status, 409);
  const unlock = (value: string, next = "/page") => call(site.host, "/.erga/unlock",
    { origin: site.origin, "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ password: value, next }).toString());
  assert.match((await call(site.host, "/page")).text, /Share password/);
  assert.equal((await call(site.host, "/update", {}, "no")).status, 401);
  const unauthenticated = new WebSocket(url.replace("http:", "ws:") + "/events", { headers: { host: site.host, origin: site.origin } });
  await assert.rejects(once(unauthenticated, "open"), /401/);
  assert.equal((await unlock(replacement)).status, 401);
  assert.equal(hits, 0);
  const opened = await unlock(password, "//outside.example/");
  assert.equal(opened.location, site.origin + "/");
  assert.ok(opened.cookie);
  const guest = { origin: site.origin, cookie: opened.cookie };
  assert.equal((await call(app, route, { ...guest, origin }, JSON.stringify({ operation: "list" }))).status, 401);
  assert.equal((await call(site.host, "/update", { ...guest, origin: "https://outside.example" }, "no")).status, 403);
  await call(app, "/api/auth/logout", owner, "");
  const updated = await call(site.host, "/update", { ...guest, authorization: `Bearer ${token}` }, "interactive");
  assert.deepEqual(JSON.parse(updated.text), { data: "interactive", url: "/update" });
  const loginPage = await call(site.host, "/login", guest, "login");
  assert.equal(loginPage.location, site.origin + "/profile");
  assert.deepEqual(loginPage.cookies, [
    "sid=abc==; Path=/; HttpOnly; SameSite=Lax; Secure",
    "xsrf=def; Path=/; Secure; Expires=Wed, 15 Apr 2037 12:00:00 GMT",
  ]);
  assert.equal((await call(site.host, "/challenge", guest)).challenge, 'Basic realm="example"');
  const session = { origin: site.origin, cookie: `${guest.cookie}; parent=unrelated; sid=abc==; xsrf=def; ${owner.cookie}`,
    authorization: "Bearer application-fixture", "x-xsrf-token": "def" };
  const profile = await call(site.host, "/profile", session);
  assert.deepEqual(JSON.parse(profile.text), { data: "", url: "/profile", cookie: "sid=abc==; xsrf=def",
    auth: session.authorization, csrf: "def" });
  const other = await unlock(password);
  assert.ok(other.cookie);
  const separate = await call(site.host, "/profile", { origin: site.origin, cookie: `${other.cookie}; sid=abc==` });
  assert.deepEqual(JSON.parse(separate.text), { data: "", url: "/profile" });
  const socket = new WebSocket(url.replace("http:", "ws:") + "/events", { headers: { ...session, host: site.host } });
  const upgraded = once(socket, "upgrade");
  await once(socket, "open");
  assert.deepEqual((await upgraded)[0].headers["set-cookie"], ["ws=ready; HttpOnly; Secure"]);
  socket.send("hello");
  assert.deepEqual(JSON.parse(String((await once(socket, "message"))[0])), {
    message: "hello", cookie: "sid=abc==; xsrf=def", auth: session.authorization,
  });
  owner = await login();
  const closed = once(socket, "close");
  const change = await manage({ operation: "change", id: share.id, revision: share.revision, password: replacement });
  assert.equal(change.status, 200);
  await closed;
  assert.equal((await call(site.host, "/update", guest, "invalid")).status, 401);
  assert.equal((await unlock(password)).status, 401);
  await daemon.close();
  await server.close();
  server = await startServer({ home, host, port: servicePort, token });
  const current = JSON.parse((await manage({ operation: "list" })).text).shares[0];
  assert.equal(current.url, share.url);
  const again = await unlock(replacement);
  assert.ok(again.cookie);
  const access = { origin: site.origin, cookie: again.cookie };
  assert.equal((await call(site.host, "/page", access)).status, 503);
  daemon = await start();
  let retry = await call(site.host, "/page", access);
  for (let i = 0; i < 50 && retry.status === 503; i++) { await delay(30); retry = await call(site.host, "/page", access); }
  assert.equal(retry.status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await unlock("short")).status, 401);
  assert.equal((await unlock(replacement)).status, 429);
  assert.equal((await call(site.host, "/page", access)).status, 200);
  assert.equal((await manage({ operation: "stop", id: share.id, revision: share.revision })).status, 409);
  assert.equal((await manage({ operation: "stop", id: current.id, revision: current.revision })).status, 200);
  assert.equal((await call(site.host, "/page", access)).status, 404);
});
