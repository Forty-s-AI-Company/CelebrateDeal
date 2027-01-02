import { z } from "zod";

/**
 * A vendor's learner-portal slug as it may appear in a form field or a route
 * segment. Shared by the portal Server Actions and the pages they redirect to,
 * so an action never sends a learner to a page that rejects the same slug.
 */
export const StudentPortalSlugInput = z.string().trim().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
