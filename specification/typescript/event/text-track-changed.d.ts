import { TBaseEvent } from "./base";

export type TTextTrackChangedEventPayload = {
  /**
   * REQUIRED. Whether a text (subtitle/caption) track is selected. `false`
   * means subtitles/captions are off; when `false` the client MUST omit every
   * other field.
   */
  enabled: boolean;
  /**
   * BCP 47 language tag, sent as the stream declares it (not normalised).
   */
  language?: string;
  label?: string;
  kind?: "subtitles" | "captions";
  /**
   * `true` when the track is a forced track shown automatically.
   */
  forced?: boolean;
}

export type TTextTrackChangedEvent = TBaseEvent & {
  event: "text_track_changed";
  payload: TTextTrackChangedEventPayload;
}
