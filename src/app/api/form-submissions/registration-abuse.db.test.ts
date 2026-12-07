import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT,
  REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE,
} from "@/lib/email-delivery-limits";
import { REGISTRATION_HONEYPOT_FIELD } from "@/lib/registration-form-fields";

vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));

import { POST } from "@/app/api/form-submissions/route";

/**
 * A7-02 (SEC-09): abuse limits of the public registration form, end to end
 * through the route against PostgreSQL. Synthetic vendors, forms and
 * addresses only; nothing is sent (no provider key in tests).
 */
const createdVendorIds: string[] = [];

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "a7-02-route-db-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
});

afterEach(async () => {
  await getDb().vendor.deleteMany({ where: { id: { in: createdVendorIds.splice(0) } } });
  vi.unstubAllEnvs();
});

function unique() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function seedForm(label: string, existingVendor?: { id: string }) {
  const suffix = `a7-02-${label}-${unique()}`;
  const vendor = existingVendor ?? await getDb().vendor.create({ data: { name: `Synthetic ${label}`, slug: suffix, email: `${suffix}@example.test`, passwordHash: "synthetic-unused" } });
  if (!existingVendor) createdVendorIds.push(vendor.id);
  const form = await getDb().registrationForm.create({
    data: { vendorId: vendor.id, name: "Synthetic", slug: suffix, headline: "Synthetic", fields: [{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }] },
  });
  return { vendor, form };
}

function jsonRequest(body: Record<string, unknown>) {
  return new Request("https://app.example.test/api/form-submissions", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://app.example.test", "x-celebratedeal-client": "web" },
    body: JSON.stringify(body),
  });
}

function nativeRequest(fields: Record<string, string>) {
  return new Request("https://app.example.test/api/form-submissions", {
    method: "POST",
    headers: { origin: "https://app.example.test", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

describe("honeypot", () => {
  it("answers a filled honeypot exactly like a registration but stores and sends nothing (JSON)", async () => {
    const { vendor, form } = await seedForm("hp-json");
    const email = `bot-${unique()}@example.test`;
    const caught = await POST(jsonRequest({ formId: form.id, payload: { name: "Bot", email }, [REGISTRATION_HONEYPOT_FIELD]: "https://spam.example.test" }));
    expect(caught.status).toBe(200);
    expect(await caught.json()).toEqual({ ok: true, verificationRequired: true });
    expect(await getDb().formSubmission.count({ where: { formId: form.id } })).toBe(0);
    expect(await getDb().emailDelivery.count({ where: { vendorId: vendor.id } })).toBe(0);
    expect(await getDb().automationExecutionLog.count({ where: { vendorId: vendor.id } })).toBe(0);

    // The same request with the field left empty is an ordinary registration.
    const person = await POST(jsonRequest({ formId: form.id, payload: { name: "Person", email }, [REGISTRATION_HONEYPOT_FIELD]: "" }));
    expect(person.status).toBe(200);
    expect(await person.json()).toEqual({ ok: true, verificationRequired: true });
    expect(await getDb().formSubmission.count({ where: { formId: form.id } })).toBe(1);
    expect(await getDb().emailDelivery.count({ where: { vendorId: vendor.id, trigger: "form_submission_verification" } })).toBe(1);
  });

  it("redirects a filled native honeypot to the same thank-you address, with nothing stored and no answer kept", async () => {
    const { vendor, form } = await seedForm("hp-native");
    const sourcePath = `/form/${form.slug}`;
    const fields = { formId: form.id, name: "Bot", email: `bot-${unique()}@example.test`, redirectTo: sourcePath, __utm_source: "spam" };
    const caught = await POST(nativeRequest({ ...fields, [REGISTRATION_HONEYPOT_FIELD]: "filled by a script" }));
    expect(caught.status).toBe(303);
    expect(caught.headers.get("location")).toBe(`https://app.example.test${sourcePath}?submitted=verification_required`);
    expect(await getDb().formSubmission.count({ where: { formId: form.id } })).toBe(0);
    expect(await getDb().emailDelivery.count({ where: { vendorId: vendor.id } })).toBe(0);
    expect(await getDb().registrationFormRetryDraft.count({ where: { formId: form.id } })).toBe(0);

    // A person's native POST (the field submitted empty) still registers, with its UTM (#789).
    const person = await POST(nativeRequest({ ...fields, name: "Person", [REGISTRATION_HONEYPOT_FIELD]: "" }));
    expect(person.status).toBe(303);
    expect(person.headers.get("location")).toBe(`https://app.example.test${sourcePath}?submitted=verification_required`);
    const stored = await getDb().formSubmission.findFirstOrThrow({ where: { formId: form.id }, select: { answers: true, attribution: true } });
    expect(Object.keys(stored.answers as object).sort()).toEqual(["email", "name"]);
    expect(stored.attribution).toEqual({ evidence: "client_reported", utm: { source: "spam" } });
  });

  it("still applies the per-IP limit before anything else", async () => {
    const { form } = await seedForm("hp-limit");
    vi.mocked(checkRateLimit).mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "60" } }) as never);
    const limited = await POST(jsonRequest({ formId: form.id, payload: { name: "Bot", email: `bot-${unique()}@example.test` }, [REGISTRATION_HONEYPOT_FIELD]: "x" }));
    expect(limited.status).toBe(429);
  });
});

describe("verification e-mails per mailbox across forms and vendors", () => {
  it("keeps registering after the cap, answers every request the same, and records the held-back e-mail", async () => {
    // One vendor's forms fill the cap; another vendor's first e-mail still goes out (review M-1 A).
    const first = await seedForm("cap-0");
    const forms = [first, ...await Promise.all(Array.from({ length: REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT + 1 }, (_, index) => seedForm(`cap-${index + 1}`, first.vendor)))];
    const victim = `victim-${unique()}@example.test`;
    const spelling = (index: number) => index % 2 === 0 ? victim.toUpperCase() : victim.replace("@", `+${index}@`);
    const bodies = [];
    for (const [index, { form }] of forms.entries()) {
      // Different spellings of one mailbox, as an attacker would vary them.
      const email = spelling(index);
      const response = await POST(jsonRequest({ formId: form.id, payload: { name: "Typed By Someone", email } }));
      expect(response.status).toBe(200);
      bodies.push(await response.json());
    }
    expect(bodies).toEqual(Array(forms.length).fill({ ok: true, verificationRequired: true }));
    // Every registration exists; only the first five e-mails were queued.
    expect(await getDb().formSubmission.count({ where: { formId: { in: forms.map(({ form }) => form.id) } } })).toBe(forms.length);
    const deliveries = await getDb().emailDelivery.findMany({
      where: { vendorId: first.vendor.id, trigger: "form_submission_verification" },
      orderBy: { createdAt: "asc" },
      select: { status: true, lastErrorCode: true },
    });
    expect(deliveries).toEqual([
      ...Array(REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT).fill({ status: "queued", lastErrorCode: null }),
      { status: "suppressed", lastErrorCode: REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE },
      { status: "suppressed", lastErrorCode: REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE },
    ]);

    // Submitting a held-back registration again while still capped: same answer, no new e-mail.
    const again = await POST(jsonRequest({ formId: forms.at(-1)!.form.id, payload: { name: "Typed By Someone", email: spelling(forms.length - 1) } }));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, verificationRequired: true });
    expect(await getDb().emailDelivery.count({ where: { vendorId: first.vendor.id, trigger: "form_submission_verification" } })).toBe(forms.length);

    // A vendor that has not sent this mailbox anything today still can, once.
    const other = await seedForm("cap-other");
    for (const label of ["first", "second"]) {
      const response = await POST(jsonRequest({ formId: other.form.id, payload: { name: `Typed ${label}`, email: label === "first" ? victim : victim.replace("@", "+second@") } }));
      expect(response.status).toBe(200);
    }
    expect(await getDb().emailDelivery.findMany({
      where: { vendorId: other.vendor.id, trigger: "form_submission_verification" },
      orderBy: { createdAt: "asc" },
      select: { status: true },
    })).toEqual([{ status: "queued" }, { status: "suppressed" }]);
  });
});
