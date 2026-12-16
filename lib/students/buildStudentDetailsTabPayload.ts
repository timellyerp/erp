import { tenantDb as prisma } from "@/lib/db/tenantContext";
import { getSchoolFeeDataVersion } from "@/lib/fees/feeDataVersion";
import {
  computeAdminStudentFeeBreakdown,
  type AdminStudentFeeBreakdownResult,
} from "@/lib/fees/computeAdminStudentFeeBreakdown";
import {
  getStudentDetailsCoreCached,
  setStudentDetailsCoreCached,
} from "@/lib/students/studentDetailsCoreCache";
import {
  buildFeeHeadAmountsByPaymentId,
  dominantFeeHead,
  feeHeadLinesFromMap,
} from "@/lib/fees/paymentFeeHeadLines";
import { resolveStudentDisplayClass } from "@/lib/students/resolveStudentDisplayClass";
import { resolveStudentDisplayName } from "@/lib/students/resolveStudentDisplayName";
import { ageFromDob, formatDobYmd } from "@/lib/dobCalendar";
import {
  admissionApplicationPaymentsFromSnapshot,
  loadStudentAdmissionApplicationPayments,
  mergeStudentProfilePayments,
  resolveStudentAdmissionApplicationFees,
} from "@/lib/admission/studentAdmissionApplicationPayments";

export type StudentDetailsTabPayload = {
  student: {
    id: string;
    name: string;
    schoolName: string;
    admissionNumber: string;
    email: string;
    photoUrl: string | null;
    rollNo: string;
    penNumber: string;
    apaarId: string;
    dob: string;
    age: number | null;
    address: string;
    phone: string;
    fatherName: string;
    motherName: string;
    gender: string;
    fatherOccupation: string;
    motherOccupation: string;
    fatherPhone: string;
    motherPhone: string;
    previousSchool: string;
    aadhaarNo: string;
    officeAddress: string;
    parentAadharNo: string;
    parentWhatsapp: string;
    bankAccountNo: string;
    houseNo: string;
    street: string;
    city: string;
    town: string;
    state: string;
    pinCode: string;
    nationality: string;
    languagesAtHome: string;
    caste: string;
    religion: string;
    emergencyFatherNo: string;
    emergencyMotherNo: string;
    emergencyGuardianNo: string;
    parentEmail: string;
    residencyType: string;
    isStaffChild: boolean;
    applicationFee: number | null;
    admissionFee: number | null;
    createdAt: string;
    status: string;
    class: {
      id: string;
      name: string;
      section: string | null;
      displayName: string;
    } | null;
  };
  fee: {
    baseTotalFee: number;
    discountPercent: number;
    discountFixedAmount: number | null;
    totalFee: number;
    amountPaid: number;
    remainingFee: number;
    tuitionPaid?: number;
    moneyForStudent: number | null;
    discountFeeHeadKey: string | null;
    discountFeeHeadLabel: string | null;
    discountRemarks: string | null;
    discountApprovals?: Array<{
      id: string;
      status: "PENDING" | "APPROVED" | "REJECTED";
      discountFixedAmount: number | null;
      discountFeeHeadKey: string | null;
      discountFeeHeadLabel: string | null;
      discountRemarks: string | null;
      createdAt: string;
    }>;
  } | null;
  payments: Array<{
    id: string;
    amount: number;
    status: string;
    method: string;
    createdAt: string;
    transactionId: string | null;
    feeTypeName?: string;
    feeTypeAmount?: number;
    feeAllocations?: Array<{ name: string; amount: number }>;
  }>;
  attendanceTrends: Array<{ month: string; present: number; total: number; pct: number }>;
  academicPerformance: Array<{ subject: string; score: number }>;
  certificates: Array<{
    id: string;
    title: string;
    issuedDate: string;
    issuedBy: string | null;
    certificateUrl: string | null;
  }>;
};

async function loadPaymentsWithFeeTypes(
  studentId: string,
  options?: { includeAdmissionApplicationPayments?: boolean }
) {
  const payments = await prisma.payment.findMany({
    where: { studentId },
    orderBy: { createdAt: "desc" },
    take: 500,
    select: {
      id: true,
      amount: true,
      status: true,
      gateway: true,
      createdAt: true,
      transactionId: true,
      collectedByUserId: true,
      collectedByName: true,
    },
  });

  const paymentIds = payments.map((p) => p.id);

  let tuitionPaidFromAllocations = 0;
  let feeHeadAmountsByPaymentId = new Map<string, Map<string, number>>();

  if (paymentIds.length > 0) {
    const allAllocations = await prisma.paymentFeeAllocation.findMany({
    where: {
      paymentId: { in: paymentIds },
      allocationType: { in: ["PAYMENT", "REFUND"] },
    },
    select: {
      paymentId: true,
      allocationType: true,
      headType: true,
      componentIndex: true,
      componentName: true,
      extraFeeId: true,
      allocatedAmount: true,
    },
  });

  const paymentAllocationRows = allAllocations.filter((a) => a.allocationType === "PAYMENT");
  const refundAllocationRows = allAllocations.filter((a) => a.allocationType === "REFUND");

  const extraFeeIds = Array.from(
    new Set(
      paymentAllocationRows
        .filter((a) => a.headType === "EXTRA_FEE" && !!a.extraFeeId)
        .map((a) => a.extraFeeId as string)
    )
  );

  const extraFees =
    extraFeeIds.length > 0
      ? await prisma.extraFee.findMany({
          where: { id: { in: extraFeeIds } },
          select: { id: true, name: true },
        })
      : [];

  const extraFeeNameById = new Map(extraFees.map((ef) => [ef.id, ef.name]));
  feeHeadAmountsByPaymentId = buildFeeHeadAmountsByPaymentId(
    paymentAllocationRows,
    extraFeeNameById
  );

  tuitionPaidFromAllocations =
    paymentAllocationRows
      .filter((a) => a.headType === "BASE_COMPONENT" && a.componentIndex === -1)
      .reduce((s, a) => s + a.allocatedAmount, 0) -
    refundAllocationRows
      .filter((a) => a.headType === "BASE_COMPONENT" && a.componentIndex === -1)
      .reduce((s, a) => s + a.allocatedAmount, 0);
  }

  const admissionApplicationPayments = options?.includeAdmissionApplicationPayments
    ? await loadStudentAdmissionApplicationPayments(studentId)
    : [];

  const gatewayPayments = payments.map((p) => {
    const headMap = feeHeadAmountsByPaymentId.get(p.id);
    const feeAllocations = feeHeadLinesFromMap(headMap);
    const dominant = dominantFeeHead(headMap);
    return {
      id: p.id,
      amount: p.amount,
      status: p.status,
      method: p.gateway ?? "—",
      createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : String(p.createdAt),
      transactionId: p.transactionId ?? null,
      collectedByName: p.collectedByName ?? null,
      collectedByUserId: p.collectedByUserId ?? null,
      feeTypeName: dominant?.name,
      feeTypeAmount: dominant?.amount,
      feeAllocations: feeAllocations.length > 0 ? feeAllocations : undefined,
    };
  });

  return {
    payments: mergeStudentProfilePayments(gatewayPayments, admissionApplicationPayments),
    tuitionPaidFromAllocations,
  };
}

export type StudentDetailsTabExtras = Pick<
  StudentDetailsTabPayload,
  "payments" | "attendanceTrends" | "academicPerformance" | "certificates"
>;

const studentDetailsInclude = {
  user: { select: { id: true, name: true, email: true, photoUrl: true } },
  class: { select: { id: true, name: true, section: true } },
  school: { select: { name: true } },
  fee: {
    select: {
      totalFee: true,
      finalFee: true,
      discountPercent: true,
      amountPaid: true,
      remainingFee: true,
      discountFeeHeadKey: true,
      discountFeeHeadLabel: true,
      discountRemarks: true,
      discountApprovals: {
        orderBy: { createdAt: "desc" },
        take: 10,
        select: {
          id: true,
          status: true,
          discountFixedAmount: true,
          discountFeeHeadKey: true,
          discountFeeHeadLabel: true,
          discountRemarks: true,
          createdAt: true,
        },
      },
    },
  },
  application: {
    select: {
      id: true,
      firstName: true,
      middleName: true,
      lastName: true,
      parentEmail: true,
      officeAddress: true,
      parentAadharNo: true,
      parentWhatsapp: true,
      bankAccountNo: true,
      houseNo: true,
      street: true,
      city: true,
      town: true,
      state: true,
      pinCode: true,
      nationality: true,
      languagesAtHome: true,
      caste: true,
      religion: true,
      emergencyFatherNo: true,
      emergencyMotherNo: true,
      emergencyGuardianNo: true,
      applicationFee: true,
      admissionFee: true,
      applicationFeePaid: true,
      admissionFeePaid: true,
      applicationFeePaidAt: true,
      admissionFeePaidAt: true,
      applicationFeePaymentMode: true,
      applicationFeePaymentMethod: true,
      admissionFeePaymentMode: true,
      admissionFeePaymentMethod: true,
      class: { select: { id: true, name: true, section: true } },
    },
  },
} as const;

/** Fast path: profile + fee summary only (one student query, no payments/marks/attendance). */
export async function buildStudentDetailsShellPayload(
  studentId: string,
  schoolId: string | null,
  options?: { skipApplicationFallback?: boolean }
): Promise<StudentDetailsTabPayload | null> {
  const student = await prisma.student.findUnique({
    where: { id: studentId },
    include: studentDetailsInclude,
  });
  if (!student) return null;
  if (schoolId && student.schoolId !== schoolId) return null;

  let motherPhoneResolved = "";
  if (student.application?.emergencyMotherNo) {
    const motherPhoneRaw = String(student.application.emergencyMotherNo).trim();
    motherPhoneResolved =
      !motherPhoneRaw || motherPhoneRaw === "-" || motherPhoneRaw === "—" ? "" : motherPhoneRaw;
  } else if (!options?.skipApplicationFallback) {
    const fallbackApplication = await prisma.studentApplication.findUnique({
      where: { schoolId_aadharNo: { schoolId: student.schoolId, aadharNo: student.aadhaarNo } },
      select: { emergencyMotherNo: true },
    });
    const motherPhoneRaw = String(fallbackApplication?.emergencyMotherNo ?? "").trim();
    motherPhoneResolved =
      !motherPhoneRaw || motherPhoneRaw === "-" || motherPhoneRaw === "—" ? "" : motherPhoneRaw;
  }

  return mapStudentToTabPayload(student, motherPhoneResolved, student.fee?.amountPaid ?? 0, {
    payments: [],
    attendanceTrends: [],
    academicPerformance: [],
    certificates: [],
  });
}

/** After fee payment — payments list only (skips attendance/marks/certificates). */
export async function buildStudentDetailsPaymentsOnly(
  studentId: string,
  options?: { includeAdmissionApplicationPayments?: boolean }
): Promise<Pick<StudentDetailsTabExtras, "payments">> {
  const bundle = await loadPaymentsWithFeeTypes(studentId, options);
  return { payments: bundle.payments };
}

export async function buildStudentDetailsNonPaymentExtras(
  studentId: string
): Promise<Omit<StudentDetailsTabExtras, "payments">> {
  const [attendances, marks, certificates] = await Promise.all([
    prisma.attendance.findMany({
      where: { studentId },
      orderBy: { date: "desc" },
      take: 60,
    }),
    prisma.mark.findMany({
      where: { studentId },
      orderBy: { createdAt: "desc" },
      take: 80,
      select: { subject: true, marks: true, totalMarks: true, createdAt: true, examType: true },
    }),
    prisma.certificate.findMany({
      where: { studentId },
      orderBy: { issuedDate: "desc" },
      take: 30,
      select: {
        id: true,
        title: true,
        issuedDate: true,
        certificateUrl: true,
        issuedBy: { select: { name: true } },
      },
    }),
  ]);

  const attendanceByMonth = attendances.reduce(
    (acc, a) => {
      const key = a.date.toISOString().slice(0, 7);
      if (!acc[key]) acc[key] = { present: 0, total: 0 };
      acc[key].total += 1;
      if (a.status === "PRESENT" || a.status === "LATE") acc[key].present += 1;
      return acc;
    },
    {} as Record<string, { present: number; total: number }>
  );

  const attendanceTrends = Object.entries(attendanceByMonth)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-6)
    .map(([month, v]) => ({
      month,
      present: v.present,
      total: v.total,
      pct: v.total > 0 ? Math.round((v.present / v.total) * 100) : 0,
    }));

  const marksBySubject = marks.reduce(
    (acc, m) => {
      const key = m.subject;
      if (!acc[key]) acc[key] = { marks: 0, total: 0, count: 0 };
      acc[key].marks += m.marks;
      acc[key].total += m.totalMarks;
      acc[key].count += 1;
      return acc;
    },
    {} as Record<string, { marks: number; total: number; count: number }>
  );

  const academicPerformance = Object.entries(marksBySubject).map(([subject, v]) => ({
    subject,
    score: v.total > 0 ? Math.round((v.marks / v.total) * 100) : 0,
  }));

  return {
    attendanceTrends,
    academicPerformance,
    certificates: certificates.map((c) => ({
      id: c.id,
      title: c.title,
      issuedDate:
        c.issuedDate instanceof Date ? c.issuedDate.toISOString().slice(0, 10) : String(c.issuedDate),
      issuedBy: c.issuedBy?.name ?? null,
      certificateUrl: c.certificateUrl ?? null,
    })),
  };
}

/** Deferred load: payments, attendance, marks, certificates. */
export async function buildStudentDetailsTabExtras(
  studentId: string
): Promise<StudentDetailsTabExtras> {
  const [paymentsBundle, nonPaymentExtras] = await Promise.all([
    loadPaymentsWithFeeTypes(studentId, { includeAdmissionApplicationPayments: true }),
    buildStudentDetailsNonPaymentExtras(studentId),
  ]);

  return {
    payments: paymentsBundle.payments,
    ...nonPaymentExtras,
  };
}

type StudentDetailsCoreRow = NonNullable<
  Awaited<
    ReturnType<
      typeof prisma.student.findFirst<{
        include: typeof studentDetailsInclude;
      }>
    >
  >
>;

function mapStudentToTabPayload(
  student: StudentDetailsCoreRow,
  motherPhoneResolved: string,
  tuitionPaidFromAllocations: number,
  extras: StudentDetailsTabExtras
): StudentDetailsTabPayload {
  const age = ageFromDob(student.dob);

  const admissionApplicationPayments = admissionApplicationPaymentsFromSnapshot(student.application);

  return {
    student: {
      id: student.id,
      name: resolveStudentDisplayName(student),
      schoolName: student.school?.name ?? "",
      admissionNumber: student.admissionNumber,
      email: student.user?.email ?? "",
      photoUrl: student.user?.photoUrl ?? null,
      rollNo: student.rollNo ?? "",
      penNumber: (student as { penNumber?: string | null }).penNumber ?? "",
      apaarId: (student as { apaarId?: string | null }).apaarId ?? "",
      dob: formatDobYmd(student.dob),
      age,
      address: student.address ?? "",
      phone: student.phoneNo ?? "",
      fatherName: student.fatherName ?? "",
      motherName: student.motherName ?? "",
      gender: student.gender ?? "",
      fatherOccupation: student.occupation ?? "",
      motherOccupation: student.occupation ?? "",
      fatherPhone: student.phoneNo ?? "",
      motherPhone: motherPhoneResolved,
      previousSchool: student.previousSchool ?? "",
      aadhaarNo: student.aadhaarNo ?? "",
      officeAddress: student.application?.officeAddress ?? "",
      parentAadharNo: student.application?.parentAadharNo ?? "",
      parentWhatsapp: student.application?.parentWhatsapp ?? "",
      bankAccountNo: student.application?.bankAccountNo ?? "",
      houseNo: student.application?.houseNo ?? "",
      street: student.application?.street ?? "",
      city: student.application?.city ?? "",
      town: student.application?.town ?? "",
      state: student.application?.state ?? "",
      pinCode: student.application?.pinCode ?? "",
      nationality: student.application?.nationality ?? "Indian",
      languagesAtHome: student.application?.languagesAtHome ?? "",
      caste: student.application?.caste ?? "",
      religion: student.application?.religion ?? "",
      emergencyFatherNo: student.application?.emergencyFatherNo ?? "",
      emergencyMotherNo: student.application?.emergencyMotherNo ?? "",
      emergencyGuardianNo: student.application?.emergencyGuardianNo ?? "",
      parentEmail: student.application?.parentEmail ?? "",
      residencyType: student.residencyType ?? "Day Scholar",
      isStaffChild: Boolean(student.isStaffChild),
      ...resolveStudentAdmissionApplicationFees(student, student.application),
      createdAt: student.createdAt?.toISOString() ?? "",
      status: student.status ?? "Active",
      class: (() => {
        const resolved = resolveStudentDisplayClass(
          student.class,
          student.application?.class ?? null
        );
        const id = resolved?.id?.trim();
        const name = resolved?.name?.trim();
        if (!id || !name) return null;
        const section = resolved?.section ?? null;
        return {
          id,
          name,
          section,
          displayName: `${name}${section ? `-${section}` : ""}`,
        };
      })(),
    },
    fee: student.fee
      ? {
          baseTotalFee: student.fee.totalFee,
          discountPercent: student.fee.discountPercent,
          discountFixedAmount: Math.max(0, student.fee.totalFee - student.fee.finalFee),
          totalFee: student.fee.finalFee,
          amountPaid: student.fee.amountPaid,
          remainingFee: student.fee.remainingFee,
          tuitionPaid:
            tuitionPaidFromAllocations > 0.00001
              ? tuitionPaidFromAllocations
              : student.fee.amountPaid,
          moneyForStudent: (student.fee as { moneyForStudent?: number }).moneyForStudent ?? null,
          discountFeeHeadKey:
            (student.fee as { discountFeeHeadKey?: string | null }).discountFeeHeadKey ?? null,
          discountFeeHeadLabel:
            (student.fee as { discountFeeHeadLabel?: string | null }).discountFeeHeadLabel ?? null,
          discountRemarks: (student.fee as { discountRemarks?: string | null }).discountRemarks ?? null,
          discountApprovals:
            student.fee.discountApprovals?.map((approval) => ({
              id: approval.id,
              status: approval.status,
              discountFixedAmount: approval.discountFixedAmount,
              discountFeeHeadKey: approval.discountFeeHeadKey,
              discountFeeHeadLabel: approval.discountFeeHeadLabel,
              discountRemarks: approval.discountRemarks,
              createdAt:
                approval.createdAt instanceof Date
                  ? approval.createdAt.toISOString()
                  : String(approval.createdAt),
            })) ?? [],
        }
      : null,
    ...extras,
    payments: mergeStudentProfilePayments(extras.payments, admissionApplicationPayments),
  };
}

/**
 * One Student DB read → profile shell + fee breakdown (avoids duplicate ~5s findFirst on slow DBs).
 */
export async function buildStudentDetailsCoreBundle(
  studentId: string,
  schoolId: string | null,
  options?: { bypassCache?: boolean }
): Promise<{
  shell: StudentDetailsTabPayload;
  feeBreakdown: AdminStudentFeeBreakdownResult | null;
} | null> {
  const cacheKey = `${schoolId ?? "own"}:${studentId}:core`;
  // Read the school's fee-data version BEFORE the data it will stamp (see lib/fees/feeDataVersion.ts).
  const feeVersion = await getSchoolFeeDataVersion(schoolId);
  if (!options?.bypassCache) {
    const cached = getStudentDetailsCoreCached(cacheKey, feeVersion);
    if (cached) return cached;
  }

  const student = await prisma.student.findUnique({
    where: { id: studentId },
    include: studentDetailsInclude,
  });
  if (!student) return null;
  if (schoolId && student.schoolId !== schoolId) return null;

  const fallbackApplication =
    student.application ??
    (await prisma.studentApplication.findUnique({
      where: { schoolId_aadharNo: { schoolId: student.schoolId, aadharNo: student.aadhaarNo } },
      select: { emergencyMotherNo: true },
    }));

  const motherPhoneRaw = String(fallbackApplication?.emergencyMotherNo ?? "").trim();
  const motherPhoneResolved =
    !motherPhoneRaw || motherPhoneRaw === "-" || motherPhoneRaw === "—" ? "" : motherPhoneRaw;

  const shell = mapStudentToTabPayload(student, motherPhoneResolved, 0, {
    payments: [],
    attendanceTrends: [],
    academicPerformance: [],
    certificates: [],
  });

  let feeBreakdown: AdminStudentFeeBreakdownResult | null = null;
  if (schoolId) {
    try {
      feeBreakdown = await computeAdminStudentFeeBreakdown(schoolId, studentId, {
        student: {
          id: student.id,
          residencyType: student.residencyType,
          isStaffChild: student.isStaffChild,
          class: student.class,
        },
        migrateLumps: false,
        cleanupHostelMessDuplicates: false,
        reconcileTotals: false,
      });
    } catch {
      feeBreakdown = null;
    }
  }

  const syncedShell =
    feeBreakdown && shell.fee
      ? (() => {
          const grossFromHeads = feeBreakdown.dueHeads.reduce(
            (s, h) => s + (Number(h.grossAmount) || 0),
            0
          );
          const netFromHeads = feeBreakdown.totalAmount ?? feeBreakdown.finalFee;
          return {
            ...shell,
            fee: {
              ...shell.fee,
              baseTotalFee: Math.round(grossFromHeads),
              amountPaid: feeBreakdown.amountPaid,
              remainingFee: feeBreakdown.remainingFee,
              totalFee: netFromHeads ?? shell.fee.totalFee,
            },
          };
        })()
      : shell;

  const value = { shell: syncedShell, feeBreakdown };
  setStudentDetailsCoreCached(cacheKey, value, feeVersion);
  return value;
}

/** Tab payload for student profile (payments, attendance, marks, certificates). */
export async function buildStudentDetailsTabPayload(
  studentId: string,
  schoolId: string | null
): Promise<StudentDetailsTabPayload | null> {
  const shell = await buildStudentDetailsShellPayload(studentId, schoolId);
  if (!shell) return null;
  const extras = await buildStudentDetailsTabExtras(studentId);
  return { ...shell, ...extras };
}
