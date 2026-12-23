import assert from "node:assert/strict";
import test from "node:test";
import { compile, componentHarness, content, flush, nodes } from "./helpers/component-harness.mjs";
import { en } from "../src/lib/i18n/messages/en.ts";
import { hi } from "../src/lib/i18n/messages/hi.ts";

const prescriptionsApiSource = new URL("../src/features/doctor/api/prescriptions.ts", import.meta.url);
const rowSource = new URL("../src/features/doctor/components/PrescriptionItemRow.tsx", import.meta.url);
const altPanelSource = new URL("../src/features/doctor/components/AlternativeMedicinePanel.tsx", import.meta.url);
const usePrescriptionSource = new URL("../src/features/doctor/hooks/usePrescription.ts", import.meta.url);

const muiPass = (tag) => (props) => ({ type: tag, props });
const muiStubs = {
  "@mui/material/Alert": { default: muiPass("alert") },
  "@mui/material/Box": { default: muiPass("div") },
  "@mui/material/CircularProgress": { default: () => ({ type: "span", props: { children: "loading" } }) },
  "@mui/material/IconButton": { default: muiPass("button") },
  "@mui/material/MenuItem": { default: muiPass("option") },
  "@mui/material/Stack": { default: muiPass("div") },
  "@mui/material/TextField": {
    default: ({ label, value, onChange, id, ...rest }) => ({
      type: "input",
      props: { id, "aria-label": label, value, onChange, ...rest },
    }),
  },
  "@mui/material/Typography": { default: muiPass("span") },
};

const commonStubs = {
  ...muiStubs,
  "@/components/ui/Badge": { Badge: ({ children, label }) => ({ type: "span", props: { children: label ?? children } }) },
  "@/components/ui/Button": { Button: ({ children, onClick, disabled }) => ({ type: "button", props: { onClick, disabled, children } }) },
  "@/components/ui/StockLevelBadge": {
    default: ({ quantity, minimumQuantity, showQuantity }) => {
      const label =
        quantity <= 0 ? "Out of Stock" : minimumQuantity > 0 && quantity <= minimumQuantity ? "Low Stock" : "In stock";
      return { type: "span", props: { children: showQuantity ? `${label} · ${quantity}` : label } };
    },
  },
  "@/styles/theme": {
    meridian: {
      border: "#ddd",
      surface: "#fff",
      textPrimary: "#111",
      textSecondary: "#555",
      danger: "#b91c1c",
      warning: "#b45309",
      success: "#166534",
    },
  },
  "../panelSx": { doctorButtonSx: {} },
  "../constants": {
    ALLERGY_OVERRIDE_REASON_MIN: 10,
    FREQUENCIES_WITHOUT_DURATION: ["STAT", "SOS"],
    FREQUENCY_OPTIONS: [{ value: "OD", label: "OD" }, { value: "BD", label: "BD" }],
    ROUTE_OPTIONS: [{ value: "oral", label: "Oral" }, { value: "iv", label: "IV" }],
  },
};

test("searchMedicines and getMedicineAlternatives carry live stock, reorder_level, expiry, and match_reason", async () => {
  const urls = [];
  const mod = compile(prescriptionsApiSource, {
    "@/lib/api": {
      api: async (url) => {
        urls.push(url);
        if (url.includes("/alternatives")) {
          return {
            source_item_id: "med-out",
            items: [
              {
                item_id: "med-alt-1",
                name: "Amoxicillin 250mg",
                generic_name: "Amoxicillin",
                ingredient_code: "J01CA04",
                strength: "250mg",
                form: "capsule",
                is_controlled_drug: false,
                reorder_level: "50.00",
                total_available_quantity: "120.00",
                batches: [{ batch_id: "b1", batch_number: "B1", expiry_date: "2027-06-30", quantity: "120.00" }],
                match_reason: "same_ingredient",
              },
            ],
          };
        }
        return {
          items: [
            {
              item_id: "med-1",
              name: "Paracetamol 500mg",
              generic_name: "Paracetamol",
              ingredient_code: "N02BE01",
              strength: "500mg",
              form: "tablet",
              is_controlled_drug: false,
              reorder_level: "100.00",
              total_available_quantity: "45.00",
              batches: [{ batch_id: "b2", batch_number: "B2", expiry_date: "2027-03-15", quantity: "45.00" }],
            },
          ],
        };
      },
      newIdempotencyKey: () => "idem-1",
    },
  });

  // Empty query loads the facility catalogue rather than returning []
  const catalogue = await mod.searchMedicines("", { inStockOnly: true, limit: 30 });
  assert.equal(urls[0], "/pharmacy/medicines/search?q=&in_stock_only=true&limit=30");
  assert.equal(catalogue.length, 1);
  assert.equal(catalogue[0].available_quantity, 45);
  assert.equal(catalogue[0].reorder_level, 100);
  assert.equal(catalogue[0].nearest_expiry, "2027-03-15");

  const alts = await mod.getMedicineAlternatives("med-out");
  assert.equal(urls[1], "/pharmacy/medicines/med-out/alternatives?limit=10");
  assert.equal(alts.length, 1);
  assert.equal(alts[0].match_reason, "same_ingredient");
  assert.equal(alts[0].available_quantity, 120);
  assert.equal(alts[0].nearest_expiry, "2027-06-30");
});

test("PrescriptionItemRow shows live stock badge, out-of-stock hint, and Switch to alternative action", () => {
  let switched = 0;
  const h = componentHarness((runtime) =>
    compile(rowSource, {
      ...runtime,
      ...commonStubs,
    }).PrescriptionItemRow,
  );
  const tree = h.render({
    item: {
      tempId: "t-1",
      medicine_item_id: "med-out",
      medicine_name: "Amoxicillin 500mg",
      strength: "500mg",
      form: "capsule",
      is_controlled_drug: false,
      available_quantity: 0,
      reorder_level: 50,
      dosage: "1 cap",
      frequency: "BD",
      duration_days: 5,
      route: "oral",
    },
    onChange: () => {},
    onSwitchAlternative: () => {
      switched += 1;
    },
    onRemove: () => {},
  });

  const text = content(tree);
  assert.match(text, /Out of Stock · 0/);
  assert.match(text, /Out of stock in facility pharmacy/);
  const switchBtn = nodes(tree).find((n) => n.type === "button" && content(n).trim() === "Switch to alternative");
  assert.ok(switchBtn, "expected 'Switch to alternative' button");
  switchBtn.props.onClick();
  assert.equal(switched, 1);
});

test("AlternativeMedicinePanel loads in-stock alternatives and selects one with a single click", async () => {
  const picked = [];
  const h = componentHarness((runtime) =>
    compile(altPanelSource, {
      ...runtime,
      ...commonStubs,
      react: { ...runtime.react, useMemo: (fn) => fn() },
      "@/lib/api": { getUserFacingError: (r, fb) => (r instanceof Error ? r.message : fb) },
      "@/lib/dates": { formatDate: (d) => d },
      "../api": {
        getMedicineAlternatives: async () => [
          {
            id: "alt-1",
            name: "Amoxicillin 250mg",
            generic_name: "Amoxicillin",
            ingredient_code: "J01CA04",
            strength: "250mg",
            form: "capsule",
            is_controlled_drug: false,
            available_quantity: 80,
            reorder_level: 20,
            nearest_expiry: "2027-08-01",
            match_reason: "same_ingredient",
          },
          {
            id: "alt-2",
            name: "Ampicillin 500mg",
            generic_name: "Ampicillin",
            ingredient_code: "J01CA01",
            strength: "500mg",
            form: "capsule",
            is_controlled_drug: false,
            available_quantity: 40,
            reorder_level: 10,
            nearest_expiry: "2027-09-01",
            match_reason: "same_therapeutic_class",
          },
        ],
        searchMedicines: async () => [],
      },
    }).AlternativeMedicinePanel,
  );

  const render = () => {
    const tree = h.render({
      source: {
        id: "med-out",
        name: "Amoxicillin 500mg",
        generic_name: "Amoxicillin",
        strength: "500mg",
        form: "capsule",
        available_quantity: 0,
        reorder_level: 50,
      },
      onSelect: (m) => picked.push(m),
    });
    h.effects();
    return tree;
  };

  let tree = render();
  await flush();
  tree = render();
  const text = content(tree);
  assert.match(text, /Amoxicillin 250mg/);
  assert.match(text, /Same ingredient/);
  assert.match(text, /In stock · 80/);
  assert.match(text, /Ampicillin 500mg/);
  assert.match(text, /Same therapeutic class/);

  const useBtns = nodes(tree).filter((n) => n.type === "button" && content(n).trim() === "Use alternative");
  assert.equal(useBtns.length, 2);
  useBtns[0].props.onClick();
  assert.equal(picked.length, 1);
  assert.equal(picked[0].id, "alt-1");
});

test("usePrescription.replaceMedicine swaps medicine, clears dosage on strength/form change, and re-runs allergy checks", async () => {
  const allergyChecks = [];
  const toasts = [];
  let api;
  const h = componentHarness((runtime) => {
    const mod = compile(usePrescriptionSource, {
      ...runtime,
      "@/components/ui/toast": {
        toast: {
          success: (m) => toasts.push(["success", m]),
          warning: (m) => toasts.push(["warning", m]),
          error: (m) => toasts.push(["error", m]),
        },
      },
      "@/lib/api": { newIdempotencyKey: () => "idem-1" },
      "../api": {
        checkAllergies: async (pid, name, code) => {
          allergyChecks.push([pid, name, code]);
          return null;
        },
        createPrescription: async () => ({ id: "rx-1", items: [] }),
      },
      "../api/prescriptions": { listPrescriptions: async () => [] },
      "../constants": {
        ALLERGY_OVERRIDE_REASON_MIN: 10,
        FREQUENCIES_WITHOUT_DURATION: ["STAT", "SOS"],
      },
    });
    return function Probe(props) {
      api = mod.usePrescription(props.encounter, props.context);
      return null;
    };
  });

  const props = {
    encounter: { id: "enc-1", visit_id: "v-1", patient_id: "pat-1", provider_user_id: "doc-1", started_at: "", note_status: "stored" },
    context: { patient_id: "pat-1", visit_id: "v-1", patient_name: "Test", uhid: "U1", token_display: "T1" },
  };
  const step = async () => {
    h.render(props);
    h.effects();
    await flush();
    h.render(props);
    h.effects();
  };

  await step();
  api.addMedicine({
    id: "med-out",
    name: "Amoxicillin 500mg",
    generic_name: "Amoxicillin",
    ingredient_code: "J01CA04",
    strength: "500mg",
    form: "capsule",
    is_controlled_drug: false,
    available_quantity: 0,
    reorder_level: 50,
  });
  await step();
  const tempId = api.items[0].tempId;
  const checksAfterAdd = allergyChecks.length;
  api.updateItem(tempId, { dosage: "1 cap", frequency: "BD", duration_days: 7 });
  await step();
  assert.equal(
    allergyChecks.length,
    checksAfterAdd,
    "editing dosage/frequency/duration must not re-run allergy checks",
  );

  // Switch to a different strength & form (syrup 125mg/5ml) -> dosage must clear for safety
  const ok = api.replaceMedicine(tempId, {
    id: "med-alt",
    name: "Amoxicillin Syrup",
    generic_name: "Amoxicillin",
    ingredient_code: "J01CA04",
    strength: "125mg/5ml",
    form: "syrup",
    is_controlled_drug: false,
    available_quantity: 95,
    reorder_level: 20,
  });
  assert.equal(ok, true);
  await step();

  assert.equal(api.items.length, 1);
  assert.equal(api.items[0].medicine_item_id, "med-alt");
  assert.equal(api.items[0].medicine_name, "Amoxicillin Syrup");
  assert.equal(api.items[0].available_quantity, 95);
  assert.equal(api.items[0].dosage, "", "stale dosage must clear when strength/form changes");
  assert.equal(api.items[0].frequency, "BD");
  assert.equal(api.items[0].duration_days, 7);
  assert.ok(allergyChecks.some(([, name]) => name === "Amoxicillin Syrup"));
  assert.ok(toasts.some(([kind, msg]) => kind === "success" && /dose/i.test(msg)));
});

test("all doctor.stock.* keys exist in both English and Hindi dictionaries", () => {
  const enStockKeys = Object.keys(en).filter((k) => k.startsWith("doctor.stock."));
  const hiStockKeys = Object.keys(hi).filter((k) => k.startsWith("doctor.stock."));
  assert.ok(enStockKeys.length >= 30);
  assert.deepEqual(enStockKeys.sort(), hiStockKeys.sort());
});
