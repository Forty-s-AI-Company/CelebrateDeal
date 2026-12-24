import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { VoidCommissionSubmitButton } from "./void-commission-submit-button";

describe("VoidCommissionSubmitButton", () => {
  it("is disabled in the server HTML, so a void cannot be sent before its confirmation works", () => {
    expect(renderToStaticMarkup(<VoidCommissionSubmitButton confirmMessage="確認？" />)).toMatch(/<button[^>]* disabled=""[^>]*>作廢佣金<\/button>/u);
  });
});
