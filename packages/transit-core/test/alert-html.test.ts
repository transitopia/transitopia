import { describe, expect, it } from "vitest";
import { alertText, htmlToText, isHtml } from "../src/rt/alert-html.ts";

describe("HTML alerts", () => {
  it("leaves plain text alone", () => {
    expect(alertText("Detour", "Use 4 < 5 & stop 2")).toEqual({
      header: "Detour",
      description: "Use 4 < 5 & stop 2",
    });
    expect(isHtml("a < b")).toBe(false);
  });

  it("takes a leading bold title as the header, and the effect", () => {
    // Calgary Transit, 2026-11-27 (unclosed <p> as published).
    const html =
      '<div data-effect="ACCESSIBILITY_ISSUE"></div><p><b>November 9 - December 3: Canyon Meadows Station elevator temporarily closed</b>\n<p>The elevator at Canyon Meadows Station will be closed.</p>\n<p>For more information, visit calgarytransit.com/elevators</p>';
    expect(alertText("", html)).toEqual({
      header:
        "November 9 - December 3: Canyon Meadows Station elevator temporarily closed",
      description:
        "The elevator at Canyon Meadows Station will be closed.\nFor more information, visit calgarytransit.com/elevators",
      effect: 11,
    });
  });

  it("uses the first paragraph when there's no title, and skips blank or later bold text", () => {
    const html =
      '<div data-effect="DETOUR"></div>\n<p>MAX Teal will be detoured.</p>\n<ul>\n  <li>From south on 27 Street S.E.</li>\n  <li>MAX Station: Douglas       Glen Terminal - Stop<b> </b>#3870</li>\n</ul><p>Use <b>stop 2431</b> &amp; wait</p>';
    expect(alertText("", html)).toEqual({
      header: "MAX Teal will be detoured.",
      description:
        "• From south on 27 Street S.E.\n• MAX Station: Douglas Glen Terminal - Stop #3870\nUse stop 2431 & wait",
      effect: 4,
    });
  });

  it("keeps a header of its own", () => {
    expect(alertText("Stop closed", "<p><b>Title</b></p><p>Body</p>")).toEqual({
      header: "Stop closed",
      description: "Title\nBody",
    });
  });

  it("decodes entities and drops scripts", () => {
    expect(
      htmlToText("<p>A&nbsp;&#38;&#x42;&rsquo;</p><script>x()</script>"),
    ).toBe("A &B’");
  });
});
