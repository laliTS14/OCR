// Deterministic, code-based validation — the opposite of asking the LLM to
// self-report a confidence score. Comparing a number against a range is
// exactly the kind of mechanical task that doesn't need AI at all. This runs
// AFTER categorization, as a cheap first-pass filter before anything reaches
// a human reviewer. Identical to ../unlimited-ocr/validate.js,
// ../hybrid-ocr/validate.js and ../regex-based/validate.js — copied, not
// shared, so each OCR demo stays fully standalone.
//
// Every row also gets the reference range split in two, each number kept
// exactly as printed: range_min / range_max ("0.10", "4000"; null = open
// end or not parseable) — what the PIMS DB stores in tbl_ocr_data.min_range
// / max_range. The printed range stays
// in `range`.

// ".51" is a number too (0.51) — reports print it that way; reading it as
// 51 flagged in-range values as high.
function parseLeadingNumber(str) {
  const m = String(str || '').replace(/,/g, '').match(/-?(?:\d+(?:\.\d+)?|\.\d+)/);
  return m ? parseFloat(m[0]) : null;
}

const NUM = '-?(?:\\d+(?:\\.\\d+)?|\\.\\d+)';

// One range expression, no sex labels: "12 - 15", "13.0 – 17.0", "13 to 17",
// "0.6-1.2 mg/dL", "6.0 -- 8.0", "Adults: 44 - 147", "Normal - 70 - 100",
// "Up to 40", "< 200", "<= 5", "> 40". Several "a - b" pairs → the last one
// (the most specific, e.g. after an "Adults:" label). null when nothing
// parses — that correctly falls back to "needs a human" rather than a guess.
function parseRangeText(text) {
  const s = String(text || '')
    // commas: digit grouping ("4,000", "1,50,000") → dropped; any other comma
    // between digits is a decimal comma ("0,6 - 1.2" was read as 6)
    .replace(/(\d),(?=(?:\d{2},)*\d{3}(?!\d))/g, '$1')
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/,/g, '')
    .replace(/[‐-―−]/g, '-')                       // en/em dash, minus sign
    // "6.0 -- 8.0": some labs print the dash doubled; the second '-' was
    // read as the minus sign of the max and the range didn't parse at all
    .replace(/-{2,}/g, '-')
    .replace(new RegExp(`(${NUM})\\s+to\\s+(${NUM})`, 'gi'), '$1 - $2');

  // minText / maxText: the numbers exactly as printed ("0.10", not 0.1) —
  // what gets stored; min / max: numeric, for the high/low check.
  const pairs = [...s.matchAll(new RegExp(`(${NUM})\\s*-\\s*(${NUM})`, 'g'))];
  if (pairs.length) {
    const p = pairs[pairs.length - 1];
    return { min: parseFloat(p[1]), max: parseFloat(p[2]), minText: p[1], maxText: p[2] };
  }

  const upTo = s.match(new RegExp(`(?:up\\s*to|less\\s+than|below|<\\s*=?|≤)\\s*(${NUM})`, 'i'));
  if (upTo) return { min: -Infinity, max: parseFloat(upTo[1]), minText: null, maxText: upTo[1] };

  const atLeast = s.match(new RegExp(`(?:greater\\s+than|more\\s+than|above|>\\s*=?|≥)\\s*(${NUM})`, 'i'));
  if (atLeast) return { min: parseFloat(atLeast[1]), max: Infinity, minText: atLeast[1], maxText: null };

  return null;
}

// ---- Ranges labelled by patient category ---------------------------------
// One printed range often holds several: "Male : 41 - 53 Female : 36 - 46
// Newborn : 49 - 61", "Adults: 44 - 147; Children: 54 - 369", "0.2 - 1.0;
// New born: 1.5 - 12.0", "1-5 Yrs: 10-20 ...". The text is cut at every
// category label (labels with no number between them, "Adult Male", belong
// to one segment); each segment is the range that follows its label, and
// the text before the first label is the unlabelled, general range.
// The patient's segment is chosen by sex and age — see chooseSegment().

const AGE_UNIT = '(?:years?|yrs?|y)';
const LABELS = [
  // sex — words always; single letters only as "M:", "(F)", "F <30" labels
  { re: /\b(?:female|women)\b/gi, attr: { sex: 'female' } },
  { re: /\b(?:male|men)\b/gi, attr: { sex: 'male' } },
  { re: /\bf\b(?=\s*[:\-()<>[\]|]|\s*\d)/gi, attr: { sex: 'female' }, letter: true },
  { re: /\bm\b(?=\s*[:\-()<>[\]|]|\s*\d)/gi, attr: { sex: 'male' }, letter: true },
  // age groups
  { re: /\bnew\s*-?\s*borns?\b|\bneonat\w*|\bcord\s+blood\b/gi, attr: { group: 'newborn' } },
  { re: /\binfants?\b/gi, attr: { group: 'infant' } },
  { re: /\b(?:child(?:ren|rens)?|paediatric|pediatric|kids?)\b/gi, attr: { group: 'child' } },
  { re: /\badults?\b/gi, attr: { group: 'adult' } },
  { re: /\b(?:elderly|geriatric|senior\s+citizens?)\b/gi, attr: { group: 'elderly' } },
  { re: /\bpregnan\w*|\btrimester\b/gi, attr: { group: 'pregnancy' } },
  // explicit age bands, in years: "1-5 Yrs", "6 to 12 years", "< 1 yr", "> 60 Years", "above 18 yrs"
  { re: new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:-|to)\\s*(\\d+(?:\\.\\d+)?)\\s*${AGE_UNIT}\\b`, 'gi'), band: (m) => [parseFloat(m[1]), parseFloat(m[2])] },
  { re: new RegExp(`(?:<|below|under|up\\s*to|upto|less\\s+than)\\s*(\\d+(?:\\.\\d+)?)\\s*${AGE_UNIT}\\b`, 'gi'), band: (m) => [0, parseFloat(m[1])] },
  { re: new RegExp(`(?:>|above|over|more\\s+than)\\s*(\\d+(?:\\.\\d+)?)\\s*${AGE_UNIT}\\b`, 'gi'), band: (m) => [parseFloat(m[1]), Infinity] },
];

// → { general, segments: [{ sex, group, band, text, label }] }, or null when
// the text has no category label. Single-letter sex labels count only when
// both a male and a female label appear (else "M" / "F" may just be a stray
// letter); "Male" / "Female" always count — "Female <240; Children <750"
// has no range for an adult man.
function splitByCategory(text) {
  const s = String(text || '');
  let hits = [];
  for (const L of LABELS) {
    for (const m of s.matchAll(L.re)) {
      hits.push({ start: m.index, end: m.index + m[0].length, label: m[0], attr: L.attr || {}, band: L.band ? L.band(m) : null, letter: !!L.letter });
    }
  }
  const hasMale = hits.some((h) => h.attr.sex === 'male');
  const hasFemale = hits.some((h) => h.attr.sex === 'female');
  if (!(hasMale && hasFemale)) hits = hits.filter((h) => !h.letter);
  if (!hits.length) return null;
  // overlapping matches (an age band inside a longer label): keep the first, longest
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  hits = hits.filter((h, i) => !hits.slice(0, i).some((p) => h.start < p.end));

  // merge labels with no digit between them into one segment head
  const heads = [];
  for (const h of hits) {
    const prev = heads[heads.length - 1];
    if (prev && !/\d/.test(s.slice(prev.end, h.start))) {
      prev.end = h.end; prev.label += ` ${h.label}`;
      Object.assign(prev.attr, h.attr);
      if (h.band) prev.band = h.band;
    } else heads.push({ start: h.start, end: h.end, label: h.label, attr: { ...h.attr }, band: h.band });
  }
  const segments = heads.map((h, i) => ({
    sex: h.attr.sex || null,
    group: h.attr.group || null,
    band: h.band || null,
    label: h.label.replace(/\s+/g, ' ').trim(),
    text: s.slice(h.end, i + 1 < heads.length ? heads[i + 1].start : s.length),
  }));
  return { general: s.slice(0, heads[0].start), segments };
}

// age (years) → newborn (< 28 days) / infant (< 1) / child (< 18) / adult;
// elderly (>= 60) also counts as adult when no elderly range is printed.
function ageGroup(age) {
  if (age == null) return 'adult'; // unknown age: insurance applicants are adults
  if (age < 28 / 365) return 'newborn';
  if (age < 1) return 'infant';
  if (age < 18) return 'child';
  return 'adult';
}

// The category a segment is for, in fixed words (whatever the lab printed:
// "M", "New born", "Childrens") — "Age 1-5 yrs", "Adult", "Child",
// "Infant", "Newborn", "Elderly", "Male", "Female", combined in that order.
const GROUP_NAME = { adult: 'Adult', child: 'Child', infant: 'Infant', newborn: 'Newborn', elderly: 'Elderly' };
function basisOf(seg) {
  const parts = [];
  if (seg.band) {
    const [lo, hi] = seg.band;
    parts.push(hi === Infinity ? `Age >${lo} yrs` : lo === 0 ? `Age <${hi} yrs` : `Age ${lo}-${hi} yrs`);
  }
  if (seg.group && GROUP_NAME[seg.group]) parts.push(GROUP_NAME[seg.group]);
  if (seg.sex) parts.push(seg.sex === 'male' ? 'Male' : 'Female');
  return parts.join(' ') || seg.label;
}

// The segment for this patient, or null. A segment is out when its sex,
// age group or age band doesn't fit; pregnancy ranges are never used. Of
// the rest the most specific wins (band > group > sex); a sex-labelled
// segment is only usable when the patient's sex is known. The unlabelled
// general range is the fallback. A newborn with no newborn range gets the
// infant one, an infant with none gets the child one.
function chooseSegment(split, patient) {
  const sex = patient.sex;
  const age = patient.age;
  const group = ageGroup(age);
  const fits = (seg, g) => {
    if (seg.group === 'pregnancy') return false;
    if (seg.sex && seg.sex !== sex) return false;
    if (seg.band) {
      if (age == null) return false;
      const [lo, hi] = seg.band;
      if (!(age >= lo && (hi === Infinity ? true : age <= hi + 0.999))) return false;
    }
    if (seg.group) {
      if (seg.group === 'elderly') return age != null && age >= 60;
      if (seg.group !== g) return false;
    }
    return true;
  };
  // ranges that differ by sex, patient's sex unknown: no guess, not even the
  // unlabelled part (in such text it is usually another test's leftovers)
  if (!sex && split.segments.some((x) => x.sex)) return null;
  const score = (seg) => (seg.band ? 4 : 0) + (seg.group ? 2 : 0) + (seg.sex ? 1 : 0);
  const usable = (seg) => parseRangeText(seg.text);
  const pick = (g) => split.segments.filter((x) => fits(x, g) && usable(x)).sort((a, b) => score(b) - score(a))[0];
  let seg = pick(group);
  if (!seg && group === 'newborn') seg = pick('infant') || pick('child');
  if (!seg && group === 'infant') seg = pick('child');
  if (seg) return { text: seg.text, basis: basisOf(seg) };
  // no labelled range fits: the unlabelled one is for everyone else
  // ("0.2 - 1.0; New born: 1.5 - 12.0" → 0.2 - 1.0 for adults and children)
  if (parseRangeText(split.general)) return { text: split.general, basis: 'General' };
  return null;
}

// Interpretation tables instead of one range: "<5.8 % : Non Diabetic;
// 5.8 - 6.6 % : Near Normal", "Deficiency: < 10, Insufficient: 10-30,
// Sufficient: 30-100, Hypervitaminosis: > 100", "Adults: 44 - 147;
// Children: 54 - 369", "0.35 - 4.94; Pregnancy: 1st Trimester 0.1 - 2.5 …".
// Two or more segments that each hold a number → use, in order:
//   1. the segment labelled as the healthy category (normal, sufficient …),
//   2. the adult segment (insurance applicants are adults),
//   3. a leading segment with no label — the general reference range, the
//      labelled ones after it being special cases (pregnancy, children);
// none of these → null (unchecked) rather than guess — e.g. risk tables.
// Returns undefined when the text isn't such a table.
const HEALTHY_LABEL = /\b(normal|non[\s-]*diabetic|desirable|sufficient|optimal|negative|non[\s-]*reactive)\b/i;
const NOT_HEALTHY_LABEL = /\b(near|borderline|pre|in)[\s-]*(normal|diabetic|sufficient)\b|\babove\s+normal\b/i;
const ADULT_LABEL = /\badults?\b/i;
const hasLabel = (x) => /[A-Za-z]{3,}/.test(x.replace(/\b(mg|g|ng|pg|mcg|ug|iu|miu|u|mmol|umol|mEq|dl|ml|l|fl|hpf|lpf|cumm|mm|hr|sec|min)\b/gi, ''));
function parseInterpretationTable(text) {
  const segments = String(text || '')
    .split(/[;\n|]|,\s*(?=[A-Za-z])/)
    .map((x) => x.trim())
    .filter((x) => /\d/.test(x));
  if (segments.length < 2 || !segments.some(hasLabel)) return undefined;
  const pick = segments.find((x) => HEALTHY_LABEL.test(x) && !NOT_HEALTHY_LABEL.test(x))
    || segments.find((x) => ADULT_LABEL.test(x))
    || (!hasLabel(segments[0]) ? segments[0] : null);
  return pick ? parseRangeText(pick) : null;
}

// 'Male' / 'M' / 'Female' / 'F' / 'Women' … → 'male' / 'female' / null
function normSex(x) {
  const s = String(x || '').trim().toLowerCase();
  return /^(f|female|woman|women)\b/.test(s) ? 'female' : /^(m|male|man|men)\b/.test(s) ? 'male' : null;
}

// "30 Year", "45 Yrs", "6 Months", "10 Days", "34Y 2M", 34 → years, or null
function ageInYears(x) {
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  const s = String(x || '').toLowerCase();
  const n = (re) => { const m = s.match(re); return m ? parseFloat(m[1]) : 0; };
  const y = n(/(\d+(?:\.\d+)?)\s*(?:y|yr|yrs|year|years)\b/), mo = n(/(\d+(?:\.\d+)?)\s*(?:m|mo|mon|month|months)\b/), d = n(/(\d+(?:\.\d+)?)\s*(?:d|day|days)\b/);
  if (y || mo || d) return y + mo / 12 + d / 365;
  const bare = s.match(/^\s*(\d+(?:\.\d+)?)\s*$/);
  return bare ? parseFloat(bare[1]) : null;
}

// patient: { sex, age } (age in years, null = unknown) or, as before, just
// a sex string. → { min, max, minText, maxText, basis } (±Infinity for an
// open end) or null. basis = the printed label of the range used
// ("Female", "Children", "1-5 Yrs", "General" = the unlabelled one) when the
// text held ranges for several categories; null for a single range.
// Unknown sex with only sex-specific ranges → null (unchecked) rather than
// a guess; unknown age is treated as adult.
function parseRange(rangeStr, patient) {
  const p = patient && typeof patient === 'object'
    ? { sex: normSex(patient.sex), age: patient.age == null ? null : ageInYears(patient.age) }
    : { sex: normSex(patient), age: null };
  const split = splitByCategory(rangeStr);
  if (split) {
    const chosen = chooseSegment(split, p);
    if (!chosen) return null;
    const table = parseInterpretationTable(chosen.text);
    const r = table !== undefined ? table : parseRangeText(chosen.text);
    return r ? { ...r, basis: chosen.basis } : null;
  }
  const table = parseInterpretationTable(rangeStr);
  const r = table !== undefined ? table : parseRangeText(rangeStr);
  return r ? { ...r, basis: null } : null;
}


// status: "normal" | "high" | "low" | "unchecked"
// "unchecked" means the value or range wasn't a plain number — common for
// qualitative results ("Non Reactive", "Clear") — not an error, just not
// something code logic can judge, so it's routed to a human either way.
function validateRow(row, patient) {
  const value = parseLeadingNumber(row.value);
  const range = parseRange(row.range, patient);

  if (value == null || !range) {
    return { status: 'unchecked', reason: 'Non-numeric value or unrecognized range format — needs manual review.' };
  }
  if (value < range.min) {
    return { status: 'low', reason: `${value} is below the reference minimum of ${range.min}.` };
  }
  if (value > range.max) {
    return { status: 'high', reason: `${value} is above the reference maximum of ${range.max}.` };
  }
  return { status: 'normal', reason: null };
}

// Mutates nothing — returns a new structure with range_min / range_max /
// range_basis and a `validation` object added to every row, plus a summary
// count. profile ({ sex, age } — e.g. the PIMS case's gender and age) wins
// over the patient header read from the report; each field falls back to
// the header separately. The profile used is returned as rangePatient.
function validate(data, profile = null) {
  const header = data.patient || {};
  const prof = profile || {};
  const patient = {
    sex: normSex(prof.sex) || normSex(header.sex),
    age: prof.age != null && ageInYears(prof.age) != null ? ageInYears(prof.age) : ageInYears(header.age),
    sexSource: normSex(prof.sex) ? (prof.source || 'profile') : normSex(header.sex) ? 'report' : null,
    ageSource: prof.age != null && ageInYears(prof.age) != null ? (prof.source || 'profile') : ageInYears(header.age) != null ? 'report' : null,
  };
  const reports = (data.reports || []).map((report) => ({
    ...report,
    rows: (report.rows || []).map((row) => {
      const range = parseRange(row.range, patient);
      return {
        ...row,
        range_min: range ? range.minText : null,
        range_max: range ? range.maxText : null,
        range_basis: range ? range.basis : null,
        validation: validateRow(row, patient),
      };
    }),
  }));

  let normal = 0, flagged = 0, unchecked = 0;
  reports.forEach((r) => r.rows.forEach((row) => {
    if (row.validation.status === 'normal') normal++;
    else if (row.validation.status === 'unchecked') unchecked++;
    else flagged++;
  }));

  return {
    patient: data.patient,
    rangePatient: patient,
    reports,
    validationSummary: { normal, flagged, unchecked },
  };
}

module.exports = { validate, validateRow, parseLeadingNumber, parseRange, ageInYears };
