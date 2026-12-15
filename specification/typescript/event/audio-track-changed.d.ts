import { TBaseEvent } from "./base";

export type TAudioTrackChangedEventPayload = {
  /**
   * REQUIRED. Whether an audio track is selected. `false` means no audio track
   * is selected; when `false` the client MUST omit every other field.
   */
  enabled: boolean;
  /**
   * BCP 47 language tag, sent as the stream declares it (not normalised).
   */
  language?: string;
  label?: string;
  /**
   * RFC 6381 codec string.
   */
  codec?: string;
  channels?: number;
}

export type TAudioTrackChangedEvent = TBaseEvent & {
  event: "audio_track_changed";
  payload: TAudioTrackChangedEventPayload;
}
