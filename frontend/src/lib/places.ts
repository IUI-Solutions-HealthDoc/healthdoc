/**
 * State and district names in Hindi.
 *
 * Districts are stored once, in English, as the LGD list spells them
 * (backend/app/platform/india_locations.json), so a Hindi screen showed
 * "Mathura" and "UP" among Hindi words. Every state is here; districts are
 * here for Uttar Pradesh, where the hospitals are. A name not listed is shown
 * as stored rather than transliterated by rule, which gets names wrong.
 */
import type { SupportedLocale } from "@/lib/i18n";

const STATE_HI: Record<string, string> = {
  AN: "अंडमान और निकोबार द्वीपसमूह", AP: "आंध्र प्रदेश", AR: "अरुणाचल प्रदेश", AS: "असम", BR: "बिहार",
  CH: "चंडीगढ़", CT: "छत्तीसगढ़", DH: "दादरा और नगर हवेली और दमन और दीव", DL: "दिल्ली", GA: "गोवा",
  GJ: "गुजरात", HR: "हरियाणा", HP: "हिमाचल प्रदेश", JK: "जम्मू और कश्मीर", JH: "झारखंड", KA: "कर्नाटक",
  KL: "केरल", LA: "लद्दाख", LD: "लक्षद्वीप", MP: "मध्य प्रदेश", MH: "महाराष्ट्र", MN: "मणिपुर", ML: "मेघालय",
  MZ: "मिज़ोरम", NL: "नागालैंड", OR: "ओडिशा", PY: "पुडुचेरी", PB: "पंजाब", RJ: "राजस्थान", SK: "सिक्किम",
  TN: "तमिलनाडु", TG: "तेलंगाना", TR: "त्रिपुरा", UP: "उत्तर प्रदेश", UT: "उत्तराखंड", WB: "पश्चिम बंगाल",
};

const DISTRICT_HI: Record<string, string> = {
  agra: "आगरा", aligarh: "अलीगढ़", "ambedkar nagar": "अंबेडकर नगर", amethi: "अमेठी", amroha: "अमरोहा",
  auraiya: "औरैया", ayodhya: "अयोध्या", azamgarh: "आज़मगढ़", baghpat: "बागपत", bahraich: "बहराइच",
  ballia: "बलिया", balrampur: "बलरामपुर", banda: "बांदा", "bara banki": "बाराबंकी", barabanki: "बाराबंकी",
  bareilly: "बरेली", basti: "बस्ती", bhadohi: "भदोही", bijnor: "बिजनौर", budaun: "बदायूं",
  bulandshahr: "बुलंदशहर", chandauli: "चंदौली", chitrakoot: "चित्रकूट", deoria: "देवरिया", etah: "एटा",
  etawah: "इटावा", farrukhabad: "फर्रुखाबाद", fatehpur: "फतेहपुर", firozabad: "फिरोज़ाबाद",
  "gautam buddha nagar": "गौतम बुद्ध नगर", ghaziabad: "गाज़ियाबाद", ghazipur: "गाज़ीपुर", gonda: "गोंडा",
  gorakhpur: "गोरखपुर", hamirpur: "हमीरपुर", hapur: "हापुड़", hardoi: "हरदोई", hathras: "हाथरस",
  jalaun: "जालौन", jaunpur: "जौनपुर", jhansi: "झांसी", kannauj: "कन्नौज", "kanpur dehat": "कानपुर देहात",
  "kanpur nagar": "कानपुर नगर", kasganj: "कासगंज", kaushambi: "कौशांबी", kheri: "खीरी",
  kushinagar: "कुशीनगर", lalitpur: "ललितपुर", lucknow: "लखनऊ", mahoba: "महोबा", mahrajganj: "महराजगंज",
  mainpuri: "मैनपुरी", mathura: "मथुरा", mau: "मऊ", meerut: "मेरठ", mirzapur: "मिर्ज़ापुर",
  moradabad: "मुरादाबाद", muzaffarnagar: "मुज़फ्फरनगर", pilibhit: "पीलीभीत", pratapgarh: "प्रतापगढ़",
  prayagraj: "प्रयागराज", "rae bareli": "रायबरेली", rampur: "रामपुर", saharanpur: "सहारनपुर",
  sambhal: "संभल", "sant kabir nagar": "संत कबीर नगर", shahjahanpur: "शाहजहांपुर", shamli: "शामली",
  shrawasti: "श्रावस्ती", siddharthnagar: "सिद्धार्थनगर", sitapur: "सीतापुर", sonbhadra: "सोनभद्र",
  sultanpur: "सुल्तानपुर", unnao: "उन्नाव", varanasi: "वाराणसी",
};

export function districtName(name: string, locale: SupportedLocale): string {
  if (locale !== "hi") return name;
  return DISTRICT_HI[name.trim().toLowerCase().replace(/\s+/g, " ")] ?? name;
}

/** The state's name in Hindi; its code in English, as the screens have always shown it. */
export function stateName(code: string, locale: SupportedLocale): string {
  if (locale !== "hi") return code;
  return STATE_HI[code.trim().toUpperCase()] ?? code;
}

/**
 * Accounts named after an office rather than a person. Officers have no staff
 * profile to hold a Hindi name, so the usual office titles are known here; any
 * other name is a person's or a place's own and is shown as typed.
 */
const OFFICE_HI: Record<string, string> = {
  "district control room": "जिला नियंत्रण कक्ष",
  "state control room": "राज्य नियंत्रण कक्ष",
};

export function officeName(name: string, locale: SupportedLocale): string {
  if (locale !== "hi") return name;
  return OFFICE_HI[name.trim().toLowerCase()] ?? name;
}
