import { describe, expect, it } from "vitest";
import { resolveRouteId, withRealtimeIds } from "../src/rt/route-ids.ts";

describe("real-time route ids", () => {
  const byStatic = new Map([
    ["93-20800", "93"],
    ["201-20786", "red-line"],
  ]);

  it("adds each route under its real-time id", () => {
    const m = withRealtimeIds(byStatic, "^([^-]+)-");
    expect(m.get("93")).toBe("93");
    expect(m.get("201")).toBe("red-line");
    expect(m.get("93-20800")).toBe("93");
  });

  it("leaves the map alone without a rule", () => {
    expect([...withRealtimeIds(byStatic, undefined)]).toEqual([...byStatic]);
  });

  it("never lets a real-time id hide a static one", () => {
    const m = withRealtimeIds(
      new Map([
        ["7", "seven"],
        ["7-1", "other"],
      ]),
      "^([^-]+)-",
    );
    expect(m.get("7")).toBe("seven");
  });

  it("resolves by trip when the route is missing or unknown", () => {
    const trips = new Map([["t1", "93-20800"]]);
    expect(resolveRouteId(undefined, "t1", byStatic, trips)).toBe("93-20800");
    expect(resolveRouteId("93", "t1", byStatic, trips)).toBe("93-20800");
    expect(resolveRouteId("201-20786", "t1", byStatic, trips)).toBe(
      "201-20786",
    );
    expect(resolveRouteId("999", "t9", byStatic, trips)).toBe("999");
    expect(resolveRouteId(undefined, "t9", byStatic, undefined)).toBe(
      undefined,
    );
  });
});
