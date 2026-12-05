import { describe, expect, it } from "vitest";
import {
  EMAIL_SUPPRESSION_BOUNCE_REASON,
  EMAIL_SUPPRESSION_COMPLAINT_REASON,
  EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON,
  emailSuppressionReasonStrength,
  emailSuppressionReasonsReplaceableBy,
} from "@/lib/email-suppression-reasons";

describe("email suppression reason strength (WO-D4, review M1)", () => {
  it("orders unsubscribe < bounce < complaint", () => {
    const strength = [
      EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON,
      EMAIL_SUPPRESSION_BOUNCE_REASON,
      EMAIL_SUPPRESSION_COMPLAINT_REASON,
    ].map(emailSuppressionReasonStrength);
    expect(strength).toEqual([1, 2, 3]);
    expect(emailSuppressionReasonStrength("something_else")).toBeNull();
    expect(emailSuppressionReasonStrength("__proto__")).toBeNull();
  });

  it("lets a reason replace only reasons no stronger than itself", () => {
    expect(emailSuppressionReasonsReplaceableBy("recipient_request")).toEqual(["recipient_request"]);
    expect(emailSuppressionReasonsReplaceableBy("bounce")).toEqual(["recipient_request", "bounce"]);
    expect(emailSuppressionReasonsReplaceableBy("complaint")).toEqual(["recipient_request", "bounce", "complaint"]);
    expect(emailSuppressionReasonsReplaceableBy("unknown")).toEqual([]);
  });
});
