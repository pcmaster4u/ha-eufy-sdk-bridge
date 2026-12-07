// The recordings a HomeBase 3 lists for an earlier day. Its whole-table read of `history_record_info` answers
// the current day only, so an earlier day is asked with a dated query of the same table.
//
// The vendor app reads a HomeBase 3's history with inner cmd 10011 (the station's `query_event_list_cmd`),
// one day at a time, newest first, paged by record id: page 1 from `start_id` 0, each later page from the
// oldest `record_id` of the page before, which it repeats as its first row; a page shorter than `count` is
// the last (alaraun/python-eufy-home-security, docs/protocol/commands.md; keesmod/eufy-mega-client, a
// T8030 probed 2026-12-04). Inner cmd 10006 answers the newest `count` rows of the day and has no cursor
// (capped at 100 rows on some firmware); 10017, the SDK's `queryRecordPage`, is refused with -6006 (seen
// live on a T8030 here, and in mega-yfue/eufy-sdk#710). 10011 is tried first, 10006 is the fallback; the
// one that answers recordings of the day is kept per station.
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
/** Rows asked per 10011 page, pages per day at most, and the pause between two queries. */
export const PAGE = 50;
export const MAX_PAGES = 60;
/** Rows asked of 10006, and the cap some firmware puts on its answer: a day that fills either is incomplete. */
export const BY_DATE_COUNT = 500;
export const BY_DATE_CAP = 100;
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

/**
 * The dated queries, in the order they are tried: `history` pages by record id (`paged`), `by-date` is one
 * page. `day` and `next` are `yyyyMMdd`, the day and the one after, as the app asks one day; `startId` the
 * record id a 10011 page starts from.
 */
export const QUERIES = [
  {
    id: "history",
    innerCmd: 10011,
    paged: true,
    query: (day, next, startId = 0) => ({
      count: PAGE,
      start_date: day,
      end_date: next,
      start_id: startId,
      end_id: 1,
      flag: 0,
      need_ai: 1,
      res_unzip: 1,
      update_time: "0",
      start_time: "0",
      alarm_id: "",
    }),
  },
  {
    id: "by-date",
    innerCmd: 10006,
    paged: false,
    query: (day, next) => ({
      count: BY_DATE_COUNT,
      detection_type: 0,
      device_info: [],
      end_date: next,
      event_type: 0,
      flag: 0,
      res_unzip: 1,
      start_date: day,
      start_time: `${day}000000`,
      storage_cloud: -1,
      ai_type: 0,
    }),
  },
];

/**
 * The record rows of one reply. A 10011 reply groups rows by table (`{table_name, payload:[…]}`), and only
 * the `history_record_info` group holds recordings (the others, face rows among them, are dropped); a 10006
 * reply is the rows themselves.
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

/** A row's `record_id` as a number, or undefined. */
const recordIdOf = (row) => {
  const id = Number((row?.payload ?? row)?.record_id);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

/** The last four characters of a serial: enough to tell cameras apart in a log, not to name them. */
const short = (sn) => `…${String(sn ?? "").slice(-4)}`;

/**
 * `recordingOf` turns a row into a recording (recordings.mjs); `read(stationSn, innerCmd, query)` sends one
 * query and answers its rows; `sleep(ms)`. `log` gets one line per day read, `debug` one per page.
 */
export function createHistory({ recordingOf, read, log = () => {}, debug = () => {}, sleep, now = () => Date.now() }) {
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

  /** Add the recordings of `day` among `rows` to `recs`; answers how many each camera got and the oldest stamp. */
  function collect(rows, day, recs) {
    const perCamera = new Map();
    let oldest;
    for (const row of rows) {
      let rec;
      try {
        rec = recordingOf(row);
      } catch {
        rec = undefined; // a row the bridge cannot read: it pages, but lists nothing
      }
      const stamp = stampOf(row?.payload ?? row, rec);
      if (stamp && !(oldest <= stamp)) oldest = stamp;
      if (!rec || !rec.name.startsWith(day)) continue;
      const key = `${rec.deviceSn}/${rec.name}`;
      if (recs.has(key)) continue;
      recs.set(key, rec);
      perCamera.set(short(rec.deviceSn), (perCamera.get(short(rec.deviceSn)) ?? 0) + 1);
    }
    return { perCamera, oldest };
  }

  const counts = (m) =>
    [...m]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([sn, n]) => `${sn}:${n}`)
      .join(" ") || "none";

  /**
   * One day of one query: `{ recs, complete, pages, rows, end }`, the day's recordings by `${sn}/${name}`.
   * 10011 pages go back by record id until a page shorter than PAGE, a page that does not move back, or one
   * that reaches the day before. 10006 is one page, complete unless it filled its count or the cap.
   */
  async function readWith(q, stationSn, day) {
    const next = dayAfter(day);
    const recs = new Map();
    const tag = `history ${short(stationSn)} ${day} ${q.id}`;
    let startId = 0;
    let rowsSeen = 0;
    let end = `stopped at ${MAX_PAGES} pages`;
    let complete = false;
    let page = 0;
    for (; page < MAX_PAGES; page++) {
      if (page) await pause(PAGE_PAUSE_MS);
      const rows = rowsOf(await read(stationSn, q.innerCmd, q.query(day, next, startId)));
      rowsSeen += rows.length;
      const { perCamera, oldest } = collect(rows, day, recs);
      const ids = rows.map(recordIdOf).filter((id) => id !== undefined);
      const low = ids.length ? Math.min(...ids) : undefined;
      debug(
        `${tag} page ${page + 1}: start_id ${startId}, ${rows.length} rows, new of the day ${counts(perCamera)}, ` +
          `ids ${ids.length ? `${Math.max(...ids)}..${low}` : "none"}, oldest ${oldest ?? "none"}`,
      );
      if (!q.paged) {
        complete = !(rows.length >= BY_DATE_COUNT || rows.length === BY_DATE_CAP);
        end = complete ? "one page, under the cap" : `one page of ${rows.length} rows: may be capped`;
        page++;
        break;
      }
      if (rows.length < PAGE) {
        complete = true;
        end = `page of ${rows.length} rows: the last`;
        page++;
        break;
      }
      if (oldest && oldest < `${day}000000`) {
        complete = true;
        end = "reached the day before";
        page++;
        break;
      }
      if (low === undefined || (startId && !(low < startId))) {
        end = "the page did not move back";
        page++;
        break;
      }
      startId = low;
    }
    debug(`${tag}: ${end}`);
    return { recs, complete, pages: page, rows: rowsSeen, end };
  }

  /** Read `day` of `stationSn`: the chosen query, else each in turn until one answers rows of the day. */
  async function readDay(stationSn, day) {
    const h = held.get(stationSn);
    if (h && h.until > now()) throw Object.assign(new Error(h.error), { status: 502, held: true });
    const known = chosen.get(stationSn);
    const skip = unanswered.get(stationSn) ?? new Set();
    let order = known ? [known] : QUERIES.filter((q) => !skip.has(q.id));
    if (!order.length) {
      skip.clear();
      order = QUERIES;
    }
    const codes = [];
    let empty;
    for (const [i, q] of order.entries()) {
      if (i) await pause(PAGE_PAUSE_MS);
      let got;
      try {
        got = await readWith(q, stationSn, day);
      } catch (e) {
        const code = refusalOf(e);
        if (code === undefined) {
          // no reply: the station is busy or gone; nothing more is sent to it for a while
          if (!known) unanswered.set(stationSn, skip.add(q.id));
          throw hold(stationSn, RETRY_MS, `no reply to the dated query ${q.id}: ${e?.message ?? e}`);
        }
        log(`history ${short(stationSn)} ${day}: query ${q.id} refused with ${code}`);
        if (known) {
          chosen.delete(stationSn); // every query is tried again once the hold is over
          throw hold(stationSn, RETRY_MS, `the station refused its dated query (${q.id} ${code})`);
        }
        codes.push(`${q.id} ${code}`);
        continue;
      }
      const perCamera = new Map();
      for (const rec of got.recs.values())
        perCamera.set(short(rec.deviceSn), (perCamera.get(short(rec.deviceSn)) ?? 0) + 1);
      log(
        `history ${short(stationSn)} ${day}: ${q.id}, ${got.pages} pages, ${got.rows} rows, ` +
          `${got.recs.size} recordings of the day (${counts(perCamera)}), ${got.end}`,
      );
      if (got.recs.size || known) {
        if (!known) log(`history ${short(stationSn)}: query ${q.id} answers, kept for this station`);
        chosen.set(stationSn, q);
        unanswered.delete(stationSn);
        return got;
      }
      empty ??= got; // answered, but no recording of the day: the day may be empty, or the query ignored
    }
    if (empty) return empty;
    throw hold(stationSn, REFUSED_MS, `the station refused every dated query (${codes.join(", ")})`);
  }

  /**
   * `{ byCamera, complete }` of `day` (`yyyyMMdd`) on `stationSn`, recordings newest first, or
   * `{ status, error }`; `complete` false when the station's answer may have been cut short.
   * A day read is kept HISTORY_MS, a failed one RETRY_MS; reads of one station go one at a time, at most
   * MAX_QUEUED waiting.
   */
  async function historyDay(stationSn, day) {
    sweep();
    const key = `${stationSn}/${day}`;
    const kept = days.get(key);
    if (kept)
      return kept.error
        ? { status: kept.status, error: kept.error }
        : { byCamera: kept.byCamera, complete: kept.complete };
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
          ({ recs, complete }) => {
            const byCamera = new Map();
            const paths = new Map();
            for (const [k, rec] of recs) {
              paths.set(k, rec.storagePath ?? null);
              const list = byCamera.get(rec.deviceSn) ?? [];
              list.push(rec);
              byCamera.set(rec.deviceSn, list);
            }
            for (const list of byCamera.values()) list.sort((a, b) => b.name.localeCompare(a.name));
            days.set(key, { at: now(), byCamera, complete });
            named.set(key, { at: now(), paths });
            return { byCamera, complete };
          },
          (e) => {
            const out = { status: e?.status ?? 502, error: String(e?.message ?? e) };
            log(`history ${short(stationSn)} ${day} failed: ${out.error}`);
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
