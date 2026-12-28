/**
 * Equipment maintenance logs (NABH). Shapes from app/maintenance/schemas.py.
 *
 * `machine_maintenance_logs` had no ORM model and no code at all until #455 —
 * one of the eight tables the schema declared and nothing touched. NABH expects
 * a service record per machine; a schema carrying the table without a way to
 * write to it reads as though the hospital keeps one.
 */

/** MaintenanceType in app/common/enums.py. */
export type MaintenanceType = "preventive" | "breakdown" | "calibration" | "qa_check";

export interface MaintenanceLog {
  id: string;
  machine_id: string;
  equipment_id?: string | null;
  department_id: string;
  maintenance_type: string;
  performed_at: string;
  performed_by_vendor: string | null;
  /** Null means not recorded, which is NOT the same as zero downtime. */
  downtime_minutes: number | null;
  notes: string | null;
  created_by: string;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface MaintenanceLogPage {
  items: MaintenanceLog[];
  page: number;
  page_size: number;
  total: number;
}

export interface CreateMaintenanceLogInput {
  machine_id: string;
  equipment_id?: string | null;
  department_id: string;
  maintenance_type: MaintenanceType;
  performed_at: string;
  performed_by_vendor: string | null;
  downtime_minutes: number | null;
  notes: string | null;
  mark_equipment_working?: boolean;
  mark_equipment_down?: boolean;
}
