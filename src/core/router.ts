import type { Envelope, RouteRule } from "./types.js";

export function routeMatches(rule: RouteRule, env: Envelope): boolean {
  const m = rule.match;
  if (m.channel && m.channel !== env.channel) return false;
  if (m.conversation && m.conversation !== env.conversation.id && m.conversation !== env.conversation.name) {
    return false;
  }
  if (m.types && m.types.length > 0 && !m.types.includes(env.type)) return false;
  if (m.senderIsSelf !== undefined && m.senderIsSelf !== env.sender.isSelf) return false;
  if (m.senderNames && m.senderNames.length > 0 && !m.senderNames.includes(env.sender.name)) return false;
  if (m.addressedOnly && env.addressed !== true) return false;
  return true;
}

/** First-match-wins. Returns the matching rule (with its fan-out endpoints list) or undefined. */
export function matchRoute(routes: RouteRule[], env: Envelope): RouteRule | undefined {
  for (const rule of routes) {
    if (routeMatches(rule, env)) return rule;
  }
  return undefined;
}
