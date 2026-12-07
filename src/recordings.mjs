// The recordings a HomeBase 3 keeps for each camera. The station lists them in its own
// `history_record_info` table, which its direct read answers with the current day's rows only;
// `downloadRecording` fetches one by name over the station's P2P session without waking the camera, and
// the bundled ffmpeg muxes it into an mp4 (see clip.mjs). Older recordings stay downloadable by name until
// the station's storage rolls over (about two weeks on a HomeBase 3).
//
//   GET /recordings/<sn>          today's recordings for a camera, newest first, as JSON
//   GET /recording/<sn>/<name>    one recording, as an mp4
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { muxMp4 } from "./clip.mjs";

const STAMP = /^\d{14}$/;

/**
 * A HomeBase 3 `storage_path`: `/zx/<volume>/CameraNN/<yyyyMM>/<name>/<name>.zxvideo`. The volume is
 * `emmcdata` (internal storage) or `hdd_dataN` (an installed drive); the SDK checks the path again against
 * the camera's channel and the recording name before it asks the station for it.
 */
const HB3_STORAGE_PATH = /^\/zx\/(?:emmcdata|hdd_data\d{1,2})\/Camera\d{2}\/\d{6}\/(\d{14})\/\1\.zxvideo$/;

/**
 * A HomeBase 3 path on an installed drive. Only these are handed to the SDK: on internal storage the SDK builds
 * the same `/zx/emmcdata/...` path itself, so a station without a drive is asked exactly as before.
 */
const onDrive = (storagePath) =>
  typeof storagePath === "string" && HB3_STORAGE_PATH.test(storagePath) && !storagePath.startsWith("/zx/emmcdata/");

/** The folder a HomeBase 3 keeps one camera's recordings in (`/zx/<volume>/CameraNN`), from one of its paths. */
const cameraDirOf = (storagePath) => storagePath.split("/").slice(0, 4).join("/");

/** A `YYYY-MM-DD HH:MM:SS` station-local time and its `±HHMM` zone as a Date, else undefined. */
export function stationTime(local, zone) {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(local ?? "");
  const z = /^([+-]\d{2})(\d{2})$/.exec(zone ?? "");
  if (!m || !z) return undefined;
  const at = new Date(`${m[1]}T${m[2]}${z[1]}:${z[2]}`);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** The station-local `yyyyMMddHHmmss` a recording is named for, in its row's zone, as a Date. */
export function stampTime(stamp, zone) {
  const s = String(stamp);
  return stationTime(
    `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`,
    zone,
  );
}

/**
 * One `history_record_info` row as a recording, or undefined for a row that stored no video (a lock or
 * doorbell event without a clip). `name` is what `downloadRecording` takes; `cipherId` resolves a cipher
 * id above 24 bits through its low byte, as the SDK's guide derives it.
 */
export function recordingOf(row) {
  const r = row?.payload ?? row;
  const name = r?.storage_path ? path.posix.parse(r.storage_path).name : undefined;
  if (!r?.device_sn || !STAMP.test(name ?? "") || !(r.frame_num > 0)) return undefined;
  const cipher = Number(r.cipher_id) || 0;
  return {
    deviceSn: r.device_sn,
    name,
    cipherId: cipher > 0xffffff ? cipher & 0xff : cipher,
    start: stampTime(name, r.time_zone) ?? stationTime(r.start_time, r.time_zone),
    end: stationTime(r.end_time, r.time_zone),
    frames: r.frame_num,
    trigger: r.trigger_type,
    storagePath: onDrive(r.storage_path) ? r.storage_path : undefined,
  };
}

/** The JSON a recording is listed as. */
const listed = (rec) => ({
  name: rec.name,
  cipherId: rec.cipherId,
  start: rec.start?.toISOString(),
  end: rec.end?.toISOString(),
  frames: rec.frames,
  trigger: rec.trigger,
});

export function createRecordings(ctx) {
  const { eufy } = ctx;
  const mux = ctx.muxClip ?? muxMp4;
  const log = (...a) => ctx.eventLog?.(...a);
  /**
   * Per station, from its latest list: `paths` maps `${sn}/${name}` of every listed recording to its drive
   * path, or null on internal storage; `dirs` maps a camera to the drive folder its newest row named, or
   * null when that row was on internal storage. A camera with no row in the latest list keeps its folder.
   */
  const stationPaths = new Map();
  /** Per station, the last list read started here: `{ at, pending }`. */
  const listReads = new Map();
  const RELIST_MS = 5 * 60_000;

  /**
   * Where the station keeps recording `name` of camera `sn`, as `{ storagePath, guessed }`. A listed
   * recording takes the path its row named (none on internal storage). One no row in the latest list
   * named (an older day) is guessed in the camera's drive folder. Neither: `{}`, and the SDK asks
   * internal storage.
   */
  function storagePathOf(sn, name) {
    for (const { paths } of stationPaths.values()) {
      if (paths.has(`${sn}/${name}`)) return { storagePath: paths.get(`${sn}/${name}`) ?? undefined, guessed: false };
    }
    for (const { dirs } of stationPaths.values()) {
      const dir = dirs.get(sn);
      if (dir) return { storagePath: `${dir}/${name.slice(0, 6)}/${name}/${name}.zxvideo`, guessed: true };
    }
    return {};
  }

  /** Whether any list read here placed camera `sn`, on a drive or on internal storage. */
  const placed = (sn) => [...stationPaths.values()].some(({ dirs }) => dirs.has(sn));

  /**
   * Read a HomeBase 3's list for a download no list placed yet: once at a time per station, and not again
   * within RELIST_MS of the last try, whether it failed or found nothing.
   */
  async function relist(stationSn) {
    if (!String(stationSn).startsWith("T8030")) return;
    const last = listReads.get(stationSn);
    if (last?.pending) return last.pending;
    if (last && Date.now() - last.at < RELIST_MS) return;
    const pending = stationRecordings(stationSn).finally(() => listReads.set(stationSn, { at: Date.now() }));
    listReads.set(stationSn, { at: Date.now(), pending });
    return pending;
  }

  /** The camera's SDK handle when it offers stored recordings: `{ cam, device }`, or `{ status, error }`. */
  async function cameraOf(sn) {
    let device;
    try {
      device = await eufy.getDevice(sn);
    } catch (e) {
      return { status: 404, error: String(e?.message ?? e) };
    }
    const cam = device.camera?.();
    if (typeof cam?.downloadRecording !== "function")
      return { status: 404, error: "no stored recordings on this device" };
    return { cam, device };
  }

  /** The station serial a camera's recordings are listed by. */
  async function stationOf(sn, device) {
    const own = device?.stationSn ?? device?.raw?.station_sn;
    if (own) return own;
    const listed = (await eufy.getDevices()).find((d) => (d.sn ?? d.serialNumber) === sn);
    return listed?.stationSn ?? listed?.raw?.station_sn;
  }

  /** Every recording a station lists today, by camera serial, newest first. */
  async function stationRecordings(stationSn) {
    const read = () => eufy.readStationTable(stationSn, "history_record_info");
    const rows = await (ctx.withDbLock ? ctx.withDbLock(read) : read());
    const byCamera = new Map();
    const paths = new Map();
    const dirs = new Map(stationPaths.get(stationSn)?.dirs);
    const newest = new Map();
    for (const row of rows) {
      const rec = recordingOf(row);
      if (!rec) continue;
      paths.set(`${rec.deviceSn}/${rec.name}`, rec.storagePath ?? null);
      if (!(newest.get(rec.deviceSn) >= rec.name)) {
        newest.set(rec.deviceSn, rec.name);
        dirs.set(rec.deviceSn, rec.storagePath ? cameraDirOf(rec.storagePath) : null);
      }
      const list = byCamera.get(rec.deviceSn) ?? [];
      if (!list.some((r) => r.name === rec.name)) list.push(rec);
      byCamera.set(rec.deviceSn, list);
    }
    for (const list of byCamera.values()) list.sort((a, b) => b.name.localeCompare(a.name));
    stationPaths.set(stationSn, { paths, dirs });
    return byCamera;
  }

  /** `{ recordings }` for `sn`, or `{ status, error }`. */
  async function listRecordings(sn) {
    const found = await cameraOf(sn);
    if (!found.cam) return found;
    const stationSn = await stationOf(sn, found.device);
    if (!stationSn) return { status: 404, error: "no station for this device" };
    try {
      const list = (await stationRecordings(stationSn)).get(sn) ?? [];
      return { recordings: list.map(listed) };
    } catch (e) {
      log(`/recordings ${sn} failed: ${e?.message ?? e}`);
      return { status: 502, error: String(e?.message ?? e) };
    }
  }

  /** One recording of `sn` as `{ mp4 }`, or `{ status, error, reason? }`. */
  async function recordingMp4(sn, name, { cipherId = 0 } = {}) {
    if (!STAMP.test(name)) return { status: 400, error: "a recording name is its yyyyMMddHHmmss stamp" };
    const found = await cameraOf(sn);
    if (!found.cam) return found;
    // A download for a camera no list placed yet: read its station's list, so a drive path is known.
    if (!placed(sn)) {
      try {
        const stationSn = await stationOf(sn, found.device);
        if (stationSn) await relist(stationSn);
      } catch (e) {
        log(`/recording ${sn} ${name}: reading the station's list failed: ${e?.message ?? e}`);
      }
    }
    try {
      const clip = await downloadAt(found.cam, sn, name, cipherId);
      const file = path.join(ctx.eventImageDir, `recording-${sn}-${name}-${randomUUID()}.mp4`); // one per request
      const mp4 = await muxToBuffer(clip, file);
      log(
        `/recording ${sn} ${name}: ${clip.frames} frames, ${clip.missingFrames} missing, ${clip.durationMs} ms` +
          `${clip.codec ? `, ${clip.codec}` : ""}${clip.audio?.length ? ", with audio" : ""}`,
      );
      return { mp4, clip };
    } catch (e) {
      log(`/recording ${sn} ${name} failed: ${e?.message ?? e}`);
      if (e?.reason === "no-data") return { status: 404, error: String(e.message), reason: e.reason };
      return e?.reason
        ? { status: 502, error: String(e.message), reason: e.reason }
        : { status: 500, error: String(e?.message ?? e) };
    }
  }

  /**
   * Download recording `name` of camera `sn` from where its station keeps it. A guessed drive path the
   * station holds nothing at is asked once more on internal storage, as before drives were known here.
   */
  async function downloadAt(cam, sn, name, cipherId) {
    const { storagePath, guessed } = storagePathOf(sn, name);
    if (!storagePath) return cam.downloadRecording({ recording: name, cipherId });
    try {
      return await cam.downloadRecording({ recording: name, cipherId, storagePath });
    } catch (e) {
      if (!guessed || e?.reason !== "no-data") throw e;
      log(`/recording ${sn} ${name}: nothing at ${storagePath}, asking internal storage`);
      return cam.downloadRecording({ recording: name, cipherId });
    }
  }

  /** Mux `clip` through `file` and answer the mp4's bytes, leaving nothing behind. */
  async function muxToBuffer(clip, file) {
    try {
      await mux(clip, file);
      return await fs.promises.readFile(file);
    } finally {
      await fs.promises.rm(file, { force: true });
    }
  }

  return { listRecordings, recordingMp4, stationRecordings, cameraOf, stationOf, downloadAt };
}
