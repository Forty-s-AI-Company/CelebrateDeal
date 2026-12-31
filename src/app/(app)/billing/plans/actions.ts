"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  createPlatformPlanCheckout,
  platformPlanCheckoutPath,
} from "@/lib/platform-plan-checkout";
import { cancelPlanDowngrade, schedulePlanDowngrade } from "@/lib/platform-plan-downgrade";

export async function selectBillingPlanAction(formData: FormData) {
  const result = await createPlatformPlanCheckout(formData);
  const path = platformPlanCheckoutPath(result);

  if (result.kind === "checkout") {
    revalidatePath("/billing/plans");
    revalidatePath("/billing/usage");
    revalidatePath("/dashboard");
  }

  redirect(path);
}

/** A22-03: a cheaper plan from next month, after the merchant confirmed it in the dialog. */
export async function scheduleCheaperPlanAction(formData: FormData) {
  const path = await schedulePlanDowngrade(formData);
  revalidatePath("/billing/plans");
  redirect(path);
}

export async function cancelScheduledPlanAction(formData: FormData) {
  const path = await cancelPlanDowngrade(formData);
  revalidatePath("/billing/plans");
  redirect(path);
}
