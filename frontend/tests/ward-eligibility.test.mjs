import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateWardEligibility,
  sortWardsByEligibility,
} from "../src/features/ipd/wardEligibility.ts";

test("evaluateWardEligibility flags sex and age mismatches cleanly", () => {
  const maternity = { min_age_years: 12, max_age_years: null, allowed_sex: "female" };
  const paeds = { min_age_years: 0, max_age_years: 14, allowed_sex: "any" };
  const maleGeneral = { min_age_years: 15, max_age_years: null, allowed_sex: "male" };

  assert.deepEqual(evaluateWardEligibility(maternity, { ageYears: 34, sex: "male" }), {
    eligible: false,
    reason: "Female patients only",
  });
  assert.deepEqual(evaluateWardEligibility(paeds, { ageYears: 34, sex: "male" }), {
    eligible: false,
    reason: "Max age 14y",
  });
  assert.deepEqual(evaluateWardEligibility(maleGeneral, { ageYears: 34, sex: "male" }), {
    eligible: true,
    reason: null,
  });
});

test("sortWardsByEligibility places eligible wards before ineligible ones", () => {
  const wards = [
    { id: "mat", name: "Maternity", min_age_years: 12, max_age_years: null, allowed_sex: "female" },
    { id: "paed", name: "Paediatric", min_age_years: 0, max_age_years: 14, allowed_sex: "any" },
    { id: "male", name: "Male General", min_age_years: 15, max_age_years: null, allowed_sex: "male" },
  ];
  const sorted = sortWardsByEligibility(wards, { ageYears: 40, sex: "male" });
  assert.equal(sorted[0].ward.id, "male");
  assert.equal(sorted[0].eligibility.eligible, true);
  assert.equal(sorted[1].eligibility.eligible, false);
  assert.equal(sorted[2].eligibility.eligible, false);
});
