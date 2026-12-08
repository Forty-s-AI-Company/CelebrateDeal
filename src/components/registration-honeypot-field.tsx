import { REGISTRATION_HONEYPOT_FIELD } from "@/lib/registration-form-fields";

/**
 * A7-02 (SEC-09): a field people never see or reach. It is moved off screen
 * (not `type="hidden"` or `display: none`, which form-filling scripts skip),
 * hidden from assistive technology, out of the tab order and excluded from
 * autofill. A submission that fills it is answered as a success, but nothing
 * is stored or e-mailed (src/app/api/form-submissions/route.ts).
 */
export function RegistrationHoneypotField() {
  return (
    <div aria-hidden="true" data-registration-honeypot="" style={{ position: "absolute", left: "-10000px", top: "auto", width: 1, height: 1, overflow: "hidden" }}>
      <label>
        請保持空白
        <input type="text" name={REGISTRATION_HONEYPOT_FIELD} defaultValue="" tabIndex={-1} autoComplete="off" />
      </label>
    </div>
  );
}
