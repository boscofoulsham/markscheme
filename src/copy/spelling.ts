// US to UK spelling lists for the copy check.
//
// The lists are curated on purpose: no blind suffix rules. Words whose US form is also correct
// British English in some sense are left out, because a false alarm costs more trust than a miss:
//   program (computing), license and practice (UK nouns differ from UK verbs), meter (the device),
//   tire and curb (verbs), check (cheque), dialog and analog (computing and electronics),
//   draft, judgment, encyclopedia, percent.
//
// US_TO_UK is always flagged in British mode. IZE_TO_ISE holds -ize forms that are correct Oxford
// spelling, so they are flagged only when `allow_ize` is false. Words such as size, seize, prize
// and capsize never appear in either list.

/** -or / -our words: color -> colour, with common inflections. */
function our(us: string, extra: string[] = []): Array<[string, string]> {
  const uk = us.replace(/or$/, "our");
  const out: Array<[string, string]> = [[us, uk], [`${us}s`, `${uk}s`]];
  for (const suffix of extra) out.push([us + suffix, uk + suffix]);
  return out;
}

/** -er / -re words: center -> centre, with plurals. */
function re(us: string, extra: Array<[string, string]> = []): Array<[string, string]> {
  const uk = us.replace(/er$/, "re");
  return [[us, uk], [`${us}s`, `${uk}s`], ...extra];
}

/** Doubled l in British inflections: traveled -> travelled. */
function ll(base: string, suffixes: string[]): Array<[string, string]> {
  return suffixes.map((s) => [base + s, `${base}l${s}`]);
}

const PAIRS: Array<[string, string]> = [
  // -or / -our
  ...our("color", ["ed", "ing", "ful", "less", "ation"]),
  ...our("honor", ["ed", "ing", "able", "ary"]),
  ...our("favor", ["ed", "ing", "able", "ably", "ite", "ites"]),
  ...our("behavior", ["al", "ally"]),
  ...our("flavor", ["ed", "ing", "ful", "less"]),
  ...our("labor", ["ed", "ing"]),
  ...our("neighbor", ["hood", "hoods", "ing", "ly"]),
  ...our("rumor", ["ed"]),
  ...our("harbor", ["ed", "ing"]),
  ...our("vapor"),
  ...our("odor", ["less"]),
  ...our("tumor"),
  ...our("vigor"),
  ...our("armor", ["ed"]),
  ...our("endeavor", ["ed", "ing"]),
  ...our("parlor"),
  ...our("demeanor"),
  ...our("savior"),
  ...our("humor", ["ed", "ing", "less"]),
  ...our("glamor"),
  ...our("clamor", ["ed", "ing"]),
  ...our("valor"),
  ...our("splendor"),
  // -er / -re
  ...re("center", [["centered", "centred"], ["centering", "centring"]]),
  ...re("theater"),
  ...re("fiber", [["fiberglass", "fibreglass"]]),
  ...re("liter"),
  ...re("milliliter"),
  ...re("centiliter"),
  ...re("kilometer"),
  ...re("centimeter"),
  ...re("millimeter"),
  ...re("caliber"),
  ...re("specter"),
  ...re("saber"),
  ...re("luster"),
  ...re("somber"),
  ...re("meager"),
  ...re("sepulcher"),
  // -yze / -yse (British -yse in Oxford style too)
  ["analyze", "analyse"], ["analyzed", "analysed"], ["analyzes", "analyses"], ["analyzing", "analysing"],
  ["analyzer", "analyser"], ["paralyze", "paralyse"], ["paralyzed", "paralysed"], ["paralyzing", "paralysing"],
  ["catalyze", "catalyse"], ["catalyzed", "catalysed"], ["dialyze", "dialyse"], ["breathalyzer", "breathalyser"],
  // -ense / -ence
  ["defense", "defence"], ["defenses", "defences"], ["offense", "offence"], ["offenses", "offences"],
  ["pretense", "pretence"],
  // -og / -ogue
  ["catalog", "catalogue"], ["catalogs", "catalogues"], ["cataloged", "catalogued"], ["monolog", "monologue"],
  ["prolog", "prologue"], ["epilog", "epilogue"],
  // doubled l
  ...ll("travel", ["ed", "ing", "er", "ers"]),
  ...ll("cancel", ["ed", "ing"]),
  ...ll("label", ["ed", "ing"]),
  ...ll("model", ["ed", "ing"]),
  ...ll("fuel", ["ed", "ing"]),
  ...ll("signal", ["ed", "ing"]),
  ...ll("total", ["ed", "ing"]),
  ...ll("level", ["ed", "ing"]),
  ...ll("counsel", ["ed", "ing", "or", "ors"]),
  ...ll("marvel", ["ed", "ing", "ous"]),
  ...ll("jewel", ["er", "ers"]),
  ["jewelry", "jewellery"], ["woolen", "woollen"],
  // single l in British
  ["fulfill", "fulfil"], ["fulfills", "fulfils"], ["fulfillment", "fulfilment"], ["enroll", "enrol"],
  ["enrolls", "enrols"], ["enrollment", "enrolment"], ["enrollments", "enrolments"], ["instill", "instil"],
  ["distill", "distil"], ["installment", "instalment"], ["installments", "instalments"], ["skillful", "skilful"],
  ["skillfully", "skilfully"], ["willful", "wilful"],
  // ae / oe (medical and scientific)
  ["pediatric", "paediatric"], ["pediatrics", "paediatrics"], ["pediatrician", "paediatrician"],
  ["pediatricians", "paediatricians"], ["estrogen", "oestrogen"], ["estrogens", "oestrogens"],
  ["fetus", "foetus"], ["fetuses", "foetuses"], ["fetal", "foetal"], ["hemoglobin", "haemoglobin"],
  ["anemia", "anaemia"], ["anemic", "anaemic"], ["anesthesia", "anaesthesia"], ["anesthetic", "anaesthetic"],
  ["anesthetist", "anaesthetist"], ["diarrhea", "diarrhoea"], ["edema", "oedema"], ["esophagus", "oesophagus"],
  ["gynecology", "gynaecology"], ["gynecologist", "gynaecologist"], ["gynecological", "gynaecological"],
  ["hematology", "haematology"], ["hemorrhage", "haemorrhage"], ["hemorrhoids", "haemorrhoids"],
  ["leukemia", "leukaemia"], ["orthopedic", "orthopaedic"], ["orthopedics", "orthopaedics"],
  ["cesarean", "caesarean"], ["celiac", "coeliac"], ["dyspnea", "dyspnoea"], ["apnea", "apnoea"],
  ["ischemia", "ischaemia"], ["septicemia", "septicaemia"], ["hypoglycemia", "hypoglycaemia"],
  ["hyperglycemia", "hyperglycaemia"], ["anemias", "anaemias"], ["etiology", "aetiology"],
  ["archeology", "archaeology"], ["maneuver", "manoeuvre"], ["maneuvers", "manoeuvres"],
  ["maneuvered", "manoeuvred"],
  // miscellaneous
  ["gray", "grey"], ["grays", "greys"], ["grayish", "greyish"], ["mom", "mum"], ["moms", "mums"],
  ["mommy", "mummy"], ["aluminum", "aluminium"], ["plow", "plough"], ["plows", "ploughs"], ["mold", "mould"],
  ["molds", "moulds"], ["moldy", "mouldy"], ["smolder", "smoulder"], ["mustache", "moustache"],
  ["pajamas", "pyjamas"], ["cozy", "cosy"], ["coziness", "cosiness"], ["donut", "doughnut"],
  ["donuts", "doughnuts"], ["airplane", "aeroplane"], ["airplanes", "aeroplanes"], ["aging", "ageing"],
  ["artifact", "artefact"], ["artifacts", "artefacts"], ["skeptic", "sceptic"], ["skeptical", "sceptical"],
  ["skepticism", "scepticism"], ["math", "maths"], ["specialty", "speciality"], ["specialties", "specialities"],
  ["sulfur", "sulphur"], ["yogurt", "yoghurt"], ["licorice", "liquorice"], ["omelet", "omelette"],
  ["practicing", "practising"], ["practiced", "practised"], ["acknowledgment", "acknowledgement"],
  ["acknowledgments", "acknowledgements"], ["tidbit", "titbit"], ["behoove", "behove"],
  ["carburetor", "carburettor"], ["sizable", "sizeable"], ["likable", "likeable"], ["livable", "liveable"],
];

/** -ize forms that are correct Oxford spelling. Flagged only when -ize is not allowed. */
function ize(stem: string, opts: { ation?: boolean; er?: boolean } = {}): Array<[string, string]> {
  const out: Array<[string, string]> = [
    [`${stem}ize`, `${stem}ise`],
    [`${stem}izes`, `${stem}ises`],
    [`${stem}ized`, `${stem}ised`],
    [`${stem}izing`, `${stem}ising`],
  ];
  if (opts.ation) out.push([`${stem}ization`, `${stem}isation`], [`${stem}izations`, `${stem}isations`]);
  if (opts.er) out.push([`${stem}izer`, `${stem}iser`], [`${stem}izers`, `${stem}isers`]);
  return out;
}

const IZE_PAIRS: Array<[string, string]> = [
  ...ize("organ", { ation: true, er: true }),
  ["organizational", "organisational"],
  ...ize("real", { ation: true }),
  ...ize("recogn"),
  ...ize("apolog"),
  ...ize("emphas"),
  ...ize("minim", { ation: true }),
  ...ize("maxim", { ation: true }),
  ...ize("optim", { ation: true, er: true }),
  ...ize("personal", { ation: true }),
  ...ize("priorit", { ation: true }),
  ...ize("summar"),
  ...ize("custom", { ation: true }),
  ...ize("standard", { ation: true }),
  ...ize("normal", { ation: true }),
  ...ize("categor", { ation: true }),
  ...ize("critic"),
  ...ize("final"),
  ...ize("special", { ation: true }),
  ...ize("util", { ation: true }),
  ...ize("visual", { ation: true }),
  ...ize("memor"),
  ...ize("character", { ation: true }),
  ...ize("stabil", { er: true }),
  ...ize("energ"),
  ...ize("synchron", { ation: true }),
  ...ize("sanit", { er: true }),
  ...ize("steril", { ation: true }),
  ...ize("hospital", { ation: true }),
  ...ize("immun", { ation: true }),
  ...ize("symbol"),
  ...ize("author", { ation: true }),
  ...ize("central", { ation: true }),
  ...ize("mobil", { ation: true }),
  ...ize("modern", { ation: true }),
  ...ize("monet", { ation: true }),
  ...ize("neutral"),
  ...ize("revolution"),
  ...ize("scrutin"),
  ...ize("theor"),
  ...ize("harmon"),
  ...ize("jeopard"),
  ...ize("legal", { ation: true }),
  ...ize("local", { ation: true }),
  ...ize("global", { ation: true }),
  ...ize("individual"),
  ...ize("familiar"),
  ...ize("general", { ation: true }),
  ...ize("trivial"),
  ...ize("metabol"),
  ...ize("hypothes"),
  ...ize("subsid"),
  ...ize("sympath"),
  ...ize("agon"),
  ...ize("patron"),
  ...ize("galvan"),
  ...ize("tantal"),
  ...ize("item"),
  ...ize("digit", { ation: true }),
  ...ize("capital", { ation: true }),
  ...ize("commercial", { ation: true }),
  ...ize("rational", { ation: true }),
  ...ize("crystal", { ation: true }),
  ...ize("fertil", { ation: true, er: true }),
];

function toMap(pairs: Array<[string, string]>): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const [us, uk] of pairs) map.set(us.toLowerCase(), uk);
  return map;
}

/** Always flagged in British mode. Keys are lower case. */
export const US_TO_UK: ReadonlyMap<string, string> = toMap(PAIRS);

/** Oxford -ize forms, flagged only when `allow_ize` is false. Keys are lower case. */
export const IZE_TO_ISE: ReadonlyMap<string, string> = toMap(IZE_PAIRS);
