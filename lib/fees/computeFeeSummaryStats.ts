import { tenantDb as prisma } from "@/lib/db/tenantContext";
import { FEE_ALLOCATION_PAYMENT_STATUSES } from "@/lib/fees/feePaymentStatuses";
import {
  buildFeeDueReportPayload,
  fillMissingClassFeeStructuresFromSiblings,
  type ExtraFeeLite,
  type StudentFeeDueInput,
} from "@/lib/fees/feeDueReportCompute";
import { roundRupee } from "@/lib/formatRupee";
import { activeStudentWhere } from "@/lib/students/studentStatus";

export type CurrentPreviousFeeSummaryStats = {
  totalStudents: number;
  totalFee: number;
  totalCollected: number;
  totalDue: number;
  totalDiscount: number;
  previousYearTotalFee: number;
  previousYearCollected: number;
  previousYearDue: number;
  /**
   * Rupees paid against a fee head the student does not owe under the current rules (a fee removed, a
   * residency change, a payment above a head's due). Counted in the stored paid amount but not placed on
   * any head, so Total collected plus this is what was actually received.
   */
  unplacedPayments: number;
  unplacedStudents: number;
  pending: number;
  paid: number;
};

export async function computeCurrentAndPreviousFeeStats(
  schoolId: string
): Promise<CurrentPreviousFeeSummaryStats> {
  return (await loadFeeSummaryRows(schoolId)).stats;
}

/** The per-student rows behind the Summary cards, plus the cards. Used by the stats and by diagnostics. */
export async function loadFeeSummaryRows(schoolId: string): Promise<{
  stats: CurrentPreviousFeeSummaryStats;
  rows: ReturnType<typeof buildFeeDueReportPayload>["rows"];
  groups: ReturnType<typeof buildFeeDueReportPayload>["groups"];
  netPaidByStudentHead: Map<string, number>;
}> {
  const [fees, structuresRaw, extraFeesRaw, classesMeta] = await Promise.all([
    prisma.studentFee.findMany({
      where: { student: { schoolId, ...activeStudentWhere } },
      include: {
        student: {
          select: {
            id: true,
            admissionNumber: true,
            fatherName: true,
            phoneNo: true,
            residencyType: true,
            isStaffChild: true,
            class: { select: { id: true, name: true, section: true } },
            user: { select: { name: true } },
          },
        },
      },
    }),
    prisma.classFeeStructure.findMany({
      where: { schoolId },
      select: { classId: true, components: true },
    }),
    prisma.extraFee.findMany({
      where: { schoolId },
      select: {
        id: true,
        name: true,
        amount: true,
        targetType: true,
        targetClassId: true,
        targetSection: true,
        targetStudentId: true,
        residencyScope: true,
        residencyConversion: true,
      },
    }),
    prisma.class.findMany({
      where: { schoolId },
      select: { id: true, name: true, section: true },
    }),
  ]);

  const studentIds = fees.map((f) => f.studentId);
  const [paymentAllocs, refundAllocs] =
    studentIds.length === 0
      ? [[], []]
      : await Promise.all([
          prisma.paymentFeeAllocation.findMany({
            where: {
              studentId: { in: studentIds },
              allocationType: "PAYMENT",
              payment: { status: { in: [...FEE_ALLOCATION_PAYMENT_STATUSES] } },
            },
            select: {
              studentId: true,
              headType: true,
              componentIndex: true,
              extraFeeId: true,
              allocatedAmount: true,
            },
          }),
          prisma.paymentFeeAllocation.findMany({
            where: {
              studentId: { in: studentIds },
              allocationType: "REFUND",
              payment: { status: { in: [...FEE_ALLOCATION_PAYMENT_STATUSES] } },
            },
            select: {
              studentId: true,
              headType: true,
              componentIndex: true,
              extraFeeId: true,
              allocatedAmount: true,
            },
          }),
        ]);

  const netPaidByStudentHead = new Map<string, number>();
  const addNet = (studentId: string, headKey: string, delta: number) => {
    const key = `${studentId}|${headKey}`;
    netPaidByStudentHead.set(key, (netPaidByStudentHead.get(key) ?? 0) + delta);
  };

  for (const a of paymentAllocs) {
    if (a.headType === "BASE_COMPONENT") {
      if (typeof a.componentIndex !== "number") continue;
      addNet(a.studentId, `BASE:${a.componentIndex}`, a.allocatedAmount);
    } else if (a.headType === "EXTRA_FEE" && a.extraFeeId) {
      addNet(a.studentId, `EXTRA:${a.extraFeeId}`, a.allocatedAmount);
    }
  }
  for (const a of refundAllocs) {
    if (a.headType === "BASE_COMPONENT") {
      if (typeof a.componentIndex !== "number") continue;
      addNet(a.studentId, `BASE:${a.componentIndex}`, -a.allocatedAmount);
    } else if (a.headType === "EXTRA_FEE" && a.extraFeeId) {
      addNet(a.studentId, `EXTRA:${a.extraFeeId}`, -a.allocatedAmount);
    }
  }

  const componentsByClassId = new Map<string, Array<{ name: string; amount: number }>>();
  for (const s of structuresRaw) {
    const comps = (Array.isArray(s.components) ? (s.components as unknown[]) : []).map((c) => ({
      name: String((c as { name?: string })?.name ?? "Component"),
      amount: Number((c as { amount?: number })?.amount) || 0,
    }));
    componentsByClassId.set(s.classId, comps);
  }
  fillMissingClassFeeStructuresFromSiblings(componentsByClassId, classesMeta);

  const extraFees: ExtraFeeLite[] = extraFeesRaw.map((e) => ({
    id: e.id,
    name: e.name,
    amount: e.amount,
    targetType: e.targetType,
    targetClassId: e.targetClassId,
    targetSection: e.targetSection,
    targetStudentId: e.targetStudentId,
    residencyScope: e.residencyScope,
    residencyConversion: e.residencyConversion,
  }));

  const students: StudentFeeDueInput[] = fees.map((f) => {
    const cls = f.student.class;
    return {
      studentId: f.student.id,
      classId: cls?.id ?? null,
      section: cls?.section ?? null,
      classDisplay: cls ? `${cls.name}${cls.section ? ` - ${cls.section}` : ""}`.trim() : "-",
      totalFee: f.totalFee,
      finalFee: f.finalFee,
      amountPaid: f.amountPaid,
      remainingFee: f.remainingFee,
      discountPercent: f.discountPercent,
      discountFeeHeadKey: f.discountFeeHeadKey,
      discountFeeHeadLabel: f.discountFeeHeadLabel,
      name: f.student.user?.name ?? null,
      admissionNo: f.student.admissionNumber,
      parent: f.student.fatherName?.trim() || "-",
      mobile: f.student.phoneNo?.trim() || "-",
      category: f.student.residencyType,
      isStaffChild: f.student.isStaffChild,
    };
  });

  const payload = buildFeeDueReportPayload({
    schoolName: null,
    extraFees,
    students,
    netPaidByStudentHead,
    componentsByClassId,
    includeSchoolWideExtras: true,
    extraFeesById: new Map(extraFees.map((e) => [e.id, { id: e.id, name: e.name }])),
  });

  const totalFee = roundRupee(payload.rows.reduce((sum, row) => sum + row.totalFee, 0));
  const totalDiscount = roundRupee(payload.rows.reduce((sum, row) => sum + row.totalDiscount, 0));
  const totalCollected = roundRupee(payload.rows.reduce((sum, row) => sum + row.feesPaid, 0));
  const totalDue = roundRupee(payload.rows.reduce((sum, row) => sum + row.feesDue, 0));
  // Per student: what the payments say was paid (net of refunds) minus what landed on a fee head.
  const allocatedByStudent = new Map<string, number>();
  for (const [key, v] of netPaidByStudentHead) {
    const sid = key.slice(0, key.indexOf("|"));
    allocatedByStudent.set(sid, (allocatedByStudent.get(sid) ?? 0) + v);
  }
  let unplacedPayments = 0;
  let unplacedStudents = 0;
  for (const row of payload.rows) {
    const counted = (row.feesPaid ?? 0) + (row.previousYearFeesPaid ?? 0);
    const unplaced = (allocatedByStudent.get(row.studentId) ?? 0) - counted;
    if (unplaced > 1) {
      unplacedPayments += unplaced;
      unplacedStudents += 1;
    }
  }
  const previousYearTotalFee = roundRupee(
    payload.rows.reduce((sum, row) => sum + (row.previousYearTotalFee ?? 0), 0)
  );
  const previousYearCollected = roundRupee(
    payload.rows.reduce((sum, row) => sum + (row.previousYearFeesPaid ?? 0), 0)
  );
  const previousYearDue = roundRupee(
    payload.rows.reduce((sum, row) => sum + (row.previousYearFeesDue ?? 0), 0)
  );

  return {
    rows: payload.rows,
    groups: payload.groups,
    netPaidByStudentHead,
    stats: {
      totalStudents: payload.rows.length,
      totalFee,
      totalCollected,
      totalDue,
      totalDiscount,
      previousYearTotalFee,
      previousYearCollected,
      previousYearDue,
      unplacedPayments: roundRupee(unplacedPayments),
      unplacedStudents,
      pending: payload.rows.filter((row) => row.feesDue > 0.01).length,
      paid: payload.rows.filter((row) => row.feesDue <= 0.01).length,
    },
  };
}
