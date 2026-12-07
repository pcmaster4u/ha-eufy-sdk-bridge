// A HomeBase 3 with a drive installed stores its recordings on /zx/hdd_dataN and names that path in the
// row's storage_path; the bridge hands that path to the SDK. On internal storage nothing changes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { recordingOf } from "../src/recordings.mjs";
import { createRecordingArchive } from "../src/recording-archive.mjs";
import { row, setup, get } from "./helpers/recordings-fixture.mjs";

const onVolume = (volume, stamp, camera = "Camera02") =>
  `/zx/${volume}/${camera}/${stamp.slice(0, 6)}/${stamp}/${stamp}.zxvideo`;
const driveRow = (sn, stamp, volume = "hdd_data1") => row(sn, stamp, { storage_path: onVolume(volume, stamp) });

test("recordingOf: keeps the row's path on a drive, and none on internal storage", () => {
  for (const volume of ["hdd_data0", "hdd_data1"]) {
    const p = onVolume(volume, "20260101120000");
    assert.equal(recordingOf(row("CAM1", "20260101120000", { storage_path: p })).storagePath, p);
  }
  assert.equal(recordingOf(row("CAM1", "20260101120000")).storagePath, undefined);
});

test("recordingOf: keeps no path that is not a HomeBase 3 recording path", () => {
  for (const p of [
    "/zx/hdd_data0/Camera02/202601/20260101120000/20260101120001.zxvideo",
    "/zx/hdd_data0/Camera02/202601/../20260101120000/20260101120000.zxvideo",
    "/zx/sdcard/Camera02/202601/20260101120000/20260101120000.zxvideo",
    "/media/mmcblk0p1/Camera02/20260101120000.dat",
  ]) {
    assert.equal(recordingOf(row("CAM1", "20260101120000", { storage_path: p }))?.storagePath, undefined, p);
  }
});

test("/recordings: lists a drive's recordings in the same shape as before", async () => {
  const { handler } = setup({ rows: [driveRow("CAM1", "20260101120000")] });
  const { recordings } = JSON.parse((await get(handler, "/recordings/CAM1")).body);
  assert.deepEqual(Object.keys(recordings[0]).sort(), ["cipherId", "end", "frames", "name", "start", "trigger"]);
});

const HB3 = "T8030HB3TEST0001";
const noData = () => Object.assign(new Error("the station holds no recording"), { reason: "no-data" });

test("/recording: asks the SDK for a listed recording at the drive path its row names", async () => {
  const { handler, calls } = setup({ rows: [driveRow("CAM1", "20260101120000")] });
  await get(handler, "/recordings/CAM1");
  const out = await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(out.code, 200);
  assert.deepEqual(calls.download, [
    { sn: "CAM1", recording: "20260101120000", cipherId: 0, storagePath: onVolume("hdd_data1", "20260101120000") },
  ]);
  assert.equal(calls.table, 1); // already listed: not read again
});

test("/recording: on a HomeBase 3, reads the station's list once when nothing was listed yet", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: [driveRow("CAM1", "20260101120000", "hdd_data0")] });
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(calls.download[0].storagePath, onVolume("hdd_data0", "20260101120000"));
  assert.equal(calls.table, 1);
});

test("/recording: another station's camera reads no list, as before", async () => {
  const { handler, calls } = setup({ rows: [driveRow("CAM1", "20260101120000")] });
  const out = await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(out.code, 200);
  assert.equal(calls.table, 0);
  assert.deepEqual(Object.keys(calls.download[0]).sort(), ["cipherId", "recording", "sn"]);
});

test("/recording: an older recording of a drive camera is asked for in the same camera folder", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: [driveRow("CAM1", "20260101120000")] });
  await get(handler, "/recording/CAM1/20251231235900.mp4");
  assert.equal(calls.download[0].storagePath, onVolume("hdd_data1", "20251231235900"));
});

test("/recording: a guessed drive path with nothing there is asked once more on internal storage", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", "20260101120000")],
    download: (sn, opts) => {
      if (opts.storagePath) throw noData();
      return { video: Buffer.from("old"), frames: 300 };
    },
  });
  const out = await get(handler, "/recording/CAM1/20251231235900.mp4");
  assert.equal(out.code, 200);
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [onVolume("hdd_data1", "20251231235900"), undefined],
  );
});

test("/recording: a listed drive recording with nothing there is not asked again elsewhere", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", "20260101120000")],
    download: () => {
      throw noData();
    },
  });
  const out = await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(out.code, 404);
  assert.equal(calls.download.length, 1);
});

test("/recording: a recording its row names on internal storage gets no path, next to drive rows", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [row("CAM1", "20260101080000"), driveRow("CAM1", "20260101120000", "hdd_data0")],
  });
  await get(handler, "/recording/CAM1/20260101080000.mp4");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [undefined, onVolume("hdd_data0", "20260101120000")],
  );
});

test("/recording: a camera whose newest row is back on internal storage is no longer guessed on the drive", async () => {
  let rows = [driveRow("CAM1", "20260101120000")];
  const { handler, calls } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recordings/CAM1");
  rows = [driveRow("CAM1", "20260102080000"), row("CAM1", "20260102120000")]; // the drive was taken out
  await get(handler, "/recordings/CAM1");
  await get(handler, "/recording/CAM1/20251231235900.mp4");
  await get(handler, "/recording/CAM1/20260101120000.mp4"); // no longer listed: guessed nowhere
  assert.deepEqual(
    calls.download.map((c) => c.storagePath),
    [undefined, undefined],
  );
});

test("/recording: a camera with no row in the latest list keeps the drive folder it had", async () => {
  let rows = [driveRow("CAM1", "20260101120000")];
  const { handler, calls } = setup({ stationSn: HB3, rows: () => rows });
  await get(handler, "/recordings/CAM1");
  rows = []; // a new day before the camera recorded anything
  await get(handler, "/recordings/CAM1");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(calls.download[0].storagePath, onVolume("hdd_data1", "20260101120000"));
});

test("/recording: a failing list read is not repeated on every download, nor run twice at once", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: () => {
      throw new Error("station offline");
    },
  });
  await Promise.all([
    get(handler, "/recording/CAM1/20260101120000.mp4"),
    get(handler, "/recording/CAM2/20260101120000.mp4"),
  ]);
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.equal(calls.table, 1);
  assert.equal(calls.download.length, 3);
});

test("/recording: on internal storage the SDK gets no path, and the list is read only once", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: [row("CAM1", "20260101120000")] });
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  await get(handler, "/recording/CAM1/20260101120000.mp4");
  assert.deepEqual(
    calls.download.map((c) => Object.keys(c).sort()),
    [
      ["cipherId", "recording", "sn"],
      ["cipherId", "recording", "sn"],
    ],
  );
  assert.equal(calls.table, 1);
});

test("archive: saves a drive's recording through the path its row names", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T19:00:00Z") });
  const { ctx, calls } = setup({
    rows: [driveRow("CAM1", "20260101120000")],
    env: { RECORDINGS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "rec-")) },
    modules: [createRecordingArchive],
  });
  await ctx.recordingArchiveSweep();
  assert.deepEqual(calls.download, [
    { sn: "CAM1", recording: "20260101120000", cipherId: 0, storagePath: onVolume("hdd_data1", "20260101120000") },
  ]);
});

test("archive: saves a recording its row names on internal storage with no path, next to drive rows", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T19:00:00Z") });
  const { ctx, calls } = setup({
    rows: [row("CAM1", "20260101080000"), driveRow("CAM1", "20260101120000")],
    env: { RECORDINGS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "rec-")) },
    modules: [createRecordingArchive],
  });
  await ctx.recordingArchiveSweep();
  assert.deepEqual(
    calls.download.map((c) => [c.recording, c.storagePath]),
    [
      ["20260101080000", undefined],
      ["20260101120000", onVolume("hdd_data1", "20260101120000")],
    ],
  );
});
