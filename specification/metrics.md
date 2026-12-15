# QoE Metrics

This document defines a shared set of Quality-of-Experience (QoE) metrics computed from EPAS
events, together with a runnable reference query for each. The goal is that every consumer
(dashboards, SQL-access examples, self-hosters) computes the same metric the same way, so the
same data produces the same numbers.

The specification itself defines only the [events](README.md) and their flow. The metrics below
are derived from those events; they are reference definitions, not part of the event schema.

## Stored table

The queries target the stored table written by the worker through
[`player-analytics-shared`](https://github.com/Eyevinn/player-analytics-shared)'s
`ClickHouseDBAdapter` (`adapters/db/ClickHouseDBAdapter.ts`, v0.10.2). The table is named
`epas_<shardId>` (one table per shard) and has these columns:

| Column | Type | Notes |
|--------|------|-------|
| `event` | `String` | The event name, e.g. `init`, `loading`, `loaded`, `playing`, `buffering`, `buffered`, `stopped`, `error`, `heartbeat`. See the [event list](README.md#events). |
| `sessionId` | `String` | Unique id of a viewing session. |
| `timestamp` | `DateTime64(3)` | UTC time of the event with millisecond precision. Events carry it as epoch milliseconds on the wire; the adapter stores it as a `DateTime64(3)` value, not as an integer. |
| `playhead` | `Float64` | Playhead position of the event; `-1` when the event has none. |
| `duration` | `Float64` | Content duration reported with the event; `-1` when the event has none. |
| `live` | `Bool` | Whether the session is live. Read from the event `payload` (`payload.live`), `false` when absent. |
| `contentId` | `String` | Read from `payload.contentId`, `''` when absent. |
| `userId` | `String` | Read from `payload.userId`, `''` when absent. |
| `deviceId` | `String` | Read from `payload.deviceId`, `''` when absent. |
| `deviceModel` | `String` | Read from `payload.deviceModel`, `''` when absent. |
| `deviceType` | `String` | Read from `payload.deviceType`, `''` when absent. |
| `payload` | `String` | The event `payload`, stored as a **JSON string**. Read fields with ClickHouse `JSONExtract*` functions, e.g. `JSONExtractString(payload, 'reason')`. |
| `event_date` | `Date` | Partition helper, `toDate(timestamp)`. |
| `event_hour` | `DateTime` | Partition helper, `toStartOfHour(timestamp)`. |

The adapter's `main` branch also adds `country`, `city` and `domain` (`String`, default `''`,
written by eventsink 0.6.0 and later). They are not in v0.10.2 and none of the queries below uses
them.

Replace `epas_<shardId>` with the concrete table name for your shard before running a query. All
queries are ClickHouse SQL. Because `timestamp` is a `DateTime64(3)`, durations are computed with
`dateDiff('millisecond', start, end)` and time windows with `now64(3)`; subtracting two timestamps
or comparing one with an integer does not give milliseconds (ClickHouse rejects the first and
reads an integer as seconds in the second). All durations below are in milliseconds.

A **view** is the fundamental unit for most metrics and is defined first; the other metrics are
expressed relative to it.

## 1. View

**Definition.** A view is a viewing session that contains at least one `init` event. `init` is
sent once per session when the client decides to start a viewing session, so it is the most
reliable marker that a session exists. Sessions with no `init` (for example stray or malformed
events) are not counted as views.

```sql
SELECT count(DISTINCT sessionId) AS views
FROM epas_<shardId>
WHERE event = 'init';
```

## 2. View in progress

**Definition.** A view that is still ongoing. Rather than defining "in progress" as "has no
`stopped` yet" (some SDKs never send a valid `stopped`, so those sessions would appear to run
forever), it is defined by a time window tied to the heartbeat cadence: a view is in progress if
its most recent event is within **2× the largest heartbeat interval** of now. The heartbeat
interval is measured as the largest gap observed between consecutive `heartbeat` events of the
same session; doubling it tolerates a single missed heartbeat before a session is considered to
have ended.

```sql
WITH
    hb_gaps AS (
        SELECT
            -- the first heartbeat of a session has no predecessor: defaulting to its own
            -- timestamp gives gap 0, which the window below ignores
            dateDiff('millisecond', lagInFrame(timestamp, 1, timestamp) OVER (
                PARTITION BY sessionId ORDER BY timestamp
                ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
            ), timestamp) AS gap
        FROM epas_<shardId>
        WHERE event = 'heartbeat'
    ),
    -- 2x the largest heartbeat interval observed, in milliseconds
    window_ms AS (
        SELECT 2 * max(gap) AS w
        FROM hb_gaps
        WHERE gap > 0
    ),
    views AS (
        SELECT DISTINCT sessionId
        FROM epas_<shardId>
        WHERE event = 'init'
    )
SELECT
    sessionId,
    max(timestamp) AS last_event_ts
FROM epas_<shardId>
WHERE sessionId IN (SELECT sessionId FROM views)
GROUP BY sessionId
HAVING dateDiff('millisecond', last_event_ts, now64(3)) <= (SELECT w FROM window_ms);
```

> Note: if the dataset contains no `heartbeat` events, `window_ms.w` is empty and no session is
> reported as in progress. Substitute a fixed window (e.g. the agreed heartbeat interval) if your
> deployment does not emit heartbeats.
>
> The largest observed gap is sensitive to outliers: one long network drop inside a session
> widens the window for every session. Heartbeats are sent at an agreed interval, so where that
> interval is known, `2 * <agreed interval in ms>` is the more robust window. A high quantile of
> the gaps (e.g. `quantileExact(0.99)(gap)`) is a middle ground when it is not.

## 3. Startup time

**Definition.** The time from the player attaching the content (`loading`) to it being ready to
play (`loaded`), per session. Both events are sent once per session. Startup time is the
difference between the `loaded` and `loading` timestamps, in milliseconds. Reported as the median (p50) and 95th
percentile (p95) across all sessions that have both events.

```sql
WITH per_session AS (
    SELECT
        sessionId,
        minIf(timestamp, event = 'loading') AS t_loading,
        minIf(timestamp, event = 'loaded')  AS t_loaded
    FROM epas_<shardId>
    GROUP BY sessionId
    -- minIf returns the epoch when an event is missing, so require both events explicitly
    HAVING countIf(event = 'loading') > 0
       AND countIf(event = 'loaded') > 0
       AND t_loaded >= t_loading
)
SELECT
    quantileExact(0.50)(dateDiff('millisecond', t_loading, t_loaded)) AS startup_p50_ms,
    quantileExact(0.95)(dateDiff('millisecond', t_loading, t_loaded)) AS startup_p95_ms
FROM per_session;
```

## 4. Rebuffer

**Definition.** A rebuffer is an involuntary stall during playback: a `buffering` event that
occurs **after the session's first `playing`** event. Buffering that happens before the first
`playing` is part of initial startup, not a rebuffer, and is excluded. The event spec says
clients should not send `buffering` for seeking or loading; the query relies on that, so a
client that does (see [Known SDK deviations](#known-sdk-deviations)) inflates this metric.

**Pairing rule for repeated `buffering` events.** A single stall can surface as several
`buffering` events before the matching `buffered`. To avoid over-counting, a `buffering` event
starts a new rebuffer only when the preceding buffering-state event for that session was a
`buffered` (or there was none). In other words, consecutive `buffering` events with no `buffered`
between them collapse into one rebuffer; the rebuffer is considered closed by the next `buffered`.
A `buffering` with no later `buffered` (the session ended mid-stall) still counts as one rebuffer,
and a `buffered` with no preceding `buffering` is ignored.

Reported as the percentage of views that had at least one rebuffer, and the mean number of
rebuffers per view.

```sql
WITH
    first_play AS (
        SELECT sessionId, min(timestamp) AS t_first_play
        FROM epas_<shardId>
        WHERE event = 'playing'
        GROUP BY sessionId
    ),
    -- buffering/buffered events after the first playing, with the previous one in the stream
    buf_stream AS (
        SELECT
            e.sessionId AS sessionId,
            e.event     AS event,
            lagInFrame(e.event, 1, '') OVER (
                PARTITION BY e.sessionId ORDER BY e.timestamp
            ) AS prev_event
        FROM epas_<shardId> AS e
        INNER JOIN first_play AS fp ON fp.sessionId = e.sessionId
        WHERE e.event IN ('buffering', 'buffered')
          AND e.timestamp >= fp.t_first_play
    ),
    rebuffers_per_session AS (
        SELECT
            sessionId,
            countIf(event = 'buffering' AND (prev_event = '' OR prev_event = 'buffered'))
                AS rebuffers
        FROM buf_stream
        GROUP BY sessionId
    ),
    views AS (
        SELECT DISTINCT sessionId
        FROM epas_<shardId>
        WHERE event = 'init'
    )
SELECT
    round(100 * countIf(coalesce(r.rebuffers, 0) > 0) / count(), 2)
        AS pct_views_with_rebuffering,
    avg(coalesce(r.rebuffers, 0)) AS rebuffers_per_view
FROM views AS v
LEFT JOIN rebuffers_per_session AS r ON r.sessionId = v.sessionId;
```

## 5. Playback failure

**Definition.** A view in which a fatal `error` event occurred. Per the event spec, an `error`
is a fatal error (a non-fatal one is a `warning`, which is not counted here). Reported as the
count and percentage of views that contain at least one `error`.

```sql
WITH views AS (
    SELECT DISTINCT sessionId
    FROM epas_<shardId>
    WHERE event = 'init'
)
SELECT
    countIf(sessionId IN (
        SELECT DISTINCT sessionId FROM epas_<shardId> WHERE event = 'error'
    )) AS views_with_failure,
    round(100 * countIf(sessionId IN (
        SELECT DISTINCT sessionId FROM epas_<shardId> WHERE event = 'error'
    )) / count(), 2) AS pct_views_with_failure
FROM views;
```

## 6. Exit before start

**Definition.** A view that had an `init` but never reached playback — no `playing` event was
received for the session. This captures abandonment during startup (including failures that stop
the session before the playhead ever moves). Reported as a count of views.

```sql
WITH
    views AS (
        SELECT DISTINCT sessionId
        FROM epas_<shardId>
        WHERE event = 'init'
    ),
    played AS (
        SELECT DISTINCT sessionId
        FROM epas_<shardId>
        WHERE event = 'playing'
    )
SELECT count() AS exit_before_start
FROM views AS v
WHERE v.sessionId NOT IN (SELECT sessionId FROM played);
```

## 7. End reason

**Definition.** How a view ended, read from `stopped.payload.reason` and normalised to a fixed
set: `ended | aborted | error | unknown | other`. The spec's documented reasons are `ended`,
`aborted`, `error` and `unknown`; a missing or empty reason is treated as `unknown`, and any
other free-text value is bucketed as `other`. When a session has more than one `stopped` event,
the reason of the latest one (by `timestamp`) is used.

```sql
SELECT
    multiIf(
        reason IN ('ended', 'aborted', 'error', 'unknown'), reason,
        reason = '', 'unknown',
        'other'
    ) AS end_reason,
    count() AS sessions
FROM (
    SELECT
        sessionId,
        argMax(JSONExtractString(payload, 'reason'), timestamp) AS reason
    FROM epas_<shardId>
    WHERE event = 'stopped'
    GROUP BY sessionId
)
GROUP BY end_reason
ORDER BY sessions DESC;
```

## 8. Dropped frames

**Definition.** How many of the video frames a player decoded it had to drop. The optional
`droppedFrames` and `totalFrames` fields (EPAS 0.8.0) are cumulative session totals that never
decrease, carried on `heartbeat` and on the final `stopped`; the largest value seen for a session
is therefore its final total. Reported two ways:

- **Dropped frame rate** = `sum(max(droppedFrames)) / sum(max(totalFrames))` over sessions,
  counting only sessions that report `totalFrames > 0` (a session that never reports a frame total
  is excluded, not treated as zero).
- **Views with dropped frames** = share of those reporting sessions whose `max(droppedFrames) > 0`.

```sql
WITH per_session AS (
    SELECT
        sessionId,
        -- cumulative + monotonic, so the max is the session's final total; a missing
        -- field reads as 0 via JSONExtractUInt and is dominated by the real values
        max(JSONExtractUInt(payload, 'droppedFrames')) AS dropped,
        max(JSONExtractUInt(payload, 'totalFrames'))   AS total
    FROM epas_<shardId>
    WHERE event IN ('heartbeat', 'stopped')
    GROUP BY sessionId
    -- only sessions that actually reported a frame total
    HAVING total > 0
)
SELECT
    round(sum(dropped) / sum(total), 6)             AS dropped_frame_rate,
    round(100 * countIf(dropped > 0) / count(), 2)  AS pct_views_with_dropped_frames
FROM per_session;
```

## 9. Live latency

**Definition.** How far behind the live edge viewers are, from the optional `liveLatencyMs` field
(EPAS 0.8.0) on `heartbeat` events. A client sends it only for live content and omits it when
unknown or negative, so each heartbeat that carries it is one sample. Reported as the median (p50)
and 95th percentile (p95) in milliseconds; because every heartbeat is a sample, the quantiles are
weighted by watch time.

```sql
SELECT
    quantileExact(0.50)(JSONExtractUInt(payload, 'liveLatencyMs')) AS live_latency_p50_ms,
    quantileExact(0.95)(JSONExtractUInt(payload, 'liveLatencyMs')) AS live_latency_p95_ms
FROM epas_<shardId>
WHERE event = 'heartbeat'
  -- only heartbeats that actually carry the field (JSONExtractUInt would read a
  -- missing key as 0 and bias the quantiles toward zero)
  AND JSONHas(payload, 'liveLatencyMs');
```

## 10. Experience score

**Definition.** A single per-view score from 0 to 100 that folds startup and playback
smoothness into one number, so a view can be judged good or bad at a glance. Views are the
sessions defined in [View](#1-view) — sessions with an `init` event. Each view is scored as
follows:

| Case | Score |
|------|-------|
| Has any `error` event (see [Playback failure](#5-playback-failure)) | `0` |
| Has a `playing` event and no `error` | `100 × Startup × Smoothness` |
| No `playing`, no `error`, lasted 1 s or more (first to last event) | `50` |
| No `playing`, no `error`, lasted under 1 s | not scored |

The two factors are each between 0 and 1:

- **Startup** = `8 / (8 + startup time in seconds)`, where startup time is the `loading`→`loaded`
  interval defined in [Startup time](#3-startup-time). A view with no startup measurement (it is
  missing `loading` or `loaded`) uses `1.0`, so a played view is never penalised for a startup it
  did not report. Worked values: a 1 s startup gives `8 / 9 = 0.89`, 2 s gives `8 / 10 = 0.80`,
  and 8 s gives `8 / 16 = 0.50`.
- **Smoothness** = `max(0, 1 − 5 × rebuffer ratio)`, where the rebuffer ratio is stalled time
  divided by the time from the first `playing` to the last event of the view (stalls included).
  Stalled time is summed over each `buffering` that starts a stall after the first `playing` (the
  rebuffer rule in [Rebuffer](#4-rebuffer)): each such `buffering` runs to the next
  buffering-state event, or to the last event of the view when none follows. Worked values: 0 %
  stalled gives `1 − 0 = 1.0`, 10 % stalled gives `1 − 0.5 = 0.5`, and 20 % stalled gives
  `max(0, 1 − 1) = 0` (20 % is the point where smoothness reaches zero).

Reported as the average score over scored views, together with the share of **played** views
(a `playing` event and no `error`) that score 90 or more — a simple "good experience" rate.

The constants in the formula — the 8 s half-point for startup, the factor 5 on the rebuffer
ratio, the 50 awarded to a view that exits after a second without playing, and the 1 s cut-off
below which an exit is not scored — are **versioned with this document**: they are part of the
definition, not tunables, so the same events always yield the same EPAS Experience score. The
inputs follow the CTA-2066 terms for the underlying signals — video start
time, video start failure, exit before video start, and rebuffering ratio — so the score is
built from standard quality signals rather than bespoke ones. A consumer is free to reweight the
factors or change the constants in their own SQL, but a reweighted score MUST NOT be called the
EPAS Experience score.

```sql
WITH
    per_session AS (
        SELECT sessionId,
            countIf(event = 'error') > 0 AS failed,
            countIf(event = 'playing') > 0 AS started,
            countIf(event = 'loading') > 0 AND countIf(event = 'loaded') > 0 AS has_startup,
            dateDiff('millisecond', minIf(timestamp, event = 'loading'), minIf(timestamp, event = 'loaded')) AS startup_ms,
            dateDiff('millisecond', min(timestamp), max(timestamp)) AS view_ms,
            minIf(timestamp, event = 'playing') AS t_first_play,
            max(timestamp) AS t_last
        FROM epas_<shardId>
        GROUP BY sessionId
        HAVING countIf(event = 'init') > 0
    ),
    buf AS (
        SELECT e.sessionId AS sessionId, e.event AS event, e.timestamp AS ts,
            leadInFrame(e.timestamp, 1, toDateTime64(0, 3)) OVER (PARTITION BY e.sessionId ORDER BY e.timestamp ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS next_ts
        FROM epas_<shardId> AS e
        INNER JOIN per_session AS p ON p.sessionId = e.sessionId
        WHERE p.started AND e.event IN ('buffering', 'buffered') AND e.timestamp >= p.t_first_play
    ),
    stalls AS (
        SELECT b.sessionId AS sessionId,
               sumIf(greatest(0, dateDiff('millisecond', b.ts, if(b.next_ts > toDateTime64(0, 3), b.next_ts, p.t_last))), b.event = 'buffering') AS stalled_ms
        FROM buf AS b INNER JOIN per_session AS p ON p.sessionId = b.sessionId
        GROUP BY b.sessionId
    ),
    scored AS (
        SELECT multiIf(
                p.failed, 0,
                p.started, 100 * (8 / (8 + if(p.has_startup, greatest(0, p.startup_ms), 0) / 1000)) * least(1, greatest(0, 1 - 5 * coalesce(s.stalled_ms, 0) / greatest(1, dateDiff('millisecond', p.t_first_play, p.t_last)))),
                p.view_ms >= 1000, 50,
                NULL) AS score,
            p.started AND NOT p.failed AS played
        FROM per_session AS p LEFT JOIN stalls AS s ON s.sessionId = p.sessionId
    )
SELECT round(avg(score), 1) AS experience_score,
    round(100 * countIf(played AND score >= 90) / nullIf(countIf(played), 0), 1) AS pct_played_views_90_plus,
    count(score) AS scored_views
FROM scored;
```

**Worked example.** Take five views:

| View | What happened | Score |
|------|---------------|-------|
| A | `error` during the session | `0` |
| B | played, 2 s startup, no stalls | `100 × 0.80 × 1 = 80` |
| C | played, 0.5 s startup, 10 % stalled | `100 × 0.941 × 0.5 = 47.1` |
| D | exited after 4 s without playing | `50` |
| E | exited after 0.3 s without playing | not scored |

E lasted under a second without playing, so it is not scored and does not enter any of the
aggregates. The reported numbers are:

- **experience_score** = `(0 + 80 + 47.1 + 50) / 4 = 44.3` (average over the four scored views
  A, B, C, D).
- **pct_played_views_90_plus** = `0 %` — the played views are B (80) and C (47.1), and neither
  reaches 90.
- **scored_views** = `4`.

## 11. Audio and subtitle selection

**Definition.** Which audio language and subtitle state each view used, from the
`audio_track_changed` and `text_track_changed` events (EPAS 0.9.0). A client sends each event
once with the initial selection and once on every change, never resending an unchanged selection,
so each row is a distinct selection with its own `timestamp`. `payload.enabled` is `false` when no
audio track is selected (audio) or subtitles/captions are off (text); when `false` the other
fields are omitted. `payload.language` is the BCP 47 tag as the stream declares it; it is grouped
by the lowercased primary subtag (`en-US` and `en` fold together), matching the client rule that
the language is not normalised on the wire.

Because the events are additive and new in 0.9.0, a view produces these rows only when its SDK
emits the events (see [Known SDK deviations](#known-sdk-deviations)); views from older clients
fall into `(not reported)`.

### 11.1 Start audio language / start subtitle state

**Definition.** The selection a view started with. For each session and each track kind, the start
selection is the **last track event at or before the session's first `playing`**; if there is no
track event at or before the first `playing` (or the session has no `playing`), the **first track
event** of the session is used; if the session has no track event of that kind at all, the start
is `(not reported)`. The primary subtag is lowercased for grouping; `enabled: false` reports as
`(off)`.

```sql
WITH
    first_play AS (
        SELECT sessionId, min(timestamp) AS t_first_play
        FROM epas_<shardId>
        WHERE event = 'playing'
        GROUP BY sessionId
    ),
    -- one row per session: the start audio selection, picked by a composite sort key.
    -- Key (0, -ts) ranks track events at or before the first playing ahead of the rest and
    -- takes the latest of them; key (1, ts) is the fallback and takes the earliest event.
    start_audio AS (
        SELECT
            a.sessionId AS sessionId,
            argMin(JSONExtractBool(a.payload, 'enabled'), (
                if(fp.t_first_play != 0 AND a.timestamp <= fp.t_first_play, 0, 1),
                if(fp.t_first_play != 0 AND a.timestamp <= fp.t_first_play,
                   -toUnixTimestamp64Milli(a.timestamp), toUnixTimestamp64Milli(a.timestamp))
            )) AS enabled,
            argMin(JSONExtractString(a.payload, 'language'), (
                if(fp.t_first_play != 0 AND a.timestamp <= fp.t_first_play, 0, 1),
                if(fp.t_first_play != 0 AND a.timestamp <= fp.t_first_play,
                   -toUnixTimestamp64Milli(a.timestamp), toUnixTimestamp64Milli(a.timestamp))
            )) AS language
        FROM epas_<shardId> AS a
        LEFT JOIN first_play AS fp ON fp.sessionId = a.sessionId
        WHERE a.event = 'audio_track_changed'
        GROUP BY a.sessionId
    ),
    views AS (
        SELECT DISTINCT sessionId
        FROM epas_<shardId>
        WHERE event = 'init'
    )
SELECT
    multiIf(
        s.sessionId = '', '(not reported)',
        s.enabled = false, '(off)',
        s.language = '', '(unknown)',
        lower(splitByChar('-', s.language)[1])
    ) AS start_audio_language,
    count() AS views
FROM views AS v
LEFT JOIN start_audio AS s ON s.sessionId = v.sessionId
GROUP BY start_audio_language
ORDER BY views DESC;
```

The start subtitle state is the same query against `event = 'text_track_changed'`: `enabled =
false` reports as `(off)` (subtitles/captions off), otherwise the lowercased primary subtag of
`payload.language`. A forced track shown automatically arrives as `enabled: true, forced: true`,
so it is counted as on, under its language.

### 11.2 Switched during view

**Definition.** A view that changed its selection after playback began: a track event of a given
kind, **after the session's first `playing`**, whose selection differs from the start selection
(11.1). A client may send the initial selection just after the first `playing`; that event is the
start selection, not a switch. Reported as the count and percentage of views (per kind) that switched at
least once.

```sql
WITH
    first_play AS (
        SELECT sessionId, min(timestamp) AS t_first_play
        FROM epas_<shardId>
        WHERE event = 'playing'
        GROUP BY sessionId
    ),
    -- a selection signature per audio event, and whether it falls after the first playing
    audio AS (
        SELECT
            a.sessionId AS sessionId,
            a.timestamp AS timestamp,
            a.timestamp > fp.t_first_play AS after_play,
            concat(
                toString(JSONExtractBool(a.payload, 'enabled')), '|',
                lower(splitByChar('-', JSONExtractString(a.payload, 'language'))[1])
            ) AS selection
        FROM epas_<shardId> AS a
        INNER JOIN first_play AS fp ON fp.sessionId = a.sessionId
        WHERE a.event = 'audio_track_changed'
    ),
    per_session AS (
        SELECT
            sessionId,
            -- start selection (11.1): the latest event at or before the first playing, else
            -- the first event, so an initial selection sent late is not counted as a switch
            if(countIf(after_play = 0) > 0,
               argMaxIf(selection, timestamp, after_play = 0),
               argMin(selection, timestamp)) AS start_selection,
            -- distinct selections seen after the first playing
            groupUniqArrayIf(selection, after_play = 1) AS after_selections
        FROM audio
        GROUP BY sessionId
    ),
    views AS (
        SELECT DISTINCT sessionId
        FROM epas_<shardId>
        WHERE event = 'init'
    )
SELECT
    countIf(arrayExists(x -> x != p.start_selection, p.after_selections)) AS views_switched_audio,
    round(100 * countIf(arrayExists(x -> x != p.start_selection, p.after_selections)) / count(), 2)
        AS pct_views_switched_audio
FROM views AS v
LEFT JOIN per_session AS p ON p.sessionId = v.sessionId;
```

Swap `event = 'text_track_changed'` for the subtitle-switch equivalent.

### 11.3 Watch time by audio track

**Definition.** How playing time splits across audio tracks. Each `audio_track_changed` event
opens a selection that stays in force until the next `audio_track_changed`, or the session's last
event if none follows; the playing time inside that interval is attributed to the selection.
Playing time is the time the playhead is moving: from a `playing` to the next `playing`, `paused`,
`buffering`, `seeking` or `stopped`, or the session's last event if none follows. Paused,
buffering and seeking time is not counted, and neither is playing time before the session's first
track event. Reported as total playing milliseconds per language (lowercased primary subtag), with
`(off)` and `(unknown)` as in 11.1.

```sql
WITH
    session_end AS (
        SELECT sessionId, max(timestamp) AS t_last
        FROM epas_<shardId>
        GROUP BY sessionId
    ),
    -- each playback-state event with the next one; leadInFrame returns the epoch when none follows
    state_events AS (
        SELECT
            sessionId,
            event,
            timestamp AS t_start,
            leadInFrame(timestamp, 1, toDateTime64(0, 3)) OVER (
                PARTITION BY sessionId ORDER BY timestamp
                ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
            ) AS t_next
        FROM epas_<shardId>
        WHERE event IN ('playing', 'paused', 'buffering', 'seeking', 'stopped')
    ),
    playing_spans AS (
        SELECT
            s.sessionId AS sessionId,
            s.t_start   AS t_start,
            if(s.t_next > toDateTime64(0, 3), s.t_next, e.t_last) AS t_end
        FROM state_events AS s
        INNER JOIN session_end AS e ON e.sessionId = s.sessionId
        WHERE s.event = 'playing'
    ),
    track_events AS (
        SELECT
            sessionId,
            multiIf(
                JSONExtractBool(payload, 'enabled') = 0, '(off)',
                JSONExtractString(payload, 'language') = '', '(unknown)',
                lower(splitByChar('-', JSONExtractString(payload, 'language'))[1])
            ) AS language,
            timestamp AS t_start,
            leadInFrame(timestamp, 1, toDateTime64(0, 3)) OVER (
                PARTITION BY sessionId ORDER BY timestamp
                ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
            ) AS t_next
        FROM epas_<shardId>
        WHERE event = 'audio_track_changed'
    ),
    audio_spans AS (
        SELECT
            te.sessionId AS sessionId,
            te.language  AS language,
            te.t_start   AS t_start,
            if(te.t_next > toDateTime64(0, 3), te.t_next, e.t_last) AS t_end
        FROM track_events AS te
        INNER JOIN session_end AS e ON e.sessionId = te.sessionId
    )
SELECT
    a.language AS audio_language,
    -- overlap of the two intervals; 0 when they do not meet
    sum(greatest(0, dateDiff('millisecond',
        greatest(a.t_start, p.t_start),
        least(a.t_end, p.t_end)))) AS playing_ms
FROM audio_spans AS a
INNER JOIN playing_spans AS p ON p.sessionId = a.sessionId
GROUP BY audio_language
ORDER BY playing_ms DESC;
```

Swap `event = 'text_track_changed'` for watch time by subtitle language.

## Known SDK deviations

Some client SDKs currently emit events that deviate from the flow these metrics assume. Until the
issues below are resolved, the listed metrics may be skewed for sessions produced by the affected
SDK. Each link points to the tracking issue with the full detail.

**iOS / Swift SDK**

- [swift#40](https://github.com/Eyevinn/player-analytics-client-sdk-swift/issues/40) — `stopped`
  `payload.reason` is always null, so those stopped events are rejected. Affects **End reason**
  (metric 7) and the closing of a view.
- [swift#41](https://github.com/Eyevinn/player-analytics-client-sdk-swift/issues/41) — `metadata`
  is sent before `init` and reports `live: true` for VOD. Affects the `live` dimension of any
  metric and view ordering.
- [swift#42](https://github.com/Eyevinn/player-analytics-client-sdk-swift/issues/42) —
  `metadata.deviceType` reports the CPU architecture instead of a device type. Affects any
  breakdown by `deviceType`.
- [swift#43](https://github.com/Eyevinn/player-analytics-client-sdk-swift/issues/43) —
  `bitrate_changed` reports bps while the spec uses Kbps. Affects any bitrate-derived metric.

**Android SDK**

- [android#18](https://github.com/Eyevinn/player-analytics-client-sdk-android/issues/18) —
  `stopped` is sent twice per session. Affects **End reason** (metric 7); the reference query
  already de-duplicates by taking the latest `stopped` per session.
- [android#19](https://github.com/Eyevinn/player-analytics-client-sdk-android/issues/19) —
  start-up events are out of order (`playing` before `loaded` and sent twice, `buffered` after
  `playing`). Affects **Startup time** (metric 3) and **Rebuffer** (metric 4), which depend on
  `loading`→`loaded` ordering and on the first `playing`.
- [android#20](https://github.com/Eyevinn/player-analytics-client-sdk-android/issues/20) —
  `stopped` reason is free text instead of the EPAS values. Affects **End reason** (metric 7);
  such values fall into the `other` bucket.

**All SDKs**

- `audio_track_changed` and `text_track_changed` are additive events introduced in EPAS 0.9.0; no
  SDK emits them yet. Until a client ships them, **Audio and subtitle selection** (metric 11) has
  no rows and every view reads as `(not reported)`. A client sends them only when the eventsink
  advertised `epasVersion >= 0.9.0`, so a view against an older eventsink also reports nothing.
