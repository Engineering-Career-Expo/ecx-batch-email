import { describe, expect, it } from "vitest";
import { formatSender, resolveSender } from "../../../src/services/email/sender.js";

const defaults = { name: "ECX 7.0 Team", email: "noreply@ecx.com.ng" };
const unset = { fromName: null, fromEmail: null, replyToEmail: null };

describe("resolveSender", () => {
  it("uses the campaign's own sender when every field is set", () => {
    expect(
      resolveSender(
        { fromName: "Interviews Desk", fromEmail: "interviews@ecx.com.ng", replyToEmail: "chair@gmail.com" },
        "track@ecx.com.ng",
        defaults
      )
    ).toEqual({
      from: '"Interviews Desk" <interviews@ecx.com.ng>',
      fromEmail: "interviews@ecx.com.ng",
      replyTo: "chair@gmail.com",
    });
  });

  it("falls back to the defaults and to no reply-to when nothing is set", () => {
    expect(resolveSender(unset, null, defaults)).toEqual({
      from: '"ECX 7.0 Team" <noreply@ecx.com.ng>',
      fromEmail: "noreply@ecx.com.ng",
      replyTo: null,
    });
  });

  it("falls back for name and address independently", () => {
    expect(resolveSender({ ...unset, fromName: "Admissions" }, null, defaults).from).toBe(
      '"Admissions" <noreply@ecx.com.ng>'
    );
    expect(resolveSender({ ...unset, fromEmail: "desk@ecx.com.ng" }, null, defaults).from).toBe(
      '"ECX 7.0 Team" <desk@ecx.com.ng>'
    );
  });

  it("uses the track's reply-to only when the campaign has none", () => {
    expect(resolveSender(unset, "track@ecx.com.ng", defaults).replyTo).toBe("track@ecx.com.ng");
    expect(resolveSender({ ...unset, replyToEmail: "own@ecx.com.ng" }, "track@ecx.com.ng", defaults).replyTo).toBe(
      "own@ecx.com.ng"
    );
  });

  it("treats blank values as unset", () => {
    expect(resolveSender({ fromName: "  ", fromEmail: "", replyToEmail: " " }, "", defaults)).toEqual({
      from: '"ECX 7.0 Team" <noreply@ecx.com.ng>',
      fromEmail: "noreply@ecx.com.ng",
      replyTo: null,
    });
  });
});

describe("formatSender", () => {
  it("turns every control character into a space, not only CR/LF", () => {
    expect(formatSender("ECX\u0000Team\tOps\u007f", "a@b.ng")).toBe('"ECX Team Ops" <a@b.ng>');
  });
});
