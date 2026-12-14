import type { ChatCompletionMessageParam } from "@podlet/types";

/** What a generator model produces. */
export type ArtifactKind = "image" | "video" | "speech";

/**
 * One media file a generator agent produced for a turn. The gateway sends this
 * verbatim in the GENERATION_* CUSTOM events and stores it on the assistant
 * message in history, so this shape is the contract, not a UI model.
 */
export interface GeneratedArtifact {
  id: string;
  kind: ArtifactKind;
  model: string;
  /** Virtual path, e.g. "artifacts/generated/abc.png". Bytes come from /files/download. */
  path: string;
  mime: string | null;
  bytes: number | null;
  status: "pending" | "done" | "error";
  prompt: string;
  stage: string | null;
  /** Epoch ms; the pending card derives elapsed time from it. */
  startedAt: number;
  jobId: string | null;
  error: string | null;
  /**
   * Progress percentage. Not part of the gateway payload: it is filled in from
   * GENERATION_PROGRESS so the pending card can show "RENDERING 42%".
   */
  pct?: number | null;
}

/**
 * The local message shape: history messages unchanged, plus what a generation
 * turn hangs on the assistant message. `generationMessageId` is stamped locally
 * from GENERATION_STARTED so later events for that message can be routed back.
 */
export type MessageWithArtifacts = ChatCompletionMessageParam & {
  artifacts?: GeneratedArtifact[];
  generationMessageId?: string;
};

/** Shown when an explicit stop leaves a provider job running. */
export const CANCELLED_ARTIFACT_ERROR =
  "Cancelled. The provider may still finish and bill this job.";

/** The artifacts of a message, or an empty list for every other message. */
export function messageArtifacts(message: unknown): GeneratedArtifact[] {
  const list = (message as MessageWithArtifacts | undefined)?.artifacts;
  return Array.isArray(list) ? list : [];
}
