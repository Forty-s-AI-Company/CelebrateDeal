// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { normalizeRegistrationUtm, sanitizeUtmValue } from "./registration-utm";
import { captureRegistrationUtm, registrationUtmPayload, utmFromSearch } from "./registration-utm-client";

describe("registration UTM", () => {
  it("whitelists five string keys and cleans values", () => {
    expect(normalizeRegistrationUtm({ source: " a ", medium: "b", campaign: "c", term: "d", content: "e", gclid: "x" })).toEqual({ source: "a", medium: "b", campaign: "c", term: "d", content: "e" });
    expect(normalizeRegistrationUtm({ source: 1, medium: {}, campaign: [], term: null })).toBeUndefined();
    expect(normalizeRegistrationUtm(null)).toBeUndefined();
    expect(normalizeRegistrationUtm("source=x")).toBeUndefined();
    expect(normalizeRegistrationUtm([{ source: "x" }])).toBeUndefined();
  });

  it("removes control, bidi and zero-width characters and truncates by code point", () => {
    expect(sanitizeUtmValue("‮a\u0007b‏c d")).toBe("abcd");
    expect(sanitizeUtmValue("😀".repeat(150))).toBe("😀".repeat(100));
    expect(sanitizeUtmValue("   ‮ ")).toBeUndefined();
    expect(sanitizeUtmValue("\ud800x")).toBe("x");
    expect(sanitizeUtmValue("a\udc00b\ud83d")).toBe("ab");
    expect(sanitizeUtmValue("priv")).toBe("priv");
    expect(sanitizeUtmValue("😀ok")).toBe("😀ok");
    expect(sanitizeUtmValue("<b onclick=1>")).toBe("<b onclick=1>");
  });

  it("reads utm_* from a query and rejects repeated keys", () => {
    expect(utmFromSearch("?utm_source=line&utm_medium=social&ref=A&utm_term=a&utm_term=b")).toEqual({ source: "line", medium: "social" });
    expect(utmFromSearch("?ref=A")).toBeUndefined();
  });

  describe("browser capture", () => {
    beforeEach(() => { window.sessionStorage.clear(); window.history.replaceState(null, "", "/"); });

    it("keeps the entry UTM after navigating to a page without parameters", () => {
      window.history.replaceState(null, "", "/lp/shop?utm_source=line&utm_campaign=autumn");
      expect(captureRegistrationUtm()).toEqual({ source: "line", campaign: "autumn" });
      window.history.replaceState(null, "", "/lp/shop/step-2");
      expect(registrationUtmPayload()).toEqual({ utm: { source: "line", campaign: "autumn" } });
    });

    it("does not carry the UTM to a different page (another merchant) but keeps it within the same page's steps", () => {
      window.history.replaceState(null, "", "/lp/merchant-a?utm_campaign=a-vip");
      captureRegistrationUtm();
      window.history.replaceState(null, "", "/lp/merchant-b/step");
      expect(registrationUtmPayload()).toEqual({});
      window.history.replaceState(null, "", "/form/merchant-b");
      expect(registrationUtmPayload()).toEqual({});
      window.history.replaceState(null, "", "/lp/merchant-a/thanks");
      expect(registrationUtmPayload()).toEqual({ utm: { campaign: "a-vip" } });
    });

    it("a new UTM replaces the stored one and no UTM means no key", () => {
      expect(registrationUtmPayload()).toEqual({});
      window.history.replaceState(null, "", "/form/x?utm_source=a");
      captureRegistrationUtm();
      window.history.replaceState(null, "", "/form/x?utm_source=b");
      expect(registrationUtmPayload()).toEqual({ utm: { source: "b" } });
    });

    it("ignores corrupted storage", () => {
      window.sessionStorage.setItem("celebratedeal_utm", "{bad");
      expect(registrationUtmPayload()).toEqual({});
    });
  });
});
