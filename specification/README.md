# Version 0.2

## Supported playback scenarios 

✅ - Fully supported
⚠️ - Partially supported
🚫 - Not supported

| Scenario                 | Support |
|:-------------------------|:--------|
| VOD                      | ✅      |
| Live Events              | ⚠️      |
| Live channels            | ⚠️      |
| Server-side Ad insertion | 🚫      |
| Client-side Ad insertion | 🚫      |

## Terminology

`session` - A session means the viewing session of a piece of content.

`sessionId` - Refers to the unique identifier for a viewing session of a piece of  content.

`event` - Refers to a set of data that corresponds to the viewing experience.

## Event flow

An analytics specification needs a reliable event flow, it is crucial that the following events are implemented correctly for the backend to be able to churn out session data.

### JSON Schema

```jsonc
{
  event: "event_enum",
  sessionId: "UID" 
  timestamp: 1634911668339, // UTC time. The client SHOULD send valid UTC time.

  playhead: 0, // The current playhead position as an integer number of milliseconds, if the content is Live should be UTC time. -1 if unknown
  duration: 0, // The duration of the content as an integer number of milliseconds. VOD = length of stream, Live = live edge in UTC. -1 if unknown 
  payload?: {
    // Unique to each event
    // If needed additional custom fields may be added here as well but the server MAY ignore them. 
  }
}
```

### Server-populated fields

Some fields are NOT sent by the client. They are OPTIONAL and populated by the ingest server after it receives an event. Clients MUST NOT set them, and consumers MUST treat them as absent unless present.

`domain` - OPTIONAL string. The ingest server SHOULD derive this from the request's HTTP `Origin` header — the scheme, host, and optional port of the page that produced the event (e.g. `"https://example.com"`). It is server-derived and MUST NOT be trusted as a client-supplied value. When the `Origin` header is absent from the request, the server omits the field entirely (it is never set to an empty string or a placeholder). Because it is optional, it never appears in any event's required set, so events remain valid whether or not it is present.

```jsonc
{
  event: "event_enum",
  sessionId: "UID",
  timestamp: 1634911668339,
  playhead: 0,
  duration: 0,
  domain?: "https://example.com", // server-populated from the HTTP Origin header; omitted when the header is absent
}
```

### Units and normalisation

`playhead` and `duration` are integer numbers of milliseconds. The JSON Schema keeps them as `"type": "number"` for backward compatibility with clients already in the wild, but conforming clients MUST emit them as integer milliseconds.

- **Clients that send `sdk`.** A client MAY declare the SDK that produced the event with an optional top-level `sdk` field — `sdk: { name, version }`, where both `name` and `version` are required and no other keys are allowed (`name` is free text; the Eyevinn SDKs use `web`, `swift`, and `android`). A client that sends `sdk` MUST send `playhead` and `duration` in milliseconds, and the server trusts those values as-is and does NOT convert them.

- **Legacy rule for events without `sdk` (server SHOULD).** For events that do not carry `sdk`, the server derives the unit from the request's HTTP `Origin` header: if an `Origin` header is present (any value, including the literal string `"null"`), the server multiplies `playhead` and `duration` by 1000 and rounds to the nearest integer; if no `Origin` header is present, the values are left unchanged. Negative sentinel values (e.g. `-1`, meaning "unknown") are never converted.

- **Known limitation.** A browser client that already sends milliseconds but does NOT send `sdk` will be scaled ×1000 by the legacy rule above, because its requests carry an `Origin` header. Sending `sdk` is the way out: a client that declares `sdk` is trusted to send milliseconds and is never scaled.

- **Handshake.** The eventsink's init response carries an `epasVersion`. A client sends `sdk` (and, for the Web SDK, milliseconds) only when the server's `epasVersion` is at least the version that introduces `sdk`. Servers older than that reject a request carrying `sdk` with HTTP `400`.

- **Historical data.** Rows stored before normalisation stay mixed (some seconds, some milliseconds); there is no backfill.

### Flowchart

![](./flowchart/epas_flowchart.png)

### Events

#### init

Sent when the client knows it should start a viewing session of content.

This SHOULD be the first event sent by the client to the server.

A restart of content SHOULD create a new session.

The server SHOULD handle events arriving out of order. Each event carries a `sessionId` and a `timestamp` for ordering in post.

MUST be sent ONCE per session.

MUST be a unique sessionId.

```jsonc
{
  event: "init",
  sessionId: "",
  timestamp: -1,
  playhead: -1, // if the player has an expected startTime, eg. if user continues watching a movie, use that value here.
  duration: -1,
}
```

#### metadata

Contains non-critical metadata connected to the session.

Optional event that can be sent at any time. It is recommended to send it in the interval between the `init` and `stop` events.

The server SHOULD merge metadata payloads with previous metadata payloads from the session.

The server SHOULD handle `live` toggling from `true` to `false` (dynamic to static transitions).

```jsonc
{
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    live?: false,
    contentTitle?: "",
  },
}
```

##### Grouping custom metadata with `customMetadataId`

`customMetadataId` - OPTIONAL number. A client-defined grouping key that a client can set in the `metadata` payload to label its own custom metadata event types. It lets a client distinguish between several kinds of metadata events it emits (for example, one grouping key for one category of custom metadata and another for a different category), without the specification prescribing what those categories mean.

The value is opaque to the server: the client assigns it however it likes, and the server MUST NOT interpret or validate it. It is carried through the ingest server unchanged so that downstream consumers can filter by it. Being optional, it is fully back-compatible — omitting it leaves existing behaviour unchanged, and it never appears in the metadata event's required set.

The specification defines only the field and its meaning at the event level. How the id is physically persisted (the storage column, index, or query shape used to filter by it) is owned by the downstream worker/storage layer, not by the specification or the ingest server.

```jsonc
{
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    contentTitle?: "",
    customMetadataId?: 1, // client-defined grouping key for the client's own custom metadata event types; opaque to the server
  },
}
```

##### Server-populated geo fields (`country` and `city`)

The `metadata` event carries two OPTIONAL server-populated fields alongside its `payload`. Like `domain`, they are NOT sent by the client — the ingest server derives them after receiving the event (typically via a geo lookup of the caller's address) and the SDKs never set them.

`country` - OPTIONAL string. An ISO 3166-1 alpha-2 country code (e.g. `"SE"`). It is server-derived and MUST NOT be trusted as a client-supplied value. When the server cannot determine the country, it omits the field entirely (it is never set to an empty string or a placeholder).

`city` - OPTIONAL string. The city name derived for the request. It is server-derived and MUST NOT be trusted as a client-supplied value. When the server cannot determine the city, it omits the field entirely (it is never set to an empty string or a placeholder).

Both fields sit at the top level of the `metadata` event (not inside `payload`), mirroring `domain`. Because they are optional, they never appear in the event's required set, so events remain valid whether or not they are present.

```jsonc
{
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    contentTitle?: "",
  },
  country?: "SE",      // server-populated ISO 3166-1 alpha-2 country code; omitted when unknown
  city?: "Stockholm",  // server-populated city name; omitted when unknown
}
```

#### heartbeat

Sent on an interval, if a certain number of heartbeat events are missing the server can close a session without receiving a stopped event. 

MUST be sent at a fixed interval.

The interval SHOULD be agreed upon between client and server.

```jsonc
{
  event: "heartbeat",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload?: {
    droppedFrames?: 0,   // cumulative video frames dropped this session (integer)
    totalFrames?: 0,     // cumulative video frames decoded this session, dropped included (integer)
    liveLatencyMs?: 0,   // live only: ms behind the live edge (integer)
  }
}
```

The `payload` and all three of its fields are OPTIONAL (introduced in EPAS 0.8.0):

- A client MUST omit a field it cannot measure — never send `0`, `-1` or `null` as "unknown".
- `droppedFrames` and `totalFrames` are session totals since `init`, in integer frames, and MUST
  NOT decrease within a session. A client whose player resets its counters (e.g. on a decoder
  re-init) keeps its own running total.
- `liveLatencyMs` is sent only when the content is live; it MUST be omitted when negative (clock
  skew) or not finite.
- A client SHOULD send these fields only when the eventsink advertised `epasVersion >= 0.8.0` in
  the init response — an older eventsink rejects a heartbeat carrying a payload with HTTP `400`
  (the same handshake rule as the `sdk` field, see [Server-populated fields](#server-populated-fields)).

#### loading

Sent when the contentUrl has been attached to the client player.

MUST be sent ONCE per session.

```jsonc
{
  event: "loading",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
}
```

#### loaded

Sent when there is enough buffered content for the player to start playing the content.

MUST be sent ONCE per session.

```jsonc
{
  event: "loaded",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0
}
```

#### playing

Sent when playback starts or resumes, when the playhead starts to move.

```jsonc
{
  event: "playing",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0
}
```

#### paused

Sent when the player is paused due to a pause request. 

Should not be sent when playback stops for other reasons, e.g. buffering or seeking.

```jsonc
{
  event: "paused",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0
}
```

#### buffering

Sent when the player starts buffering. Buffering that happens when seeking or loading should be ignored.

Note, since it is possible to pause and unpause during buffering, the corresponding `playing` should not trigger until after `buffered`, since that is when the playhead can start moving again.

```jsonc
{
  event: "buffering",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0
}
```

#### buffered

Sent when the player has finished buffering.

If the buffering is interrupted by `seeking`, `buffered` SHOULD still be sent (before the `seeking` event) to close the buffering period.

If the buffering is interrupted by `stopped`, `buffered` should NOT be sent.

```jsonc
{
  event: "buffered",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0
}
```

#### seeking

Sent when the player starts seeking to a new playhead time. 

The `playhead` MUST be the current playhead time NOT the target playhead time.

Note, since it is possible to pause and unpause during seeking, the corresponding `playing` should not trigger until after `seeked`, since that is when the playhead can start moving again.

MUST not be sent during `loading`.

```jsonc
{
  event: "seeking",
  sessionId: "",
  timestamp: 0,
  playhead: 0, // the current playhead
  duration: 0
}
```

#### seeked

Sent when the player has finished seeking to the new playhead time and is ready to start playing.

`playhead` MUST be the new playhead time.

```jsonc
{
  event: "seeked",
  sessionId: "",
  timestamp: 0, // the new playhead
  playhead: 0,
  duration: 0
}
```

#### bitrate_changed

Can be sent after loaded event, before the stopped event.

Sent when the player successfully switches to a new bitrate.

```jsonc
{
  event: "bitrate_changed",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    bitrate: 0, // bitrate in Kbps
    width?: 0, // video width in pixels
    height?: 0, // video height in pixels
    videoBitrate?: 0, // if available provide the bitrate for the video track
    audioBitrate?: 0, // if available provide the bitrate for the audio track
  }
}
```

#### audio_track_changed

Can be sent after the `loaded` event, before the `stopped` event (like `bitrate_changed`).

Reports which audio track the view is using. The client MUST send it once with the initial
selection as soon as the player knows its tracks (before or after the first `playing`), then once
each time the selection changes. It MUST NOT resend an unchanged selection.

```jsonc
{
  event: "audio_track_changed",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    enabled: true,      // REQUIRED. false = no audio track selected
    language?: "en",    // BCP 47 language tag, as the stream declares it
    label?: "English",
    codec?: "mp4a.40.2", // RFC 6381 codec string
    channels?: 2,        // integer number of channels
  }
}
```

`enabled` is REQUIRED. When `enabled` is `false` (no audio track selected) the client MUST omit
all other fields. The EPAS 0.8.0 rule is kept: a field the client cannot read is omitted, never
sent as `null`, `""` or `0`.

`language` is sent as the stream declares it, NOT normalised; consumers group by the lowercased
primary subtag.

A client SHOULD send this event only when the eventsink advertised `epasVersion >= 0.9.0` in the
init response — an older eventsink rejects an unknown event type with HTTP `400` (the same
handshake rule as the 0.8.0 heartbeat payload, see
[Server-populated fields](#server-populated-fields)).

#### text_track_changed

Can be sent after the `loaded` event, before the `stopped` event (like `bitrate_changed`).

Reports which text (subtitle/caption) track the view is using. The client MUST send it once with
the initial selection as soon as the player knows its tracks (before or after the first
`playing`), then once each time the selection changes. It MUST NOT resend an unchanged selection.

```jsonc
{
  event: "text_track_changed",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    enabled: true,         // REQUIRED. false = subtitles/captions off
    language?: "en",       // BCP 47 language tag, as the stream declares it
    label?: "English",
    kind?: "subtitles",    // "subtitles" | "captions"
    forced?: false,        // true for a forced track shown automatically
  }
}
```

`enabled` is REQUIRED. When `enabled` is `false` (subtitles/captions off) the client MUST omit
all other fields. The EPAS 0.8.0 rule is kept: a field the client cannot read is omitted, never
sent as `null`, `""` or `0`.

`language` is sent as the stream declares it, NOT normalised; consumers group by the lowercased
primary subtag. A forced track that is shown automatically is reported with `enabled: true` and
`forced: true`.

A client SHOULD send this event only when the eventsink advertised `epasVersion >= 0.9.0` in the
init response — an older eventsink rejects an unknown event type with HTTP `400` (the same
handshake rule as the 0.8.0 heartbeat payload, see
[Server-populated fields](#server-populated-fields)).

#### stopped

Sent when playback stops.

Can be sent after init.

```jsonc
{
  event: "stopped",
  sessionId: string,
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    reason: "", // eg. "ended", "aborted", "error"
    droppedFrames?: 0, // session total video frames dropped (integer)
    totalFrames?: 0,   // session total video frames decoded, dropped included (integer)
  }
}
```

`reason` is REQUIRED. `droppedFrames` and `totalFrames` are OPTIONAL (introduced in EPAS 0.8.0)
and carry the session's final totals; they follow the same rules as on
[heartbeat](#heartbeat) — integer frames, cumulative since `init`, never decreasing, and omitted
(never `0`/`-1`/`null`) when the platform cannot measure them. There is no `liveLatencyMs` on
`stopped`.

#### error

Sent when a fatal error occurs. 

The following `stopped` event SHOULD be sent with `reason: "error"`.

```jsonc
{
  event: "error",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    category?: "", // eg. NETWORK, DECODER, etc.
    code: "",
    message?: "", 
    data?: {} 
  }
}
```

#### warning

Sent when a non-fatal error occurs. 

A playback error that the player can recover from without interruption.

```jsonc
{
  event: "warning",
  sessionId: "",
  timestamp: 0,
  playhead: 0,
  duration: 0,
  payload: {
    category?: "", // eg. NETWORK, DECODER, osv.
    code "",
    message?: "",
    data?: {} 
  }
}
```
