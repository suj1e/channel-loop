import { describe, expect, it } from "vitest";
import { matchRoute } from "../../src/core/router.js";
import type { RouteRule } from "../../src/core/types.js";
import { makeEnv } from "../helpers.js";

const routes: RouteRule[] = [
  {
    match: { channel: "feishu-main", conversation: "swarm", types: ["text"] },
    endpoints: ["leader", "game", "personal"],
  },
  { match: { channel: "feishu-main", conversation: "swarm" }, endpoints: ["leader"] },
  { match: { conversation: "dm-1", senderNames: ["Alice"] }, endpoints: ["dm"] },
  { match: { conversation: "swarm", types: ["card"], addressedOnly: true }, endpoints: ["mention-only"] },
];

describe("matchRoute", () => {
  it("first-match-wins and returns fan-out endpoints", () => {
    const r = matchRoute(routes, makeEnv("m1", { type: "text" }));
    expect(r?.endpoints).toEqual(["leader", "game", "personal"]);
  });

  it("falls through to later rule for non-text", () => {
    const r = matchRoute(routes, makeEnv("m2", { type: "card" }));
    expect(r?.endpoints).toEqual(["leader"]);
  });

  it("matches conversation id or name and senderNames", () => {
    const env = makeEnv("m3", { conversation: { id: "dm-1", name: "Alice DM", type: "dm" } });
    env.sender.name = "Alice";
    const r = matchRoute(routes, env);
    expect(r?.endpoints).toEqual(["dm"]);
    env.sender.name = "Bob";
    expect(matchRoute(routes, env)).toBeUndefined();
  });

  it("does not match addressedOnly unless addressed=true", () => {
    const env = makeEnv("m4", { type: "card" });
    expect(matchRoute([routes[3]], env)).toBeUndefined();
    env.addressed = true;
    expect(matchRoute([routes[3]], env)?.endpoints).toEqual(["mention-only"]);
  });

  it("returns undefined when nothing matches", () => {
    expect(matchRoute([routes[0]], makeEnv("m5", { type: "card" }))).toBeUndefined();
  });
});
