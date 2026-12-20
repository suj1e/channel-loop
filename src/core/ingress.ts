import { matchRoute } from "./router.js";
import type { StateStore } from "./state-store.js";
import type { AdapterState, AgentEndpoint, AppConfig, Envelope, Logger, RouteRule } from "./types.js";

export interface IngressDeps {
  state: AdapterState;
  stateStore: StateStore;
  routes: RouteRule[];
  endpoints: Map<string, AgentEndpoint>;
  logger: Logger;
  seenMax: number;
  config: AppConfig;
}

export interface AcceptResult {
  dispatched: boolean;
  delivered: number;
  reason?: "duplicate" | "self" | "no-route" | "sender-filtered" | "conversation-filtered" | "no-mention";
}

export function addSeen(cursor: AdapterState["cursors"][string], msgId: string, seenMax: number): void {
  if (!cursor.seenIds.includes(msgId)) cursor.seenIds.push(msgId);
  if (cursor.seenIds.length > seenMax) cursor.seenIds.splice(0, cursor.seenIds.length - seenMax);
}

export async function acceptEnvelope(env: Envelope, deps: IngressDeps): Promise<AcceptResult> {
  const { state, stateStore, logger, seenMax, config } = deps;
  const convId = env.conversation.id;
  const cursor = state.cursors[convId] ?? { baselineDone: true, seenIds: [] };
  state.cursors[convId] = cursor;
  if (cursor.seenIds.includes(env.msgId)) {
    return { dispatched: false, delivered: 0, reason: "duplicate" };
  }
  addSeen(cursor, env.msgId, seenMax);
  cursor.lastSeenId = env.msgId;
  if (env.ts) cursor.lastSeenTs = env.ts;
  // Persist seen before delivery so a crash cannot re-trigger the same message.
  stateStore.save(state);

  if (env.sender.isSelf) {
    logger.info("self_seen", {
      channel: env.channel,
      msgId: env.msgId,
      text: env.text.slice(0, 120),
    });
    return { dispatched: false, delivered: 0, reason: "self" };
  }

  // Access filters
  const allowedConvs = config.access.allowedConversations;
  if (allowedConvs.length > 0 && !allowedConvs.includes(convId) && !allowedConvs.includes(env.conversation.name)) {
    return { dispatched: false, delivered: 0, reason: "conversation-filtered" };
  }
  const allowedSenders = config.access.allowedSenders;
  if (allowedSenders.length > 0 && !allowedSenders.includes(env.sender.name)) {
    return { dispatched: false, delivered: 0, reason: "sender-filtered" };
  }
  if (config.access.requireMention && env.conversation.type !== "dm" && env.addressed !== true) {
    return { dispatched: false, delivered: 0, reason: "no-mention" };
  }

  state.stats.messagesIn += 1;

  const rule = matchRoute(deps.routes, env);
  if (!rule) {
    logger.debug("route.none", { channel: env.channel, conversation: convId, msgId: env.msgId });
    return { dispatched: false, delivered: 0, reason: "no-route" };
  }

  let delivered = 0;
  for (const epId of rule.endpoints) {
    const ep = deps.endpoints.get(epId);
    if (!ep) {
      logger.warn("endpoint.missing", { endpoint: epId, msgId: env.msgId });
      continue;
    }
    try {
      const res = await ep.deliver(env);
      if (res.ok) {
        delivered += 1;
        logger.info("endpoint.delivered", { endpoint: epId, msgId: env.msgId });
      } else {
        logger.warn("endpoint.failed", { endpoint: epId, msgId: env.msgId, detail: res.detail });
      }
    } catch (e) {
      logger.error("endpoint.error", e, { endpoint: epId, msgId: env.msgId });
    }
  }
  return { dispatched: delivered > 0, delivered };
}
