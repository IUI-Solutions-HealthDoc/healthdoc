export interface Ward {
  id: string;
  name: string;
  name_hi?: string | null;
  department_id: string | null;
  facility_id: string;
  is_active: boolean;
  ward_type?: string | null;
  min_age_years?: number | null;
  max_age_years?: number | null;
  allowed_sex?: string | null;
}

export interface WardSelectorProps {
  wards: Ward[];
  selectedWard: string;
  onChange: (wardId: string) => void;
}