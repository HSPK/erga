import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { openFolderDownload } from "../../dist/workspace/folder-download.js";
import { MachineWorkspace } from "../../dist/workspace/machine-workspace.js";
import { FILE_SERVE_CHUNK_BYTES } from "../../dist/protocol/local-report-protocol.js";

test("folder ZIP includes paginated files, empty folders and binary chunks but never follows symlinks", async t => {
  const base = await mkdtemp(join(tmpdir(), "erga-zip-"));
  const root = join(base, "示例 project"), folder = join(root, "nested");
  await mkdir(join(folder, "empty"), { recursive: true });
  await writeFile(join(base, "other"), "not selected");
  await writeFile(join(root, ".hidden"), "hidden");
  const binary = randomBytes(2 * FILE_SERVE_CHUNK_BYTES + 97);
  await writeFile(join(folder, "数据.bin"), binary);
  for (let i = 0; i < 201; i++) await writeFile(join(root, `${i}.txt`), "");
  if (process.platform !== "win32") {
    await symlink(base, join(root, "cycle"));
    await symlink(join(base, "other"), join(folder, "escape"));
  }
  const workspace = await MachineWorkspace.create(base);
  t.after(async () => { workspace.close(); await rm(base, { recursive: true, force: true }); });
  const pages: number[] = [], chunks: Buffer[] = [];
  const archive = await openFolderDownload(query => {
    if (query.operation === "directory" && query.path === root) pages.push(query.offset);
    if (query.operation === "file-serve") {
      assert.equal(query.root, root);
      assert.ok(query.length <= FILE_SERVE_CHUNK_BYTES);
      if (query.offset) assert.ok(chunks.length && query.revision);
    }
    return workspace.run(query);
  }, root);
  const size = await archive.writeTo(async bytes => { chunks.push(Buffer.from(bytes)); });
  assert.equal(archive.name, "示例 project.zip");
  assert.deepEqual(pages, [0, 200]);
  const bytes = Buffer.concat(chunks);
  assert.equal(bytes.length, size);
  const entries = unzipSync(bytes);
  assert.equal(Object.keys(entries).length, 206);
  assert.ok(entries["示例 project/nested/empty/"]);
  assert.ok(entries["示例 project/200.txt"]);
  assert.equal(Buffer.from(entries["示例 project/.hidden"]!).toString(), "hidden");
  assert.deepEqual(Buffer.from(entries["示例 project/nested/数据.bin"]!), binary);
});

test("folder ZIP fails on a replaced directory, unsafe entry, changed file or cancelled consumer", async t => {
  const root = await mkdtemp(join(tmpdir(), "erga-zip-change-"));
  const file = join(root, "large.bin");
  await writeFile(file, randomBytes(FILE_SERVE_CHUNK_BYTES + 10));
  const workspace = await MachineWorkspace.create(root);
  t.after(async () => { workspace.close(); await rm(root, { recursive: true, force: true }); });
  const discard = async () => {};
  await assert.rejects(openFolderDownload(q => workspace.run(q), root, "stale"), /changed/);
  const unsafe = await openFolderDownload(async query => {
    const result = await workspace.run(query);
    if (result.operation === "directory") result.entries[0] = { ...result.entries[0]!, name: "../outside" };
    return result;
  }, root);
  await assert.rejects(unsafe.writeTo(discard), /safely/);
  const controller = new AbortController();
  const cancelled = await openFolderDownload(query => {
    assert.equal(controller.signal.aborted, false);
    return workspace.run(query);
  }, root);
  await assert.rejects(cancelled.writeTo(async () => controller.abort(), controller.signal));
  const changed = await openFolderDownload(async query => {
    if (query.operation === "file-serve" && query.offset) await writeFile(file, "replaced");
    return workspace.run(query);
  }, root);
  await assert.rejects(changed.writeTo(discard), /changed/);
});
