"use client";

import { formatDateTime } from "@/lib/api";
import { formatDate } from "@/lib/dates";
import { humanizeCode } from "@/lib/format-age";
import { useLocale } from "@/lib/i18n";

import type { FormDefinition, FormFieldDef, FormSubmission } from "../types";

/**
 * One filled form, as its questions and answers. It was printed as the raw
 * stored JSON under a piece of its database id.
 */
export function SubmissionCard({ submission, forms }: { submission: FormSubmission; forms: FormDefinition[] }) {
  const { locale, t } = useLocale();
  // A form just saved on this page has no title or questions of its own yet.
  const form = forms.find((candidate) => candidate.id === submission.form_id);
  const fields = submission.fields_schema ?? form?.fields_schema ?? [];
  const asked = new Set(fields.map((field) => field.id));
  // An answer whose question is gone is still part of the record.
  const rows: Pick<FormFieldDef, "id" | "label" | "type" | "options">[] = [
    ...fields,
    ...Object.keys(submission.form_data)
      .filter((id) => !asked.has(id))
      .map((id) => ({ id, label: humanizeCode(id), type: "text" as const })),
  ];

  const answer = (field: (typeof rows)[number]): string => {
    const value = submission.form_data[field.id];
    if (typeof value === "boolean") return value ? t("common.yes") : t("common.no");
    if (value === null || value === undefined || value === "") return t("forms.notAnswered");
    if (field.type === "date") return formatDate(String(value), locale);
    return field.options?.find((option) => option.value === value)?.label ?? String(value);
  };

  return (
    <article className="space-y-3 rounded-xl border border-border bg-background p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-sm font-semibold text-foreground">
          {submission.form_title ?? form?.title ?? t("forms.untitled")}
        </h4>
        <p className="text-xs text-muted-foreground">
          {[
            formatDateTime(submission.submitted_at || submission.created_at, undefined, locale),
            submission.submitted_by_name,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </header>
      <dl className="grid gap-3 sm:grid-cols-2">
        {rows.map((field) => (
          <div key={field.id}>
            <dt className="text-xs text-muted-foreground">{field.label}</dt>
            <dd className="whitespace-pre-wrap text-sm font-medium">{answer(field)}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}
