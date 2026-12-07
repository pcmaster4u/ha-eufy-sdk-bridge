// The recordings a HomeBase 3 lists for an earlier day. Its whole-table read of `history_record_info` answers
// the current day only, so an earlier day is asked with a dated query of the same table. Which query a
// station answers is not settled: the SDK's `queryRecordPage` form (inner cmd 10017 without devices) is
// refused with -6006 by HomeBase 3 stations with a drive (mega-yfue/eufy-sdk#710). The forms below are the
// ones the vendor app's requests are known by (eufy-security-client's databaseQueryLocal and
// databaseQueryByDate), tried one request at a time until one answers rows of the day asked; that one is
// kept per station.
//
//   GET /recordings/<sn>?day=YYYY-MM-DD   that day's recordings for a camera, newest first, as JSON

/** A day as the route takes it. */
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const STAMP = /^\d{14}$/;

/** How long a read day's list is served from memory: an earlier day changes only as storage rolls over. */
export const HISTORY_MS = 30 * 60_000;
/** How long the paths a read day's rows named serve its downloads. */
export const PATHS_MS = 24 * 60 * 60_000;
/** After a read of a day failed, it is not read again within this; nor is the station after no reply. */
export const RETRY_MS = 5 * 60_000;
/** After a station refused every query, none is sent to it again within this. */
export const REFUSED_MS = 60 * 60_000;
/** Rows asked per page, pages per day at most, and the pause between two queries. */
export const PAGE = 50;
export const MAX_PAGES = 40;
export const PAGE_PAUSE_MS = 1_000;
/** Days of one station waiting to be read at most; more are answered 503. */
export const MAX_QUEUED = 4;
/** How far back a day may be asked: a HomeBase 3 keeps about two weeks. */
export const MAX_DAYS_BACK = 31;

const ymdOf = (at) =>
  `${at.getUTCFullYear()}${String(at.getUTCMonth() + 1).padStart(2, "0")}${String(at.getUTCDate()).padStart(2, "0")}`;

/** `YYYY-MM-DD` as the `yyyyMMdd` the station's queries take, or undefined when it is not a calendar day. */
export function parseDay(day) {
  const m = DAY.exec(day ?? "");
  if (!m) return undefined;
  const at = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (at.getUTCFullYear() !== +m[1] || at.getUTCMonth() !== +m[2] - 1 || at.getUTCDate() !== +m[3]) return undefined;
  return `${m[1]}${m[2]}${m[3]}`;
}

/** The `yyyyMMdd` `n` days after `yyyyMMdd` (before, for a negative `n`). */
export function addDays(ymd, n) {
  return ymdOf(new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8) + n)));
}
export const dayAfter = (ymd) => addDays(ymd, 1);

/** The `yyyyMMdd` it is at `nowMs` in the zone `±HHMM` a station's rows name, else on the bridge host. */
export function today(zone, nowMs = Date.now()) {
  const z = /^([+-])(\d{2})(\d{2})$/.exec(zone ?? "");
  if (!z) {
    const at = new Date(nowMs);
    return `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, "0")}${String(at.getDate()).padStart(2, "0")}`;
  }
  const shift = (z[1] === "-" ? -1 : 1) * (+z[2] * 60 + +z[3]) * 60_000;
  return ymdOf(new Date(nowMs + shift));
}

/** `yyyyMMddHHmmss` moved by `sec` seconds. */
function shiftStamp(stamp, sec) {
  const s = stamp;
  const at = new Date(
    Date.UTC(
      +s.slice(0, 4),
      +s.slice(4, 6) - 1,
      +s.slice(6, 8),
      +s.slice(8, 10),
      +s.slice(10, 12),
      +s.slice(12, 14) + sec,
    ),
  );
  return `${ymdOf(at)}${String(at.getUTCHours()).padStart(2, "0")}${String(at.getUTCMinutes()).padStart(2, "0")}${String(at.getUTCSeconds()).padStart(2, "0")}`;
}

const deviceInfo = (cameras) => cameras.map((sn) => ({ device_sn: sn }));

/**
 * The dated queries, in the order they are tried. Each answers its inner cmd and the query of one page:
 * `day` and `next` are `yyyyMMdd` (the end date taken as exclusive, as the SDK's example pages it; rows
 * outside the day are dropped either way), `cursor` a `yyyyMMddHHmmss` to page from, undefined for the
 * first page.
 */
export const QUERIES = [
  {
    id: "local",
    innerCmd: 10017,
    query: (day, next, cursor, cameras) => ({
      count: PAGE,
      detection_type: 0,
      device_info: deviceInfo(cameras),
      end_date: next,
      event_type: 0,
      flag: 0,
      res_unzip: 1,
      start_date: day,
      start_time: cursor ?? "0",
      storage_cloud: -1,
      ai_type: 0,
    }),
  },
  {
    id: "local-from-day",
    innerCmd: 10017,
    query: (day, next, cursor, cameras) => ({
      count: PAGE,
      detection_type: 0,
      device_info: deviceInfo(cameras),
      end_date: next,
      event_type: 0,
      flag: 0,
      res_unzip: 1,
      start_date: day,
      start_time: cursor ?? `${day}000000`,
      storage_cloud: -1,
      ai_type: 0,
    }),
  },
  {
    id: "by-date",
    innerCmd: 10006,
    query: (day, next, cursor, cameras) => ({
      count: PAGE,
      detection_type: 0,
      device_info: deviceInfo(cameras),
      end_date: next,
      event_type: 0,
      flag: 0,
      res_unzip: 1,
      start_date: day,
      start_time: cursor ?? `${day}000000`,
      storage_cloud: -1,
      ai_type: 0,
    }),
  },
  {
    id: "sdk",
    innerCmd: 10017,
    query: (day, next, cursor) => ({
      count: PAGE,
      start_date: day,
      end_date: next,
      start_time: cursor ?? "0",
      event_type: 0,
      ai_type: 0,
      storage_cloud: -1,
      trigger_type: 0,
      detection_type: 0,
      flag: 0,
    }),
  },
];

/**
 * The record rows of one reply. A 10017 reply groups rows by table (`{table_name, payload:[…]}`), and only
 * the `history_record_info` group holds recordings; a 10006 reply is the rows themselves.
 */
export function rowsOf(reply) {
  const out = [];
  for (const item of Array.isArray(reply) ? reply : []) {
    if (!item || typeof item !== "object") continue;
    if ("table_name" in item) {
      if (item.table_name === "history_record_info" && Array.isArray(item.payload)) out.push(...item.payload);
    } else out.push(item);
  }
  return out;
}

/** The station's refusal code in a failed read, or undefined when the read failed otherwise (no reply, …). */
export const refusalOf = (e) => {
  const m = /refused: (-?\d+)/.exec(e?.message ?? "");
  return m ? Number(m[1]) : undefined;
};

/**
 * A row's `yyyyMMddHHmmss` for paging: its start time, else its recording name; undefined when neither is
 * one. A row that stored no video pages like any other.
 */
function stampOf(row, rec) {
  const start = String(row?.start_time ?? "").replace(/\D/g, "");
  if (STAMP.test(start)) return start;
  return STAMP.test(rec?.name ?? "") ? rec.name : undefined;
}

/**
 * `recordingOf` turns a row into a recording (recordings.mjs); `read(stationSn, innerCmd, query)` sends one
 * query and answers its rows; `cameras(stationSn)` the serials of the station's cameras; `sleep(ms)`.
 */
export function createHistory({ recordingOf, read, cameras, log = () => {}, sleep, now = () => Date.now() }) {
  const pause = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  /** Per `${station}/${yyyyMMdd}`: `{ at, byCamera }` read, or `{ at, error, status }` failed. */
  const days = new Map();
  /** Per `${station}/${yyyyMMdd}`: `{ at, paths }`, the path each listed recording's row named (null: internal). */
  const named = new Map();
  /** Per `${station}/${yyyyMMdd}`, the read in progress. */
  const pending = new Map();
  /** Per station, the query that answered rows of a day. */
  const chosen = new Map();
  /** Per station, while no query is sent to it: `{ until, error }`. */
  const held = new Map();
  /** Per station, the queries that went unanswered while none was chosen: the next search starts past them. */
  const unanswered = new Map();
  /** Per station, the tail of its reads: one at a time. */
  const queues = new Map();

  function sweep() {
    const t = now();
    for (const [key, entry] of days) if (entry.at <= t - (entry.error ? RETRY_MS : HISTORY_MS)) days.delete(key);
    for (const [key, entry] of named) if (entry.at <= t - PATHS_MS) named.delete(key);
    for (const [sn, h] of held) if (h.until <= t) held.delete(sn);
  }

  function hold(stationSn, ms, error) {
    held.set(stationSn, { until: now() + ms, error });
    const err = new Error(error);
    err.status = 502;
    return err;
  }

  /**
   * One day of one query, every page: the day's recordings by `${sn}/${name}`.
   * Pages go back, each asked from just after the oldest row so far (`start_time` as the SDK documents it;
   * a second's overlap, so rows of one second split by a page are not lost). A station that takes
   * `start_time` as where a page starts answers rows newer than that instead: the pages then go forward,
   * once, from the newest row so far. Rows of one recording count once; rows without video page too.
   */
  async function readWith(q, stationSn, day, cams) {
    const next = dayAfter(day);
    const recs = new Map();
    let cursor;
    let back = true;
    let edge; // back: the oldest row so far; forward: the newest
    let newestSeen;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (page) await pause(PAGE_PAUSE_MS);
      const rows = rowsOf(await read(stationSn, q.innerCmd, q.query(day, next, cursor, cams)));
      let oldest;
      let newest;
      for (const row of rows) {
        let rec;
        try {
          rec = recordingOf(row);
        } catch {
          rec = undefined; // a row the bridge cannot read: it pages, but lists nothing
        }
        const stamp = stampOf(row, rec);
        if (stamp && !(oldest <= stamp)) oldest = stamp;
        if (stamp && !(newest >= stamp)) newest = stamp;
        if (!rec || !rec.name.startsWith(day)) continue;
        const key = `${rec.deviceSn}/${rec.name}`;
        if (!recs.has(key)) recs.set(key, rec);
      }
      if (!oldest) break; // an empty page
      if (!(newestSeen >= newest)) newestSeen = newest;
      if (back) {
        if (edge === undefined || oldest < edge) {
          if (oldest < `${day}000000`) break; // past the day's start
          edge = oldest;
          cursor = shiftStamp(oldest, 1);
          continue;
        }
        if (!(newest > edge)) break; // nothing older: the day is done
        back = false; // rows newer than asked: this station pages forward
        edge = newestSeen;
        cursor = shiftStamp(newestSeen, -1);
        continue;
      }
      if (!(newest > edge) || newest >= `${next}000000`) break;
      edge = newest;
      cursor = shiftStamp(newest, -1);
    }
    return recs;
  }

  /** Read `day` of `stationSn`: the chosen query, else each in turn until one answers rows of the day. */
  async function readDay(stationSn, day) {
    const h = held.get(stationSn);
    if (h && h.until > now()) throw Object.assign(new Error(h.error), { status: 502, held: true });
    const cams = (await cameras(stationSn)).filter((sn) => typeof sn === "string" && sn);
    const known = chosen.get(stationSn);
    const skip = unanswered.get(stationSn) ?? new Set();
    let order = known ? [known] : QUERIES.filter((q) => !skip.has(q.id));
    if (!order.length) {
      skip.clear();
      order = QUERIES;
    }
    const codes = [];
    let empty = false;
    for (const [i, q] of order.entries()) {
      if (i) await pause(PAGE_PAUSE_MS);
      let recs;
      try {
        recs = await readWith(q, stationSn, day, cams);
      } catch (e) {
        const code = refusalOf(e);
        if (code === undefined) {
          // no reply: the station is busy or gone; nothing more is sent to it for a while
          if (!known) unanswered.set(stationSn, skip.add(q.id));
          throw hold(stationSn, RETRY_MS, `no reply to the dated query ${q.id}: ${e?.message ?? e}`);
        }
        log(`history ${stationSn} ${day}: query ${q.id} refused with ${code}`);
        if (known) {
          chosen.delete(stationSn); // every query is tried again once the hold is over
          throw hold(stationSn, RETRY_MS, `the station refused its dated query (${q.id} ${code})`);
        }
        codes.push(`${q.id} ${code}`);
        continue;
      }
      if (recs.size || known) {
        if (!known) log(`history ${stationSn}: query ${q.id} answers, kept for this station`);
        chosen.set(stationSn, q);
        unanswered.delete(stationSn);
        return recs;
      }
      empty = true; // answered, but no recording of the day: the day may be empty, or the query ignored
    }
    if (empty) return new Map();
    throw hold(stationSn, REFUSED_MS, `the station refused every dated query (${codes.join(", ")})`);
  }

  /**
   * `{ byCamera }` of `day` (`yyyyMMdd`) on `stationSn`, recordings newest first, or `{ status, error }`.
   * A day read is kept HISTORY_MS, a failed one RETRY_MS; reads of one station go one at a time, at most
   * MAX_QUEUED waiting.
   */
  async function historyDay(stationSn, day) {
    sweep();
    const key = `${stationSn}/${day}`;
    const kept = days.get(key);
    if (kept) return kept.error ? { status: kept.status, error: kept.error } : { byCamera: kept.byCamera };
    const h = held.get(stationSn);
    if (h) return { status: 502, error: h.error };
    let job = pending.get(key);
    if (!job) {
      const waiting = [...pending.keys()].filter((k) => k.startsWith(`${stationSn}/`)).length;
      if (waiting >= MAX_QUEUED) return { status: 503, error: `${waiting} days of this station are being read` };
      const prev = queues.get(stationSn) ?? Promise.resolve();
      job = prev
        .then(() => readDay(stationSn, day))
        .then(
          (recs) => {
            const byCamera = new Map();
            const paths = new Map();
            for (const [k, rec] of recs) {
              paths.set(k, rec.storagePath ?? null);
              const list = byCamera.get(rec.deviceSn) ?? [];
              list.push(rec);
              byCamera.set(rec.deviceSn, list);
            }
            for (const list of byCamera.values()) list.sort((a, b) => b.name.localeCompare(a.name));
            days.set(key, { at: now(), byCamera });
            named.set(key, { at: now(), paths });
            return { byCamera };
          },
          (e) => {
            const out = { status: e?.status ?? 502, error: String(e?.message ?? e) };
            log(`history ${stationSn} ${day} failed: ${out.error}`);
            if (!e?.held) days.set(key, { at: now(), ...out });
            return out;
          },
        )
        .finally(() => pending.delete(key));
      pending.set(key, job);
      queues.set(
        stationSn,
        job.then(() => undefined),
      );
    }
    return job;
  }

  /** The path a read day's row named for recording `name` of camera `sn`: a string, null (internal), or undefined. */
  function placeOf(stationSn, sn, name) {
    const entry = named.get(`${stationSn}/${name.slice(0, 8)}`);
    if (!entry || entry.at <= now() - PATHS_MS) return undefined;
    return entry.paths.get(`${sn}/${name}`);
  }

  return { historyDay, placeOf };
}
