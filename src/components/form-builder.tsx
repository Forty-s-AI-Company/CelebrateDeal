import type { RegistrationForm } from "@prisma/client";
import { CsrfField } from "@/components/csrf-field";
import { FormBuilderClient, type FormBuilderValues, type FormPromoVideoOption } from "@/components/form-builder-client";
import { Card } from "@/components/ui";
import { registrationFormDraftScopes } from "@/lib/registration-form-draft";
import { defaultRegistrationFormBuilderFields, REGISTRATION_FORM_DEFAULT_COPY } from "@/lib/registration-form-builder";
import { parseRegistrationFormFields } from "@/lib/registration-form-fields";

const NEW_FORM_VALUES: FormBuilderValues = {
  name: "",
  slug: "",
  headline: "",
  description: "",
  submitLabel: REGISTRATION_FORM_DEFAULT_COPY.submitLabel,
  successMessage: REGISTRATION_FORM_DEFAULT_COPY.successMessage,
  heroImageUrl: null,
  heroImageAssetId: null,
  backgroundImageUrl: null,
  backgroundImageAssetId: null,
  promoVideoId: null,
  themeColor: null,
  countdownMinutes: null,
  stickyText: null,
  bodyContent: null,
  notice: null,
  seoTitle: null,
  seoDescription: null,
  maxVisibleSessions: 0,
  hideExpiredSessions: true,
  isActive: true,
};

function nullableString(value: string | null | undefined) {
  return value ?? null;
}

function formBuilderInitialValues(form?: RegistrationForm): FormBuilderValues {
  if (!form) return NEW_FORM_VALUES;
  return {
    id: form.id,
    name: form.name,
    slug: form.slug,
    headline: form.headline,
    description: form.description ?? "",
    submitLabel: form.submitLabel,
    successMessage: form.successMessage,
    heroImageUrl: nullableString(form.heroImageUrl),
    heroImageAssetId: nullableString(form.heroImageAssetId),
    backgroundImageUrl: nullableString(form.backgroundImageUrl),
    backgroundImageAssetId: nullableString(form.backgroundImageAssetId),
    promoVideoId: nullableString(form.promoVideoId),
    themeColor: nullableString(form.themeColor),
    countdownMinutes: form.countdownMinutes,
    stickyText: form.stickyText,
    bodyContent: form.bodyContent,
    notice: form.notice,
    seoTitle: form.seoTitle,
    seoDescription: form.seoDescription,
    maxVisibleSessions: form.maxVisibleSessions,
    hideExpiredSessions: form.hideExpiredSessions,
    isActive: form.isActive,
  };
}

export function FormBuilder({
  form,
  projectId,
  projectChoices,
  error,
  draftScope,
  promoVideos = [],
}: {
  form?: RegistrationForm;
  projectId?: string | null;
  projectChoices?: Array<{ id: string; name: string }>;
  error?: string;
  draftScope: string;
  promoVideos?: FormPromoVideoOption[];
}) {
  const defaultFields = defaultRegistrationFormBuilderFields();
  const parsedFields = parseRegistrationFormFields(form?.fields ?? defaultFields);

  return (
    <Card>
      <FormBuilderClient
        values={formBuilderInitialValues(form)}
        initialFields={parsedFields.success ? parsedFields.data : defaultFields}
        legacyFieldsInvalid={Boolean(form && !parsedFields.success)}
        legacyRouteError={error}
        projectId={projectId}
        projectChoices={projectChoices}
        {...registrationFormDraftScopes(draftScope, projectId)}
        promoVideos={promoVideos}
        initialUpdatedAt={form?.updatedAt.toISOString() ?? null}
        csrfField={<CsrfField />}
      />
    </Card>
  );
}
