// node rank.check.mjs: the spec's AC4 ordering, and the 50-row cap.
import assert from "node:assert";
import { search } from "./rank.js";

const agent = { kind: "agent", fields: ["Fix crash when exporting", "Space B"] };
const pr = { kind: "pr", fields: ["#12", "Big exporter refactor", "msas/big-exporter"] };
assert.deepEqual(search([pr, agent], "fce"), [agent]);
assert.deepEqual(search([pr, agent], "  EXPORT "), [agent, pr]);
const old = { kind: "agent", fields: ["exporter old"], at: 1 }, recent = { kind: "agent", fields: ["exporter new"], at: 2 };
assert.deepEqual(search([old, recent], "exp"), [recent, old]);
assert.equal(search(Array.from({ length: 80 }, (_, i) => ({ kind: "task", fields: [`a${i}`] })), "a").length, 50);
console.log("ok");
