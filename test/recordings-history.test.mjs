// An earlier day's recordings on a HomeBase 3: GET /recordings/<sn>?day=YYYY-MM-DD reads the day with inner
// cmd 10011 page by page by record id, as the vendor app does, else with 10006 (recording-history.mjs).
//
// The fake station below answers as a T8030 was seen to: 10011 newest first, a page asked from start_id
// repeating that row first; 10006 the newest rows of the first day of the range, at most its cap, with no
// cursor; 10017 refused with -6006.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  addDays,
  dayAfter,
  parseDay,
  today,
  BY_DATE_CAP,
  BY_DATE_COUNT,
  HISTORY_MS,
  MAX_DAYS_BACK,
  MAX_QUEUED,
  PAGE,
  REFUSED_MS,
  RETRY_MS,
} from "../src/recording-history.mjs";
import { LATE_REPLY_MS } from "../src/recordings.mjs";
import { row, setup, get } from "./helpers/recordings-fixture.mjs";

const HB3 = "T8030HB3TEST0001";
const DAY = "2026-11-20";
const YMD = "20261120";
const list = async (handler, url) => {
  const out = await get(handler, url);
  return { code: out.code, ...JSON.parse(out.body) };
};
const driveRow = (sn, stamp, extra = {}) =>
  row(sn, stamp, {
    station_sn: HB3,
    storage_path: `/zx/hdd_data0/Camera02/${stamp.slice(0, 6)}/${stamp}/${stamp}.zxvideo`,
    ...extra,
  });
/** `n` recordings of `sn` on `ymd`, `step` minutes apart from `fromMin` past midnight. */
const dayRows = (sn, ymd, n, { fromMin = 5, step = 10 } = {}) =>
  Array.from({ length: n }, (_, i) => {
    const min = fromMin + i * step;
    const hh = String(Math.floor(min / 60)).padStart(2, "0");
    const mm = String(min % 60).padStart(2, "0");
    return driveRow(sn, `${ymd}${hh}${mm}00`);
  });
const stamp = (r) => r.start_time.replace(/\D/g, "");
/** Record ids as a HomeBase 3 numbers them: the day, then a five-digit counter in recording order. */
function numbered(rows) {
  const counters = new Map();
  return [...rows]
    .sort((a, b) => stamp(a).localeCompare(stamp(b)))
    .map((r) => {
      const day = stamp(r).slice(0, 8);
      const n = (counters.get(day) ?? 0) + 1;
      counters.set(day, n);
      return { ...r, record_id: Number(`${day}${String(n).padStart(5, "0")}`) };
    });
}
const refuse = (code) => {
  throw new Error(`readDatabase: history_record_info refused: ${code}`);
};

/** A T8030 holding `rows`, as seen. `cap` bounds a 10006 answer; `refuses` names inner cmds it refuses. */
function station(rows, { cap = BY_DATE_CAP, refuses = [10017] } = {}) {
  const all = numbered(rows);
  return (sn, { innerCmd, query }) => {
    if (refuses.includes(innerCmd)) refuse(-6006);
    const newestFirst = all
      .filter((r) => stamp(r) >= `${query.start_date}000000` && stamp(r) < `${query.end_date}000000`)
      .sort((a, b) => b.record_id - a.record_id);
    if (innerCmd === 10011) {
      const from = query.start_id ? newestFirst.filter((r) => r.record_id <= query.start_id) : newestFirst;
      return [
        { table_name: "history_record_info", payload: from.slice(0, query.count) },
        { table_name: "record_crop_picture_info", payload: [{ record_id: 1, crop_path: "/x.jpg" }] },
        { table_name: "face_feature_info", payload: [{ person_id: 1 }] },
      ];
    }
    if (innerCmd === 10006) {
      return newestFirst.filter((r) => stamp(r).startsWith(query.start_date)).slice(0, Math.min(query.count, cap));
    }
    throw new Error(`unexpected inner cmd ${innerCmd}`);
  };
}

test("parseDay and addDays: calendar days only, and days across a month and a year", () => {
  assert.equal(parseDay("2026-11-20"), "20261120");
  for (const bad of ["2026-02-30", "2026-1-01", "20261120", "", undefined, "2026-11-20x"])
    assert.equal(parseDay(bad), undefined, bad);
  assert.equal(dayAfter("20261130"), "20261201");
  assert.equal(dayAfter("20261231"), "20270101");
  assert.equal(dayAfter("20280228"), "20280229");
  assert.equal(addDays("20260101", -1), "20251231");
});

test("?day=: a malformed, future or too old day is refused before the station is asked", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: () => [] });
  assert.equal((await get(handler, "/recordings/CAM1?day=2026-13-01")).code, 400);
  assert.equal((await get(handler, "/recordings/CAM1?day=")).code, 400);
  assert.equal((await get(handler, "/recordings/CAM1?day=2999-01-01")).code, 400);
  const old = addDays(today(), -MAX_DAYS_BACK - 2);
  assert.equal(
    (await get(handler, `/recordings/CAM1?day=${old.slice(0, 4)}-${old.slice(4, 6)}-${old.slice(6)}`)).code,
    400,
  );
  assert.equal(calls.history.length, 0);
});

test("?day=: without it nothing changes, the whole-table read answers today", async () => {
  const { handler, calls } = setup({ stationSn: HB3, rows: [driveRow("CAM1", "20260101120000")] });
  const out = await list(handler, "/recordings/CAM1");
  assert.equal(out.recordings.length, 1);
  assert.equal(out.day, undefined);
  assert.equal(calls.history.length, 0);
});

test("?day= today: the whole-table read, that day's rows only", async () => {
  const ymd = today("-0600");
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", `${ymd}120000`), driveRow("CAM1", `${dayAfter(ymd)}000500`)],
  });
  const out = await list(handler, `/recordings/CAM1?day=${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`);
  assert.deepEqual(
    out.recordings.map((r) => r.name),
    [`${ymd}120000`],
  );
  assert.equal(calls.history.length, 0);
});

test("?day= today is the station's date, in the zone its rows name", async () => {
  const ymd = today("+1400");
  const { handler, calls } = setup({ stationSn: HB3, rows: [row("CAM1", `${ymd}010000`, { time_zone: "+1400" })] });
  const out = await list(handler, `/recordings/CAM1?day=${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`);
  assert.deepEqual(
    out.recordings.map((r) => r.name),
    [`${ymd}010000`],
  );
  assert.equal(calls.history.length, 0);
});

test("?day=: an earlier day on another station is not asked", async () => {
  const { handler, calls } = setup({ history: () => [] });
  assert.equal((await get(handler, `/recordings/CAM1?day=${DAY}`)).code, 501);
  assert.equal(calls.history.length, 0);
});

// What the live station showed with 0.9.0-hdd4: one camera recording all evening filled the newest 50 rows,
// and the cameras that recorded in the daytime got none.
test("?day=: a busy evening on one camera no longer hides the day of the others", async () => {
  const busy = dayRows("CAM1", YMD, 130, { fromMin: 18 * 60, step: 2 }); // 18:00 to 22:18
  const daytime = dayRows("CAM2", YMD, 10, { fromMin: 8 * 60, step: 30 }); // 08:00 to 12:30
  const { handler, calls } = setup({ stationSn: HB3, history: station([...busy, ...daytime]) });
  const cam2 = await list(handler, `/recordings/CAM2?day=${DAY}`);
  assert.equal(cam2.code, 200);
  assert.equal(cam2.recordings.length, 10);
  assert.equal(cam2.complete, undefined, "a complete day says nothing more");
  const cam1 = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(cam1.recordings.length, 130);
  assert.equal(new Set(cam1.recordings.map((r) => r.name)).size, 130);
  assert.equal(cam1.recordings[0].name, stamp(busy.at(-1)), "newest first");
  // 140 rows: 50, 50 from the oldest id of page 1 (repeated), then 42, shorter than a page: the last
  assert.equal(calls.history.length, 3);
  assert.deepEqual(
    calls.history.map((h) => h.innerCmd),
    [10011, 10011, 10011],
  );
});

test("?day=: the 10011 query has the field set the app sends, and pages from the previous page's oldest id", async () => {
  const rows = dayRows("CAM1", YMD, PAGE + 5);
  const { handler, calls } = setup({ stationSn: HB3, history: station(rows) });
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.deepEqual(calls.history[0].query, {
    count: PAGE,
    start_date: YMD,
    end_date: "20261121",
    start_id: 0,
    end_id: 1,
    flag: 0,
    need_ai: 1,
    res_unzip: 1,
    update_time: "0",
    start_time: "0",
    alarm_id: "",
  });
  assert.equal(calls.history[0].station, HB3);
  // page 1 holds ids 55..6 (newest first); page 2 is asked from 6 and repeats it
  assert.equal(calls.history[1].query.start_id, Number(`${YMD}00006`));
  assert.equal(calls.history.length, 2);
  assert.ok(calls.locked >= 2, "every page under the bridge's DB lock");
});

test("?day=: a station that refuses 10011 is read with 10006, kept for later days", async () => {
  const rows = [...dayRows("CAM1", YMD, 3), ...dayRows("CAM1", "20261119", 2)];
  const { handler, calls } = setup({ stationSn: HB3, history: station(rows, { refuses: [10011, 10017] }) });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.recordings.length, 3);
  assert.equal(out.complete, undefined);
  assert.deepEqual(
    calls.history.map((h) => h.innerCmd),
    [10011, 10006],
  );
  assert.equal(calls.history[1].query.count, BY_DATE_COUNT);
  assert.deepEqual(calls.history[1].query.device_info, []);
  await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.deepEqual(
    calls.history.slice(2).map((h) => h.innerCmd),
    [10006],
  );
});

test("?day=: a 10006 answer that fills the station's cap is listed, and said to be maybe incomplete", async () => {
  const rows = dayRows("CAM1", YMD, 140, { step: 5 });
  const { handler } = setup({ stationSn: HB3, history: station(rows, { refuses: [10011] }) });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.recordings.length, BY_DATE_CAP);
  assert.equal(out.complete, false);
});

test("?day=: every form refused answers 502 with the codes, and the station is not asked again for an hour", async () => {
  let t = Date.parse("2026-12-01T12:00:00Z");
  let refusing = true;
  const answer = station(dayRows("CAM1", YMD, 1));
  const { handler, calls } = setup({
    stationSn: HB3,
    now: () => t,
    history: (sn, opts) => (refusing ? refuse(-6006) : answer(sn, opts)),
  });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.code, 502);
  assert.match(out.error, /history -6006, by-date -6006/);
  assert.equal(calls.history.length, 2);
  refusing = false;
  t += REFUSED_MS - 1_000;
  assert.equal((await get(handler, "/recordings/CAM1?day=2026-11-19")).code, 502, "held");
  assert.equal(calls.history.length, 2);
  t += 2_000;
  const again = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(again.code, 200);
  assert.equal(again.recordings.length, 1);
});

test("?day=: the kept form refused later fails the day, and every form is tried after RETRY_MS", async () => {
  let t = Date.parse("2026-12-01T12:00:00Z");
  let refusing = false;
  const answer = station([...dayRows("CAM1", YMD, 1), ...dayRows("CAM1", "20261119", 1)]);
  const { handler, calls } = setup({
    stationSn: HB3,
    now: () => t,
    history: (sn, opts) => (refusing && opts.innerCmd === 10011 ? refuse(-6006) : answer(sn, opts)),
  });
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).code, 200);
  refusing = true;
  const n = calls.history.length;
  const failed = await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.equal(failed.code, 502);
  assert.match(failed.error, /history -6006/);
  assert.equal(calls.history.length, n + 1, "the kept form only");
  t += RETRY_MS - 1_000;
  await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.equal(calls.history.length, n + 1, "held");
  t += 2_000;
  const out = await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.equal(out.recordings.length, 1, "10006 answers now");
  assert.equal(calls.history.at(-1).innerCmd, 10006);
});

test("?day=: a read day is served from memory, and read again once HISTORY_MS has passed", async () => {
  let t = Date.parse("2026-12-01T12:00:00Z");
  const { handler, calls } = setup({ stationSn: HB3, now: () => t, history: station(dayRows("CAM1", YMD, 1)) });
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  const n = calls.history.length;
  t += HISTORY_MS - 1_000;
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  await list(handler, `/recordings/CAM2?day=${DAY}`);
  assert.equal(calls.history.length, n);
  t += 2_000;
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.ok(calls.history.length > n);
});

test("?day=: an empty day is an empty list, and a form that answers nothing is not kept", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: station([]) });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.code, 200);
  assert.deepEqual(out.recordings, []);
  assert.equal(calls.history.length, 2);
  await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.equal(calls.history.length, 4, "none was kept");
});

test("?day=: a form that answers only another day's rows is not kept", async () => {
  const rows = [...dayRows("CAM1", "20261207", 3), ...dayRows("CAM1", YMD, 2)];
  const real = station(rows, { refuses: [] });
  const { handler, calls } = setup({
    stationSn: HB3,
    // 10011 here ignores the dates and answers the newest rows; 10006 keeps to the day
    history: (sn, opts) =>
      opts.innerCmd === 10011
        ? real(sn, { ...opts, query: { ...opts.query, start_date: "20261207", end_date: "20261208" } })
        : real(sn, opts),
  });
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).recordings.length, 2);
  const n = calls.history.length;
  await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.ok(
    calls.history.slice(n).every((h) => h.innerCmd === 10006),
    "10006 was kept",
  );
});

test("?day=: rows without video page like any other and do not end the day", async () => {
  const blanks = dayRows("CAM1", YMD, PAGE + 10, { fromMin: 20 * 60, step: 1 }).map((r) => ({ ...r, frame_num: 0 }));
  const { handler } = setup({ stationSn: HB3, history: station([...blanks, ...dayRows("CAM2", YMD, 10)]) });
  assert.equal((await list(handler, `/recordings/CAM2?day=${DAY}`)).recordings.length, 10);
});

test("?day=: a station that ignores start_id is read twice, not forever, and the day is said to be incomplete", async () => {
  const real = station(dayRows("CAM1", YMD, PAGE + 30, { step: 5 }));
  const { handler, calls } = setup({
    stationSn: HB3,
    history: (sn, opts) => real(sn, { ...opts, query: { ...opts.query, start_id: 0 } }),
  });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.recordings.length, PAGE);
  assert.equal(out.complete, false);
  assert.equal(calls.history.length, 2);
});

test("?day=: pages stop at the day before when the station runs past the range", async () => {
  const real = station([...dayRows("CAM1", "20261119", 80, { step: 15 }), ...dayRows("CAM1", YMD, 30)]);
  const { handler, calls } = setup({
    stationSn: HB3,
    history: (sn, opts) => real(sn, { ...opts, query: { ...opts.query, start_date: "20261101" } }),
  });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.recordings.length, 30);
  assert.equal(out.complete, undefined);
  assert.equal(calls.history.length, 1, "the first page already reached the 19th");
});

test("?day=: two callers of one day share one read; two days of one station are read one after the other", async () => {
  let active = 0;
  let most = 0;
  const real = station([...dayRows("CAM1", YMD, 2), ...dayRows("CAM2", YMD, 1), ...dayRows("CAM1", "20261119", 2)]);
  const { handler, calls } = setup({
    stationSn: HB3,
    history: async (sn, opts) => {
      most = Math.max(most, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return real(sn, opts);
    },
  });
  const [a, b, c] = await Promise.all([
    list(handler, `/recordings/CAM1?day=${DAY}`),
    list(handler, `/recordings/CAM2?day=${DAY}`),
    list(handler, "/recordings/CAM1?day=2026-11-19"),
  ]);
  assert.equal(a.recordings.length, 2);
  assert.equal(b.recordings.length, 1);
  assert.equal(c.recordings.length, 2);
  assert.equal(calls.history.length, 2, "one query per day");
  assert.equal(most, 1);
});

test("?day=: days queued behind a refusal of every form send nothing more", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: () => refuse(-6006) });
  const days = ["2026-11-20", "2026-11-19", "2026-11-18", "2026-11-17"];
  const out = await Promise.all(days.map((d) => get(handler, `/recordings/CAM1?day=${d}`)));
  assert.deepEqual(
    out.map((o) => o.code),
    [502, 502, 502, 502],
  );
  assert.equal(calls.history.length, 2, "one search, not one per day");
});

test("?day=: no reply holds the station, the DB lock waits out a late reply, and the next search skips that form", async () => {
  let t = Date.parse("2026-12-01T12:00:00Z");
  let silent = true;
  const real = station(dayRows("CAM1", YMD, 1));
  const { handler, calls } = setup({
    stationSn: HB3,
    now: () => t,
    history: (sn, opts) => {
      if (silent) throw new Error(`readDatabase: ${sn} sent no complete history_record_info`);
      return real(sn, opts);
    },
  });
  assert.equal((await get(handler, `/recordings/CAM1?day=${DAY}`)).code, 502);
  assert.ok(calls.slept.includes(LATE_REPLY_MS));
  assert.equal((await get(handler, "/recordings/CAM1?day=2026-11-19")).code, 502, "held");
  assert.equal(calls.history.length, 1);
  silent = false;
  t += RETRY_MS + 1_000;
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).recordings.length, 1);
  assert.equal(calls.history[1].innerCmd, 10006, "10011, which went unanswered, is skipped");
});

test("?day=: at most MAX_QUEUED days of a station wait; more are answered 503", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const real = station(Array.from({ length: MAX_QUEUED + 1 }, (_, i) => dayRows("CAM1", `202611${10 + i}`, 1)).flat());
  const { handler } = setup({ stationSn: HB3, history: async (sn, opts) => (await gate, real(sn, opts)) });
  const asks = Array.from({ length: MAX_QUEUED + 1 }, (_, i) => get(handler, `/recordings/CAM1?day=2026-11-${10 + i}`));
  await new Promise((r) => setTimeout(r, 20));
  release();
  const codes = (await Promise.all(asks)).map((o) => o.code);
  assert.deepEqual(codes.sort(), [...Array(MAX_QUEUED).fill(200), 503].sort());
});

test("?day=: each page is logged with debug on, and each day in the event log, without full serials", async () => {
  const { handler, calls } = setup({
    stationSn: HB3,
    history: station([...dayRows("CAM1", YMD, PAGE + 5), ...dayRows("CAM2", YMD, 2, { fromMin: 23 * 60 })]),
  });
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  const pages = calls.debug.filter((l) => / page \d+:/.test(l));
  assert.equal(pages.length, 2);
  assert.match(pages[0], /page 1: start_id 0, 50 rows, new of the day …CAM1:48 …CAM2:2/);
  assert.match(pages[1], /page 2: start_id \d{13}, 8 rows, new of the day …CAM1:7/);
  assert.ok(calls.debug.some((l) => /history …0001 20261120 history: page of 8 rows: the last/.test(l)));
  const day = calls.log.filter((l) => l.includes(`${YMD}: history,`));
  assert.equal(day.length, 1);
  assert.match(day[0], /2 pages, 58 rows, 57 recordings of the day \(…CAM1:55 …CAM2:2\), page of 8 rows: the last/);
  assert.ok(![...calls.debug, ...calls.log].some((l) => l.includes(HB3)), "the station's serial is not logged");
});

test("/recording: an earlier day's listed recording is fetched at the path its row names, not a guess", async () => {
  const old = "20261120000500";
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [row("CAM1", `${today("-0600")}120000`, { storage_path: "/zx/hdd_data1/Camera02/202612/x/x.zxvideo" })],
    history: station([driveRow("CAM1", old)]),
  });
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal((await get(handler, `/recording/CAM1/${old}.mp4`)).code, 200);
  assert.equal(calls.download[0].storagePath, `/zx/hdd_data0/Camera02/202611/${old}/${old}.zxvideo`);
});

test("/recording: an earlier day's row on internal storage is fetched with no path", async () => {
  const old = "20261120000500";
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", `${today("-0600")}120000`)],
    history: station([row("CAM1", old, { station_sn: HB3 })]),
  });
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  await get(handler, `/recording/CAM1/${old}.mp4`);
  assert.equal(calls.download[0].storagePath, undefined);
});
