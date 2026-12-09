import { TBaseEvent } from "./base";

export type THeartbeatEventPayload = {
  /** Video frames dropped so far in this session (cumulative, never decreases). Integer. */
  droppedFrames?: number;
  /** Video frames decoded so far in this session, dropped ones included (cumulative). Integer. Omit if the platform cannot report it. */
  totalFrames?: number;
  /** Live content only: wall-clock time minus the program date-time of the current playhead, in integer milliseconds. Omit for VOD, when unknown, or when negative. */
  liveLatencyMs?: number;
}

export type THeartbeatEvent = TBaseEvent & {
  event: "heartbeat";
  payload?: THeartbeatEventPayload;
}
