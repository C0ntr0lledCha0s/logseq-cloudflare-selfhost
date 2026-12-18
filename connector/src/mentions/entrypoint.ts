// The Mentions service entrypoint (LC-144, spec §3.3): stage 4's sync-server patch hands the mentions
// it detects on save to the connector over a service binding to this class. It has no URL, so only a
// Worker bound to it can call it; it adds nothing to deliverMentions, which refuses unless the graph's
// switch is on and the routine's secrets are set.
import { WorkerEntrypoint } from "cloudflare:workers";
import { type DeliveryResult, deliverMentions } from "./fire";

export class Mentions extends WorkerEntrypoint<Env> {
  /** Records and fires `mentions` ({blockId, kind}[]) for the graph `graphId`; see deliverMentions. */
  async deliver(graphId: string, mentions: unknown): Promise<DeliveryResult> {
    return deliverMentions(this.env, graphId, mentions, { now: Date.now(), fetch: (input, init) => fetch(input, init) });
  }
}
