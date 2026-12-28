"use client";

import { useId, useState, type FormEvent } from "react";

import { Modal } from "@/components/ui/Modal";
import type { Department } from "@/features/admin/api/departments";
import { getUserFacingError } from "@/lib/api";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { createAppointmentService, updateAppointmentService } from "../api";
import type { AppointmentService, AppointmentServiceUpdate } from "../types";
import { useGuardedWrites } from "../useGuardedWrites";
import { ERROR_BOX, FIELD, LABEL, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./dialogStyles";

interface Draft {
  name: string;
  duration: string;
  departmentId: string;
  description: string;
}

const NEW_SERVICE: Draft = { name: "", duration: "15", departmentId: "", description: "" };
const SMALL_BUTTON = "rounded-md border px-2.5 py-1 text-xs font-medium disabled:opacity-50";

function minutesOf(draft: Draft): number | null {
  const minutes = /^\d{1,3}$/.test(draft.duration) ? Number(draft.duration) : 0;
  return minutes >= 5 && minutes <= 240 ? minutes : null;
}

function ServiceFields({ id, draft, onChange, departments, withDescription }: {
  id: string;
  draft: Draft;
  onChange: (draft: Draft) => void;
  departments: Department[];
  withDescription: boolean;
}) {
  const { t, localizeField } = useLocale();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <label htmlFor={`${id}-name`} className={LABEL}>{t("receptionist.serviceName")}</label>
        <input
          id={`${id}-name`}
          name="name"
          type="text"
          required
          minLength={2}
          autoComplete="off"
          placeholder={t("receptionist.serviceNamePlaceholder")}
          value={draft.name}
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
          className={FIELD}
        />
      </div>
      <div>
        <label htmlFor={`${id}-duration`} className={LABEL}>{t("receptionist.durationMinutes")} *</label>
        <input
          id={`${id}-duration`}
          name="duration_minutes"
          type="number"
          inputMode="numeric"
          required
          min={5}
          max={240}
          value={draft.duration}
          onChange={(event) => onChange({ ...draft, duration: event.target.value })}
          className={FIELD}
        />
      </div>
      <div>
        <label htmlFor={`${id}-department`} className={LABEL}>{t("receptionist.departmentOptional")}</label>
        <select
          id={`${id}-department`}
          name="department_id"
          value={draft.departmentId}
          onChange={(event) => onChange({ ...draft, departmentId: event.target.value })}
          className={FIELD}
        >
          <option value="">{t("receptionist.anyDepartment")}</option>
          {departments.map((department) => (
            <option key={department.id} value={department.id}>{localizeField(department.name, department.name_hi)}</option>
          ))}
        </select>
      </div>
      {withDescription ? (
        <div className="sm:col-span-2">
          <label htmlFor={`${id}-description`} className={LABEL}>{t("receptionist.description")}</label>
          <input
            id={`${id}-description`}
            name="description"
            type="text"
            placeholder={t("receptionist.descriptionPlaceholder")}
            value={draft.description}
            onChange={(event) => onChange({ ...draft, description: event.target.value })}
            className={FIELD}
          />
        </div>
      ) : null}
    </div>
  );
}

/** The kinds of consultation the desk can book: add, correct, retire, restore. */
export function ServiceCatalogueModal({ services, departments, departmentName, onClose, onSaved }: {
  services: AppointmentService[];
  /** Only the ones that take appointments. */
  departments: Department[];
  departmentName: (service: AppointmentService) => string;
  onClose: () => void;
  onSaved: (service: AppointmentService) => void;
}) {
  const { t, localizeField } = useLocale();
  const formId = useId();
  const { run, isBusy } = useGuardedWrites();
  const [draft, setDraft] = useState<Draft>(NEW_SERVICE);
  const [editing, setEditing] = useState<{ id: string; draft: Draft } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const active = services.filter((service) => service.is_active);
  const retired = services.filter((service) => !service.is_active);

  async function save(serviceId: string, payload: AppointmentServiceUpdate, done: MessageKey) {
    setError(null);
    setNotice(null);
    try {
      const saved = await run(`service:${serviceId}`, payload, (key) => updateAppointmentService(serviceId, payload, key));
      if (!saved) return;
      setEditing(null);
      onSaved(saved);
      setNotice(t(done, { name: saved.name }));
    } catch (reason) {
      setError(getUserFacingError(reason, t("receptionist.errUpdateService")));
    }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    const minutes = minutesOf(draft);
    if (!draft.name.trim() || minutes === null) return;
    setError(null);
    setNotice(null);
    const payload = {
      name: draft.name.trim(),
      duration_minutes: minutes,
      department_id: draft.departmentId || null,
      description: draft.description.trim() || null,
    };
    try {
      const created = await run("new", payload, (key) => createAppointmentService(payload, key));
      if (!created) return;
      setDraft(NEW_SERVICE);
      onSaved(created);
      setNotice(t("receptionist.feedbackServiceAdded", { name: created.name }));
    } catch (reason) {
      setError(getUserFacingError(reason, t("receptionist.errCreateService")));
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t("receptionist.serviceCatalogueTitle")}
      size="form"
      actions={
        <>
          <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>{t("common.close")}</button>
          <button
            type="submit"
            form={formId}
            disabled={isBusy("new") || !draft.name.trim() || minutesOf(draft) === null}
            className={PRIMARY_BUTTON}
          >
            {isBusy("new") ? t("receptionist.addingService") : t("receptionist.addService")}
          </button>
        </>
      }
    >
      <p className="text-sm text-muted-foreground">{t("receptionist.serviceCatalogueHint")}</p>
      {error ? <p role="alert" className={`mt-3 ${ERROR_BOX}`}>{error}</p> : null}
      {notice ? <p role="status" className="mt-3 rounded-md bg-success-muted p-3 text-sm text-success">{notice}</p> : null}

      <ul className="mt-4 divide-y divide-border rounded-md border border-border">
        {active.map((service) => (
          <li key={service.id} className="px-3 py-2.5 text-sm">
            {editing?.id === service.id ? (
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  const minutes = minutesOf(editing.draft);
                  if (minutes === null) return;
                  void save(service.id, {
                    name: editing.draft.name.trim(),
                    duration_minutes: minutes,
                    department_id: editing.draft.departmentId || null,
                  }, "receptionist.feedbackServiceUpdated");
                }}
              >
                <ServiceFields
                  id={`${formId}-${service.id}`}
                  draft={editing.draft}
                  onChange={(next) => setEditing({ id: service.id, draft: next })}
                  departments={departments}
                  withDescription={false}
                />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setEditing(null)} className={`${SMALL_BUTTON} border-border hover:bg-muted`}>
                    {t("common.cancel")}
                  </button>
                  <button
                    type="submit"
                    disabled={isBusy(`service:${service.id}`) || editing.draft.name.trim().length < 2 || minutesOf(editing.draft) === null}
                    className={`${SMALL_BUTTON} border-primary bg-primary text-white`}
                  >
                    {t("common.save")}
                  </button>
                </div>
              </form>
            ) : (
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium">{localizeField(service.name, service.name_hi)}</p>
                  <p className="text-xs text-muted-foreground">
                    {departmentName(service)} · {t("receptionist.minutesShort", { minutes: service.duration_minutes })}
                    {service.description ? ` · ${service.description}` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setEditing({
                        id: service.id,
                        draft: {
                          name: service.name,
                          duration: String(service.duration_minutes),
                          departmentId: service.department_id ?? "",
                          description: service.description ?? "",
                        },
                      });
                    }}
                    aria-label={t("receptionist.editServiceNamed", { name: service.name })}
                    className={`${SMALL_BUTTON} border-border hover:bg-muted`}
                  >
                    {t("common.edit")}
                  </button>
                  <button
                    type="button"
                    disabled={isBusy(`service:${service.id}`)}
                    onClick={() => void save(service.id, { is_active: false }, "receptionist.feedbackServiceDeactivated")}
                    aria-label={t("receptionist.deactivateServiceNamed", { name: service.name })}
                    className={`${SMALL_BUTTON} border-danger/40 text-danger hover:bg-danger/10`}
                  >
                    {t("receptionist.deactivateService")}
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
        {active.length === 0 ? (
          <li className="px-3 py-4 text-sm text-muted-foreground">{t("receptionist.noServices")}</li>
        ) : null}
      </ul>

      {retired.length > 0 ? (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer font-medium text-muted-foreground">
            {t("receptionist.deactivatedServices", { count: retired.length })}
          </summary>
          <ul className="mt-2 divide-y divide-border rounded-md border border-border">
            {retired.map((service) => (
              <li key={service.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="text-muted-foreground">
                  {localizeField(service.name, service.name_hi)} · {departmentName(service)}
                </span>
                <button
                  type="button"
                  disabled={isBusy(`service:${service.id}`)}
                  onClick={() => void save(service.id, { is_active: true }, "receptionist.feedbackServiceRestored")}
                  className={`${SMALL_BUTTON} border-border hover:bg-muted`}
                >
                  {t("receptionist.restoreService")}
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <form id={formId} onSubmit={(event) => void add(event)} className="mt-6 space-y-3">
        <h3 className="text-sm font-semibold">{t("receptionist.addNewService")}</h3>
        <ServiceFields id={`${formId}-new`} draft={draft} onChange={setDraft} departments={departments} withDescription />
      </form>
    </Modal>
  );
}
