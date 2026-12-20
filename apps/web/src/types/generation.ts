/**
 * Wire shape of the per-request generation overrides on the chat POST body.
 *
 * Priority on the server: this per-request value > the agent's stored
 * `generation` default > the model/provider default.
 *
 * The chat body is typed end to end by the Eden treaty client from the
 * gateway's `RunAgentInputSchema`; that schema is gaining this field in
 * parallel, so the generated type does not expose `generation` yet. This is the
 * minimal local mirror the web uses until the schema catches up.
 */
export interface GenerationOverrides {
  size?: string;
  /** Clip length in whole seconds. */
  seconds?: number;
  /** Images rendered per message. */
  count?: number;
  voice?: string;
}
