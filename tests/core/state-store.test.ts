import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { StateStore, freshState } from "../../src/core/state-store.js";
import { tempDir } from "../helpers.js";

describe("StateStore", () => {
  it("returns fresh state when file missing and round-trips saved state atomically", () => {
    const dir = tempDir();
    const store = new StateStore(dir, "feishu-main", "feishu");
    const st = store.load();
    expect(st.schemaVersion).toBe(1);
    expect(st.cursors).toEqual({});
    expect(st.outbox).toEqual([]);

    st.cursors.swarm = { baselineDone: true, seenIds: ["a", "b"], lastSeenId: "b" };
    st.stats.messagesIn = 2;
    store.save(st);
    expect(fs.existsSync(store.filePath)).toBe(true);
    expect(fs.readdirSync(path.join(dir, "state")).filter((f) => f.includes(".tmp-"))).toHaveLength(0);

    const loaded = new StateStore(dir, "feishu-main", "feishu").load();
    expect(loaded.cursors.swarm.seenIds).toEqual(["a", "b"]);
    expect(loaded.stats.messagesIn).toBe(2);
  });

  it("backs up corrupt state and returns fresh state", () => {
    const dir = tempDir();
    const store = new StateStore(dir, "feishu-main", "feishu");
    fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
    fs.writeFileSync(store.filePath, "{not valid json");
    const st = store.load();
    expect(st.schemaVersion).toBe(1);
    expect(st.cursors).toEqual({});
    const files = fs.readdirSync(path.join(dir, "state"));
    expect(files.some((f) => f.includes(".corrupt-"))).toBe(true);
  });

  it("freshState has expected defaults", () => {
    const st = freshState("x", "feishu");
    expect(st.stats).toEqual({ messagesIn: 0, sendsOk: 0, sendsFailed: 0, cycles: 0 });
    expect(st.driver).toBe("browser-cdp");
  });
});
