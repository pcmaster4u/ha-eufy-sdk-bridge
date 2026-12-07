// An earlier day's recordings on a HomeBase 3: GET /recordings/<sn>?day=YYYY-MM-DD asks the station a dated
// query, the forms tried one at a time until one answers rows (recording-history.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  addDays,
  dayAfter,
  parseDay,
  today,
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
const driveRow = (sn, stamp, volume = "hdd_data0") =>
  row(sn, stamp, {
    station_sn: HB3,
    storage_path: `/zx/${volume}/Camera02/${stamp.slice(0, 6)}/${stamp}/${stamp}.zxvideo`,
  });
/** `n` recordings of `sn` on `ymd`, ten minutes apart from 00:05. */
const dayRows = (sn, ymd, n) =>
  Array.from({ length: n }, (_, i) => {
    const min = 5 + i * 10;
    return driveRow(sn, `${ymd}${String(Math.floor(min / 60)).padStart(2, "0")}${String(min % 60).padStart(2, "0")}00`);
  });
const stamp = (r) => r.start_time.replace(/\D/g, "");
const grouped = (rows) => [
  { table_name: "history_record_info", payload: rows },
  { table_name: "record_crop_picture_info", payload: [{ record_id: 1, crop_path: "/x.jpg" }] },
];
const refuse = (code) => {
  throw new Error(`readDatabase: history_record_info refused: ${code}`);
};

/** A station that pages back from `start_time` ("0": the newest), newest first, `count` rows a page. */
const backStation =
  (rows) =>
  (station, { query }) => {
    const inRange = rows.filter((r) => stamp(r) >= `${query.start_date}000000` && stamp(r) < `${query.end_date}000000`);
    const older = query.start_time === "0" ? inRange : inRange.filter((r) => stamp(r) < query.start_time);
    return grouped(older.sort((a, b) => stamp(b).localeCompare(stamp(a))).slice(0, query.count));
  };

test("parseDay and dayAfter: calendar days only, and the day after across a month and a year", () => {
  assert.equal(parseDay("2026-11-20"), "20261120");
  for (const bad of ["2026-02-30", "2026-1-01", "20261120", "", undefined, "2026-11-20x"])
    assert.equal(parseDay(bad), undefined, bad);
  assert.equal(dayAfter("20261130"), "20261201");
  assert.equal(dayAfter("20261231"), "20270101");
  assert.equal(dayAfter("20280228"), "20280229");
});

test("?day=: a malformed or future day is refused before the station is asked", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: () => [] });
  assert.equal((await get(handler, "/recordings/CAM1?day=2026-13-01")).code, 400);
  assert.equal((await get(handler, "/recordings/CAM1?day=")).code, 400);
  assert.equal((await get(handler, "/recordings/CAM1?day=2999-01-01")).code, 400);
  const tooOld = addDays(today(), -MAX_DAYS_BACK - 2);
  assert.equal(
    (await get(handler, `/recordings/CAM1?day=${tooOld.slice(0, 4)}-${tooOld.slice(4, 6)}-${tooOld.slice(6)}`)).code,
    400,
  );
  assert.equal(calls.history.length, 0);
  assert.ok(calls.table <= 3); // the whole-table read, for the station's zone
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
  const d = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const out = await list(handler, `/recordings/CAM1?day=${d}`);
  assert.deepEqual(
    out.recordings.map((r) => r.name),
    [`${ymd}120000`],
  );
  assert.equal(calls.history.length, 0);
});

test("?day=: an earlier day on another station is not asked", async () => {
  const { handler, calls } = setup({ history: () => [] });
  assert.equal((await get(handler, `/recordings/CAM1?day=${DAY}`)).code, 501);
  assert.equal(calls.history.length, 0);
});

test("?day=: the first form that answers rows lists the day, the camera's own, in the usual shape", async () => {
  const rows = [...dayRows("CAM1", YMD, 3), ...dayRows("CAM2", YMD, 2), driveRow("CAM1", "20261119235000")];
  const { handler, calls } = setup({ stationSn: HB3, history: backStation(rows) });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.code, 200);
  assert.deepEqual(
    out.recordings.map((r) => r.name),
    ["20261120002500", "20261120001500", "20261120000500"],
  );
  assert.deepEqual(Object.keys(out.recordings[0]).sort(), ["cipherId", "end", "frames", "name", "start", "trigger"]);
  assert.equal(out.day, DAY); // named, so a caller can tell this answer from an old bridge's today list
  const q = calls.history[0];
  assert.equal(q.station, HB3);
  assert.equal(q.innerCmd, 10017);
  assert.deepEqual(q.query.device_info, [{ device_sn: "CAM1" }, { device_sn: "CAM2" }]);
  assert.equal(q.query.start_date, YMD);
  assert.equal(q.query.end_date, "20261121");
  assert.equal(q.query.start_time, "0");
  assert.equal(q.query.res_unzip, 1);
  // CAM2 of the same day comes from the same read
  const before = calls.history.length;
  assert.equal((await list(handler, `/recordings/CAM2?day=${DAY}`)).recordings.length, 2);
  assert.equal(calls.history.length, before);
  assert.ok(calls.locked >= before); // every page under the bridge's DB lock
});

test("?day=: a refused form is followed by the next; the one that answers is kept for the station", async () => {
  const rows = [...dayRows("CAM1", YMD, 2), ...dayRows("CAM1", "20261118", 1)];
  const { handler, calls } = setup({
    stationSn: HB3,
    history: (station, { innerCmd, query }) => {
      if (innerCmd === 10017) refuse(-6006);
      // QUERY_BY_DATE answers the rows themselves, not grouped
      return rows.filter(
        (r) =>
          stamp(r).startsWith(query.start_date) &&
          stamp(r) < (query.start_time === `${query.start_date}000000` ? "9" : query.start_time),
      );
    },
  });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.recordings.length, 2);
  assert.deepEqual(
    calls.history.slice(0, 3).map((h) => h.innerCmd),
    [10017, 10017, 10006],
  );
  const first = calls.history.length;
  await list(handler, "/recordings/CAM1?day=2026-11-18");
  assert.ok(
    calls.history.slice(first).every((h) => h.innerCmd === 10006),
    "only the kept form",
  );
  assert.ok(calls.slept.length > 0, "paused between queries");
});

test("?day=: every form refused answers 502 with the codes, and the station is not asked again for an hour", async () => {
  let t = Date.parse("2026-12-01T12:00:00Z");
  let refusing = true;
  const { handler, calls } = setup({
    stationSn: HB3,
    now: () => t,
    history: (station, opts) => (refusing ? refuse(-6006) : backStation(dayRows("CAM1", YMD, 1))(station, opts)),
  });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.code, 502);
  assert.match(out.error, /local -6006.*local-from-day -6006.*by-date -6006.*sdk -6006/);
  assert.equal(calls.history.length, 4);
  refusing = false;
  t += REFUSED_MS - 1_000;
  assert.equal((await get(handler, "/recordings/CAM1?day=2026-11-19")).code, 502, "held");
  assert.equal(calls.history.length, 4);
  t += 2_000;
  const again = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(again.code, 200);
  assert.equal(again.recordings.length, 1);
});

test("?day=: the kept form refused later fails the day, and every form is tried after RETRY_MS", async () => {
  let t = Date.parse("2026-12-01T12:00:00Z");
  let refusing = false;
  const station = backStation([...dayRows("CAM1", YMD, 1), ...dayRows("CAM1", "20261119", 1)]);
  const { handler, calls } = setup({
    stationSn: HB3,
    now: () => t,
    history: (s, opts) => (refusing && opts.query.res_unzip ? refuse(-6006) : station(s, opts)),
  });
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).code, 200);
  refusing = true;
  const n = calls.history.length;
  const failed = await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.equal(failed.code, 502);
  assert.match(failed.error, /local -6006/);
  assert.equal(calls.history.length, n + 1, "the kept form only");
  t += RETRY_MS - 1_000;
  await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.equal(calls.history.length, n + 1, "held");
  t += 2_000;
  const out = await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.equal(out.recordings.length, 1, "the SDK form answers now");
  assert.equal(calls.history.at(-1).query.res_unzip, undefined);
});

test("?day=: a read day is read again once HISTORY_MS has passed", async () => {
  let t = Date.parse("2026-12-01T12:00:00Z");
  const { handler, calls } = setup({ stationSn: HB3, now: () => t, history: backStation(dayRows("CAM1", YMD, 1)) });
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  const n = calls.history.length;
  t += HISTORY_MS - 1_000;
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(calls.history.length, n);
  t += 2_000;
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.ok(calls.history.length > n);
});

test("?day=: a form that answers nothing is not kept, and an empty day is an empty list", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: () => grouped([]) });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.code, 200);
  assert.deepEqual(out.recordings, []);
  assert.equal(calls.history.length, 4); // every form asked once
  await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.equal(calls.history.length, 8, "none was kept");
});

test("?day=: a day with more rows than a page is read page by page, back from the newest", async () => {
  const rows = dayRows("CAM1", YMD, Math.floor(PAGE * 2.5));
  const { handler, calls } = setup({ stationSn: HB3, history: backStation(rows) });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.recordings.length, rows.length);
  assert.equal(new Set(out.recordings.map((r) => r.name)).size, rows.length);
  assert.equal(calls.history.length, 4); // 50 + 50 + 27 (one overlapping) + the last row again
  // the next page is asked from just after the oldest row so far: a second's overlap
  assert.equal(calls.history[1].query.start_time, "20261120123501");
});

test("?day=: a station that pages forward from start_time is read forward once its pages repeat", async () => {
  const rows = dayRows("CAM1", YMD, Math.floor(PAGE * 2.2));
  const forward = (station, { query }) => {
    const from = query.start_time === "0" ? `${query.start_date}000000` : query.start_time;
    const inRange = rows.filter((r) => stamp(r) >= from && stamp(r) < `${query.end_date}000000`);
    return grouped(inRange.sort((a, b) => stamp(a).localeCompare(stamp(b))).slice(0, query.count));
  };
  const { handler, calls } = setup({ stationSn: HB3, history: forward });
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.recordings.length, rows.length);
  assert.ok(calls.history.length <= 5, `${calls.history.length} queries`);
});

test("?day=: a page cap below the count asked does not end the day early", async () => {
  const rows = dayRows("CAM1", YMD, 45);
  const capped = (station, opts) => backStation(rows)(station, { ...opts, query: { ...opts.query, count: 20 } });
  const { handler } = setup({ stationSn: HB3, history: capped });
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).recordings.length, 45);
});

test("?day=: a read day is served from memory, and two callers at once share one read", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: backStation(dayRows("CAM1", YMD, 3)) });
  const [a, b] = await Promise.all([
    list(handler, `/recordings/CAM1?day=${DAY}`),
    list(handler, `/recordings/CAM2?day=${DAY}`),
  ]);
  assert.equal(a.recordings.length, 3);
  assert.equal(b.recordings.length, 0);
  const n = calls.history.length;
  assert.equal(n, 2, "one read of the day: a page and the overlap page");
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(calls.history.length, n);
});

test("?day=: two days of one station are read one after the other", async () => {
  let active = 0;
  let most = 0;
  const station = backStation([...dayRows("CAM1", YMD, 2), ...dayRows("CAM1", "20261119", 2)]);
  const { handler } = setup({
    stationSn: HB3,
    history: async (s, opts) => {
      most = Math.max(most, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return station(s, opts);
    },
  });
  const [a, b] = await Promise.all([
    list(handler, `/recordings/CAM1?day=${DAY}`),
    list(handler, "/recordings/CAM1?day=2026-11-19"),
  ]);
  assert.equal(a.recordings.length + b.recordings.length, 4);
  assert.equal(most, 1);
});

test("?day=: a station that sends no reply fails the day without trying another form", async () => {
  const { handler, calls } = setup({ stationSn: HB3 }); // no history answer: the read times out
  const out = await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(out.code, 502);
  assert.equal(calls.history.length, 1);
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal(calls.history.length, 1, "not again within RETRY_MS");
});

test("/recording: an earlier day's listed recording is fetched at the path its row names, not a guess", async () => {
  const old = "20261120000500";
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", `${today("-0600")}120000`, "hdd_data1")], // today: the camera's folder on hdd_data1
    history: backStation([driveRow("CAM1", old, "hdd_data0")]),
  });
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  assert.equal((await get(handler, `/recording/CAM1/${old}.mp4`)).code, 200);
  assert.equal(calls.download.length, 1);
  assert.equal(calls.download[0].storagePath, `/zx/hdd_data0/Camera02/202611/${old}/${old}.zxvideo`);
});

test("/recording: an earlier day's row on internal storage is fetched with no path", async () => {
  const old = "20261120000500";
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [driveRow("CAM1", `${today("-0600")}120000`, "hdd_data1")],
    history: backStation([row("CAM1", old, { station_sn: HB3 })]),
  });
  await list(handler, `/recordings/CAM1?day=${DAY}`);
  await get(handler, `/recording/CAM1/${old}.mp4`);
  assert.equal(calls.download[0].storagePath, undefined);
});

test("?day=: a small day takes two queries, the second only the overlapping row", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: backStation(dayRows("CAM1", YMD, 2)) });
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).recordings.length, 2);
  assert.equal(calls.history.length, 2);
});

test("?day=: a form that answers rows of another day only is not kept", async () => {
  const todays = dayRows("CAM1", "20261207", 3);
  const { handler, calls } = setup({
    stationSn: HB3,
    // the 10017 forms ignore the dates and answer the newest rows; QUERY_BY_DATE keeps to the day
    history: (station, opts) =>
      opts.innerCmd === 10017
        ? grouped(todays)
        : backStation([...todays, ...dayRows("CAM1", YMD, 2)])(station, {
            ...opts,
            query: {
              ...opts.query,
              start_time: opts.query.start_time.endsWith("000000") ? "0" : opts.query.start_time,
            },
          }),
  });
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).recordings.length, 2);
  const n = calls.history.length;
  await list(handler, "/recordings/CAM1?day=2026-11-19");
  assert.ok(
    calls.history.slice(n).every((h) => h.innerCmd === 10006),
    "by-date was kept",
  );
});

test("?day=: rows without video page like any other and do not end the day", async () => {
  const blanks = Array.from({ length: PAGE }, (_, i) =>
    row("CAM1", `20261120${String(20 + Math.floor(i / 60)).padStart(2, "0")}${String(i % 60).padStart(2, "0")}00`, {
      frame_num: 0,
    }),
  );
  const { handler } = setup({ stationSn: HB3, history: backStation([...blanks, ...dayRows("CAM1", YMD, 10)]) });
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).recordings.length, 10);
});

test("?day=: rows of one second split by a page are not lost", async () => {
  const rows = dayRows("CAM1", YMD, 30).flatMap((r) => [r, { ...r, device_sn: "CAM2" }]);
  const capped = (station, opts) => backStation(rows)(station, { ...opts, query: { ...opts.query, count: 9 } });
  const { handler } = setup({ stationSn: HB3, history: capped });
  const one = await list(handler, `/recordings/CAM1?day=${DAY}`);
  const two = await list(handler, `/recordings/CAM2?day=${DAY}`);
  assert.equal(one.recordings.length + two.recordings.length, 60);
});

test("?day=: days queued behind a refusal of every form send nothing more", async () => {
  const { handler, calls } = setup({ stationSn: HB3, history: () => refuse(-6006) });
  const days = ["2026-11-20", "2026-11-19", "2026-11-18", "2026-11-17"];
  const out = await Promise.all(days.map((d) => get(handler, `/recordings/CAM1?day=${d}`)));
  assert.deepEqual(
    out.map((o) => o.code),
    [502, 502, 502, 502],
  );
  assert.equal(calls.history.length, 4, "one search, not one per day");
});

test("?day=: no reply holds the station, the DB lock waits out a late reply, and the next search skips that form", async () => {
  let t = Date.parse("2026-12-01T12:00:00Z");
  let silent = true;
  const { handler, calls } = setup({
    stationSn: HB3,
    now: () => t,
    history: (station, opts) => {
      if (silent) throw new Error(`readDatabase: ${station} sent no complete history_record_info`);
      return backStation(dayRows("CAM1", YMD, 1))(station, opts);
    },
  });
  assert.equal((await get(handler, `/recordings/CAM1?day=${DAY}`)).code, 502);
  assert.ok(calls.slept.includes(LATE_REPLY_MS));
  assert.equal((await get(handler, "/recordings/CAM1?day=2026-11-19")).code, 502, "held");
  assert.equal(calls.history.length, 1);
  silent = false;
  t += RETRY_MS + 1_000;
  assert.equal((await list(handler, `/recordings/CAM1?day=${DAY}`)).recordings.length, 1);
  assert.equal(calls.history[1].query.start_time, "20261120000000", "local, which went unanswered, is skipped");
});

test("?day=: at most MAX_QUEUED days of a station wait; more are answered 503", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { handler } = setup({
    stationSn: HB3,
    history: async (station, opts) => (
      await gate,
      backStation(dayRows("CAM1", opts.query.start_date, 1))(station, opts)
    ),
  });
  const asks = Array.from({ length: MAX_QUEUED + 1 }, (_, i) => get(handler, `/recordings/CAM1?day=2026-11-${10 + i}`));
  await new Promise((r) => setTimeout(r, 20));
  release();
  const codes = (await Promise.all(asks)).map((o) => o.code);
  assert.deepEqual(codes.sort(), [...Array(MAX_QUEUED).fill(200), 503].sort());
});

test("?day=: today is the station's date, in the zone its rows name", async () => {
  // the station runs 14 hours ahead of UTC: its today can be the host's tomorrow
  const ymd = today("+1400");
  const { handler, calls } = setup({
    stationSn: HB3,
    rows: [row("CAM1", `${ymd}010000`, { time_zone: "+1400" })],
  });
  const out = await list(handler, `/recordings/CAM1?day=${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`);
  assert.equal(out.code, 200);
  assert.deepEqual(
    out.recordings.map((r) => r.name),
    [`${ymd}010000`],
  );
  assert.equal(calls.history.length, 0);
});
