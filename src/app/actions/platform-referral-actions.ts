"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import {
  PLATFORM_REFERRAL_PATH,
  PLATFORM_REFERRAL_STANDALONE_PATH,
  platformReferralPagePath,
  requirePlatformReferralUser,
} from "@/lib/platform-referral-access";
import { getOrCreateSelfServePlatformReferralCode } from "@/lib/platform-referral-self-serve";

/**
 * Gives the signed-in user their own platform referral code (created once,
 * the same code afterwards). The form carries only the CSRF token: the owner
 * is the session user, the rate comes from the program policy, and any other
 * field (ownerUserId, codeId, rate) is ignored.
 */
export async function claimPlatformReferralCodeAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const auth = await requirePlatformReferralUser(PLATFORM_REFERRAL_PATH);
  await getOrCreateSelfServePlatformReferralCode(getDb(), { userId: auth.user.id });
  revalidatePath(PLATFORM_REFERRAL_PATH);
  revalidatePath(PLATFORM_REFERRAL_STANDALONE_PATH);
  redirect(`${platformReferralPagePath(auth)}?status=code_ready`);
}
