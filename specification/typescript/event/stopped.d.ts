import { TBaseEvent } from "./base";

type TStoppedEventPayload = {
  reason: "error" | "ended" | "aborted" | "unknown" | string;
  /** Video frames dropped during this session (cumulative session total, never decreases). Integer. */
  droppedFrames?: number;
  /** Video frames decoded during this session, dropped ones included (cumulative session total). Integer. Omit if the platform cannot report it. */
  totalFrames?: number;
}

export type TStoppedEvent = TBaseEvent & {
  event: "stopped";
  payload: TStoppedEventPayload;
}
