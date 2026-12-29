import { z } from "zod";
import { translate } from "@/lib/i18n";

/** Zod's own wording ("Too small: expected string to have >=5 characters")
 *  was shown to nurses as it is, so every rule here names its message. */
const sbarText = z
  .string()
  .trim()
  .min(5, { error: () => translate("nurse.msg.handoverTextTooShort") });

export const addHandoverSchema = z.object({
  admission_id: z.guid({ error: () => translate("nurse.msg.patientIsRequired") }),

  // Any string goes in, so that the form can start with no shift chosen.
  shift: z.string().pipe(z.enum(["morning", "evening", "night"], {
    error: () => translate("nurse.msg.chooseAShift"),
  })),

  situation: sbarText,

  background: sbarText,

  assessment: sbarText,

  recommendation: sbarText,

  handed_over_to: z.guid({ error: () => translate("nurse.msg.chooseTheReceivingNurse") }),
});

export type AddHandoverInput = z.input<typeof addHandoverSchema>;
export type AddHandoverSchema = z.infer<typeof addHandoverSchema>;
