import { roundRupee } from "@/lib/formatRupee";
import prisma from "@/lib/db";
import { normalizeExtraFeeResidencyScope } from "@/lib/fees/extraFeeResidencyScope";
import {
  includeExtraFeeOnStudentBill,
  residencyConversionStudentIds,
} from "@/lib/fees/residencyConversion";
import {
  baseNameFromInstallmentFee,
  installmentIndexFromName,
  isInstallmentFeeName,
} from "@/lib/fees/extraFeeInstallments";
import {
  isStaffChildStudent,
  isStudentRte,
  isTuitionExemptStudent,
  isTuitionNamedExtraFee,
} from "@/lib/students/studentRte";

export type ExtraFeeRow = {
  name?: string | null;
  amount: number;
  targetType: string;
  targetClassId: string | null;
  targetSection: string | null;
  targetStudentId: string | null;
  residencyScope: string | null;
  residencyConversion?: boolean | null;
};

function normName(raw: string | null | undefined): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

/** Same target scope (school/class/section/student + residency). */
function sameExtraScope(a: ExtraFeeRow, b: ExtraFeeRow): boolean {
  return (
    a.targetType === b.targetType &&
    a.targetClassId === b.targetClassId &&
    a.targetSection === b.targetSection &&
    a.targetStudentId === b.targetStudentId &&
    normalizeExtraFeeResidencyScope(a.residencyScope) === normalizeExtraFeeResidencyScope(b.residencyScope)
  );
}

/**
 * Legacy imports sometimes added installment-named rows while a lump base row still exists.
 * Omit installment duplicates when a non-installment row with the same base name exists in the same scope.
 */
function isLegacyInstallmentDuplicate(ef: ExtraFeeRow, allSchoolExtras: ExtraFeeRow[]): boolean {
  if (!isInstallmentFeeName(ef.name)) return false;
  const baseNorm = normName(baseNameFromInstallmentFee(ef.name ?? ""));
  if (!baseNorm) return false;
  return allSchoolExtras.some(
    (other) =>
      other !== ef &&
      sameExtraScope(ef, other) &&
      !isInstallmentFeeName(other.name) &&
      normName(other.name) === baseNorm &&
      // When a full 1st+2nd pair exists the lump is the legacy row (see
      // isLegacyLumpWhenInstallmentPairExists), so the pair wins and is not a duplicate.
      !isLegacyLumpWhenInstallmentPairExists(other, allSchoolExtras)
  );
}

type ComponentRow = { name: string; amount: number };

/** DB client slice used for tuition totals (works with `prisma` or a `$transaction` callback client). */
export type TuitionDb = Pick<typeof prisma, "classFeeStructure" | "extraFee" | "class" | "student">;

/** Preloaded rows for bulk recalculate — same totals, far fewer queries. */
export type TuitionBulkCache = {
  extraFees: ExtraFeeRow[];
  baseByClassId: Map<string, number>;
  /** Class structure total without tuition-named components (for staff children). */
  nonTuitionBaseByClassId: Map<string, number>;
};

function baseFromStructureComponents(
  components: ComponentRow[] | null | undefined,
  excludeTuition = false
): number {
  return (components ?? []).reduce(
    (a, c) => a + (excludeTuition && isTuitionNamedExtraFee(c?.name) ? 0 : Number(c?.amount) || 0),
    0
  );
}

/** Full lump row when 1st + 2nd installment rows already exist for the same fee (same scope). */
function isLegacyLumpWhenInstallmentPairExists(
  ef: ExtraFeeRow,
  allSchoolExtras: ExtraFeeRow[]
): boolean {
  if (isInstallmentFeeName(ef.name)) return false;
  const baseNorm = normName(ef.name);
  if (!baseNorm) return false;
  let hasFirst = false;
  let hasSecond = false;
  for (const other of allSchoolExtras) {
    if (other === ef) continue;
    if (!sameExtraScope(ef, other)) continue;
    const idx = installmentIndexFromName(other.name);
    if (!idx) continue;
    if (normName(baseNameFromInstallmentFee(other.name ?? "")) !== baseNorm) continue;
    if (idx === 1) hasFirst = true;
    if (idx === 2) hasSecond = true;
  }
  return hasFirst && hasSecond;
}

function shouldOmitLegacySplitDuplicate(
  ef: ExtraFeeRow,
  allSchoolExtras: ExtraFeeRow[]
): boolean {
  return (
    isLegacyInstallmentDuplicate(ef, allSchoolExtras) ||
    isLegacyLumpWhenInstallmentPairExists(ef, allSchoolExtras)
  );
}

export function sumExtraFeesForStudent(
  extraFees: ExtraFeeRow[],
  opts: {
    classId: string | null;
    section: string | null;
    studentId: string | null;
    residencyType: string | null;
    isStaffChild?: boolean;
  }
): number {
  const convertedStudentIds = residencyConversionStudentIds(extraFees);
  let extraTotal = 0;
  for (const ef of extraFees) {
    const applies =
      ef.targetType === "SCHOOL" ||
      (ef.targetType === "CLASS" && ef.targetClassId === opts.classId) ||
      (ef.targetType === "SECTION" &&
        ef.targetClassId === opts.classId &&
        ef.targetSection === opts.section) ||
      (ef.targetType === "STUDENT" &&
        opts.studentId &&
        ef.targetStudentId === opts.studentId);
    if (!applies) continue;
    if (!includeExtraFeeOnStudentBill(ef, opts.residencyType, opts.studentId, convertedStudentIds))
      continue;
    if (shouldOmitLegacySplitDuplicate(ef, extraFees)) continue;
    if (isTuitionExemptStudent(opts) && isTuitionNamedExtraFee(ef.name)) continue;

    extraTotal += ef.amount;
  }
  return extraTotal;
}

/** For fee breakdown UI: drop legacy installment duplicates when a lump base row exists in the same scope. */
export function shouldOmitLegacySplitHostelMessExtraForBreakdown<
  T extends {
    name: string;
    amount: number;
    targetType: string;
    targetClassId: string | null;
    targetSection: string | null;
    targetStudentId: string | null;
    residencyScope: string | null;
  }
>(
  ef: T,
  allSchoolExtras: T[],
  _opts: { classId: string | null; residencyType: string | null }
): boolean {
  return shouldOmitLegacySplitDuplicate(ef as ExtraFeeRow, allSchoolExtras as ExtraFeeRow[]);
}

export async function sumClassBaseTuition(
  db: TuitionDb,
  classId: string | null,
  excludeTuition = false
): Promise<number> {
  if (!classId) return 0;
  const structure = await db.classFeeStructure.findUnique({
    where: { classId },
    select: { components: true },
  });
  const direct = baseFromStructureComponents(structure?.components as ComponentRow[] | null, excludeTuition);
  // Without tuition a class may legitimately have no other components, so only fall back to a sibling
  // class when this class has no structure row at all.
  if (direct > 0 || (excludeTuition && structure)) return direct;

  /** Same class name, different section (e.g. LKG-A borrows from UKG or CLASS 8-B from 8-A). */
  const cls = await db.class.findUnique({
    where: { id: classId },
    select: { name: true, schoolId: true },
  });
  if (!cls) return 0;

  const nameKey = cls.name.trim().toLowerCase().replace(/\s+/g, " ");
  const siblings = await db.class.findMany({
    where: { schoolId: cls.schoolId, id: { not: classId } },
    select: { id: true, name: true },
  });
  const siblingIds = siblings
    .filter((s) => s.name.trim().toLowerCase().replace(/\s+/g, " ") === nameKey)
    .map((s) => s.id);
  if (siblingIds.length === 0) return 0;

  const donor = await db.classFeeStructure.findFirst({
    where: { classId: { in: siblingIds } },
    select: { components: true },
  });
  return baseFromStructureComponents(donor?.components as ComponentRow[] | null, excludeTuition);
}

/** One query for all class bases — used by bulk fee recalculate only. */
export async function buildTuitionBulkCache(
  db: TuitionDb,
  schoolId: string,
  classIds: ReadonlyArray<string | null | undefined>
): Promise<TuitionBulkCache> {
  const extraFees = await db.extraFee.findMany({
    where: { schoolId },
    select: {
      name: true,
      amount: true,
      targetType: true,
      targetClassId: true,
      targetSection: true,
      targetStudentId: true,
      residencyScope: true,
      residencyConversion: true,
    },
  });

  const uniqueClassIds = [...new Set(classIds.filter((id): id is string => Boolean(id)))];
  const baseByClassId = new Map<string, number>();
  const nonTuitionBaseByClassId = new Map<string, number>();
  if (uniqueClassIds.length > 0) {
    const structures = await db.classFeeStructure.findMany({
      where: { classId: { in: uniqueClassIds } },
      select: { classId: true, components: true },
    });
    const componentsByClassId = new Map<string, ComponentRow[]>();
    for (const row of structures) {
      componentsByClassId.set(
        row.classId,
        (row.components as ComponentRow[] | null) ?? []
      );
    }
    const classMeta = await db.class.findMany({
      where: { id: { in: uniqueClassIds } },
      select: { id: true, name: true, section: true },
    });
    const { fillMissingClassFeeStructuresFromSiblings } = await import(
      "@/lib/fees/feeDueReportCompute"
    );
    fillMissingClassFeeStructuresFromSiblings(componentsByClassId, classMeta);
    for (const [classId, comps] of componentsByClassId) {
      baseByClassId.set(classId, baseFromStructureComponents(comps));
      nonTuitionBaseByClassId.set(classId, baseFromStructureComponents(comps, true));
    }
  }

  return { extraFees, baseByClassId, nonTuitionBaseByClassId };
}

/**
 * Tuition total (before discount) from global class fee structure plus applicable extra fees.
 * Matches the rules used when saving a class fee structure in `/api/fees/structure`.
 */
export async function computeStudentTuitionParts(
  db: TuitionDb,
  args: {
    schoolId: string;
    classId: string | null;
    section: string | null;
    studentId: string | null;
    residencyType: string | null;
    /** Staff child (no tuition). When omitted it is read from the student row. */
    isStaffChild?: boolean;
  },
  cache?: TuitionBulkCache
): Promise<{ base: number; extrasTotal: number; totalFee: number }> {
  let isStaffChild = args.isStaffChild;
  if (isStaffChild === undefined) {
    isStaffChild = args.studentId
      ? Boolean(
          (await db.student.findUnique({ where: { id: args.studentId }, select: { isStaffChild: true } }))
            ?.isStaffChild
        )
      : false;
  }
  let base = 0;
  if (args.classId) {
    if (
      isStaffChildStudent({ residencyType: args.residencyType, isStaffChild }) &&
      !isStudentRte(args.residencyType)
    ) {
      base =
        cache?.nonTuitionBaseByClassId.get(args.classId) ??
        (await sumClassBaseTuition(db, args.classId, true));
    } else if (cache?.baseByClassId.has(args.classId)) {
      base = cache.baseByClassId.get(args.classId) ?? 0;
    } else {
      base = await sumClassBaseTuition(db, args.classId);
      cache?.baseByClassId.set(args.classId, base);
    }
  }
  if (isStudentRte(args.residencyType)) base = 0;

  const extraFees =
    cache?.extraFees ??
    (await db.extraFee.findMany({
      where: { schoolId: args.schoolId },
      select: {
        name: true,
        amount: true,
        targetType: true,
        targetClassId: true,
        targetSection: true,
        targetStudentId: true,
        residencyScope: true,
        residencyConversion: true,
      },
    }));

  const extrasTotal = sumExtraFeesForStudent(extraFees, { ...args, isStaffChild });
  return { base, extrasTotal, totalFee: base + extrasTotal };
}

/** In-memory tuition parts when {@link TuitionBulkCache} is already loaded (bulk recalculate). */
export function computeStudentTuitionPartsSync(
  args: {
    classId: string | null;
    section: string | null;
    studentId: string | null;
    residencyType: string | null;
    isStaffChild?: boolean;
  },
  cache: TuitionBulkCache
): { base: number; extrasTotal: number; totalFee: number } {
  let base = args.classId
    ? ((isStaffChildStudent(args) ? cache.nonTuitionBaseByClassId : cache.baseByClassId).get(args.classId) ?? 0)
    : 0;
  if (isStudentRte(args.residencyType)) base = 0;
  const extrasTotal = sumExtraFeesForStudent(cache.extraFees, args);
  return { base, extrasTotal, totalFee: base + extrasTotal };
}

export type StudentFeeRecalcPayload = {
  studentId: string;
  totalFee: number;
  discountPercent: number;
  finalFee: number;
  amountPaid: number;
  remainingFee: number;
};

/** Same numbers as {@link upsertStudentFeeFromStructure}, without a DB round-trip. */
export function buildStudentFeeRecalcPayload(
  student: {
    id: string;
    classId: string | null;
    section: string | null;
    residencyType: string | null;
    isStaffChild?: boolean;
    discountPercent: number;
    amountPaid: number;
    /** Stored copy before this recalculation; lets a per-head rupee discount survive it. */
    existing?: StoredDiscountState | null;
  },
  cache: TuitionBulkCache
): StudentFeeRecalcPayload {
  const parts = computeStudentTuitionPartsSync(
    {
      classId: student.classId,
      section: student.section,
      studentId: student.id,
      residencyType: student.residencyType,
      isStaffChild: student.isStaffChild,
    },
    cache
  );
  const discountPercent = student.discountPercent;
  // Whole rupees, like the UI and reconcileStudentFeeIntegrity: a stored 114677.570093458 would
  // otherwise be flagged by every reconcile and shown differently on different screens.
  const finalFee = storedFinalFee(parts, discountPercent, student.existing);
  const amountPaid = student.amountPaid;
  return {
    studentId: student.id,
    totalFee: roundRupee(parts.totalFee),
    discountPercent,
    finalFee,
    amountPaid,
    remainingFee: Math.max(0, roundRupee(finalFee - amountPaid)),
  };
}

export async function computeStudentTuitionTotalFee(
  db: TuitionDb,
  args: {
    schoolId: string;
    classId: string | null;
    section: string | null;
    studentId: string | null;
    residencyType: string | null;
    isStaffChild?: boolean;
  }
): Promise<number> {
  const p = await computeStudentTuitionParts(db, args);
  return p.totalFee;
}

/** Multiplier applied to class fee structure only (student discount %). */
export function structureMultiplierAfterDiscount(discountPercent: number): number {
  return 1 - Math.min(100, Math.max(0, discountPercent || 0)) / 100;
}

/**
 * Amount the student must pay: discounted class structure + extra fees at full face value
 * (extras are not reduced by the student discount %).
 */
export function finalFeeFromStructureAndExtras(
  structurePreDiscountTotal: number,
  extraFeesTotal: number,
  discountPercent: number
): number {
  return structurePreDiscountTotal * structureMultiplierAfterDiscount(discountPercent) + extraFeesTotal;
}

const OVERALL_DISCOUNT_KEY = "__DISCOUNT_OVERALL__";

export type StoredDiscountState = {
  totalFee: number;
  finalFee: number;
  discountFeeHeadKey?: string | null;
};

/**
 * Rupees already discounted on one specific fee head, read from the stored copy (gross minus final), or
 * null when the student has no per-head discount. A per-head discount is a rupee amount against one head
 * (for example 2,000 off Tuition), not a percent of the whole structure, so a recalculation that only
 * knows the percent would silently replace it with percent-of-everything.
 */
export function perHeadDiscountRupee(existing: StoredDiscountState | null | undefined): number | null {
  if (!existing) return null;
  const key = existing.discountFeeHeadKey?.trim();
  if (!key || key === OVERALL_DISCOUNT_KEY) return null;
  const rupee = roundRupee(existing.totalFee - existing.finalFee);
  return rupee > 0 ? rupee : null;
}

/**
 * Stored final fee after the fee structure or extra fees change, in whole rupees. Keeps a per-head rupee
 * discount as it was; otherwise discounts the structure by the student's percent (extras are never
 * discounted by the percent).
 */
export function storedFinalFee(
  parts: { base: number; extrasTotal: number },
  discountPercent: number,
  existing?: StoredDiscountState | null
): number {
  const rupee = perHeadDiscountRupee(existing);
  if (rupee !== null) return Math.max(0, roundRupee(parts.base + parts.extrasTotal - rupee));
  return roundRupee(finalFeeFromStructureAndExtras(parts.base, parts.extrasTotal, discountPercent));
}

/** @deprecated Prefer {@link finalFeeFromStructureAndExtras} when extras exist; kept for all-or-nothing discount on one lump. */
export function finalFeeFromTotalAndDiscount(totalFee: number, discountPercent: number): number {
  return finalFeeFromStructureAndExtras(totalFee, 0, discountPercent);
}

type FeeWriteDb = Pick<typeof prisma, "classFeeStructure" | "extraFee" | "studentFee" | "student" | "class">;

export async function upsertStudentFeeFromStructure(
  db: FeeWriteDb,
  params: {
    schoolId: string;
    studentId: string;
    classId: string | null;
    section: string | null;
    discountPercent: number;
    amountPaid: number;
    /** Skip per-student Student lookup when bulk recalculating. */
    residencyType?: string | null;
    isStaffChild?: boolean;
  },
  cache?: TuitionBulkCache
) {
  let residencyType = params.residencyType ?? null;
  let isStaffChild = params.isStaffChild;
  if (residencyType == null || isStaffChild === undefined) {
    const studentRow = await db.student.findUnique({
      where: { id: params.studentId },
      select: { residencyType: true, isStaffChild: true },
    });
    residencyType = residencyType ?? studentRow?.residencyType ?? "Day Scholar";
    isStaffChild = isStaffChild ?? Boolean(studentRow?.isStaffChild);
  }

  const parts = await computeStudentTuitionParts(
    db,
    {
      schoolId: params.schoolId,
      classId: params.classId,
      section: params.section,
      studentId: params.studentId,
      residencyType,
      isStaffChild,
    },
    cache
  );
  // Whole rupees, matching buildStudentFeeRecalcPayload and reconcileStudentFeeIntegrity.
  const totalFee = roundRupee(parts.totalFee);
  const existing = await db.studentFee.findUnique({
    where: { studentId: params.studentId },
    select: { totalFee: true, finalFee: true, discountFeeHeadKey: true },
  });
  const finalFee = storedFinalFee(parts, params.discountPercent, existing);
  const remainingFee = Math.max(0, roundRupee(finalFee - params.amountPaid));

  await db.studentFee.upsert({
    where: { studentId: params.studentId },
    create: {
      studentId: params.studentId,
      totalFee,
      discountPercent: params.discountPercent,
      finalFee,
      amountPaid: params.amountPaid,
      remainingFee,
    },
    update: {
      totalFee,
      discountPercent: params.discountPercent,
      finalFee,
      remainingFee,
    },
  });
}
