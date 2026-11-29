import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeServer, tempDir, type FakeServer } from "./helpers.js";

// A successful write may persist only part of its buffer. Keep real files and
// HTTP transfers, but make the disk return short writes deterministically.
const disk = vi.hoisted(() => ({ maxWriteBytes: 257, written: 0, failAfter: Infinity }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const fh = await real.open(...args);
      const write = fh.write.bind(fh);
      fh.write = (async (value: Uint8Array) => {
        if (disk.written >= disk.failAfter) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        const result = await write(value.subarray(0, disk.maxWriteBytes));
        disk.written += result.bytesWritten;
        return result;
      }) as typeof fh.write;
      return fh;
    },
  };
});

const { downloadModel, downloadResumable, downloadVerified, LOCAL_MODELS, modelStatus, ModelWriteError } = await import("../src/models.js");

const body = Buffer.from(Array.from({ length: 32_783 }, (_, i) => i % 251));
const checksum = createHash("sha256").update(body).digest("hex");
let server: FakeServer;
let savedModel: (typeof LOCAL_MODELS)["multilingual"];

beforeEach(async () => {
  disk.maxWriteBytes = 257;
  disk.written = 0;
  disk.failAfter = Infinity;
  savedModel = LOCAL_MODELS.multilingual;
  server = await fakeServer((req, res) => {
    const offset = Number(/^bytes=(\d+)-$/.exec(String(req.headers.range))?.[1] ?? 0);
    if (offset > 0) {
      res.statusCode = 206;
      res.setHeader("content-range", `bytes ${offset}-${body.length - 1}/${body.length}`);
    }
    res.setHeader("content-length", body.length - offset);
    res.end(body.subarray(offset));
  });
});

afterEach(async () => {
  LOCAL_MODELS.multilingual = savedModel;
  await server.close();
});

describe("model downloads with short disk writes", () => {
  it("saves every byte before reporting a verified download", async () => {
    const dest = join(tempDir(), "model.bin");
    let reported = 0;
    await downloadVerified(server.url, dest, checksum, "Test model", undefined, (n) => (reported += n), body.length);
    expect(readFileSync(dest)).toEqual(body);
    expect(reported).toBe(body.length);
  });

  it("appends the entire remaining response when resuming a partial file", async () => {
    const dest = join(tempDir(), "model.bin");
    writeFileSync(dest, body.subarray(0, 1000));
    let reported = 0;
    await downloadResumable(server.url, dest, checksum, "Test model", undefined, (n) => (reported += n), body.length);
    expect(server.requests[0].headers.range).toBe("bytes=1000-");
    expect(readFileSync(dest)).toEqual(body);
    expect(reported).toBe(body.length);
  });

  it("installs a model whose bytes match its pinned checksum", async () => {
    LOCAL_MODELS.multilingual = {
      label: "Test model",
      sizeBytes: body.length,
      files: [{ url: server.url, path: "model.bin", sha256: checksum, bytes: body.length }],
    };
    const root = tempDir();
    const dir = await downloadModel("multilingual", { modelDir: root });
    expect(modelStatus("multilingual", root).installed).toBe(true);
    expect(createHash("sha256").update(readFileSync(join(dir, "model.bin"))).digest("hex")).toBe(checksum);
  });

  it("reports a disk error if a later write of the same chunk fails", async () => {
    disk.failAfter = 257;
    const dest = join(tempDir(), "model.bin");
    const result = downloadVerified(server.url, dest, checksum, "Test model");
    await expect(result).rejects.toBeInstanceOf(ModelWriteError);
    await expect(result).rejects.toMatchObject({ code: "ENOSPC" });
  });

  it("rejects a write that makes no progress", async () => {
    disk.maxWriteBytes = 0;
    const dest = join(tempDir(), "model.bin");
    await expect(downloadVerified(server.url, dest, checksum, "Test model")).rejects.toBeInstanceOf(ModelWriteError);
  });
});
