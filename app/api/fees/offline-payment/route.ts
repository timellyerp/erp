import { NextResponse, after } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth/authOptions";
import { tenantDb as prisma, runInTenantScope } from "@/lib/db/tenantContext";
import { FEE_ALLOCATION_PAYMENT_STATUSES } from "@/lib/fees/feePaymentStatuses";
import { redistributeBaseMinusOneAllocations } from "@/lib/fees/redistributeBaseMinusOneAllocations";
import { isPreviousYearFeeHeadName } from "@/lib/fees/feeYearClassification";
import { normalizeFeeAllocationKey } from "@/lib/fees/feeAllocationKeys";
import { rollupOrphanExtraFeeAllocations } from "@/lib/fees/rollupOrphanExtraFeeAllocations";
import { invalidateStudentFeeReadCaches } from "@/lib/fees/studentFeeReadCache";
import { FEE_MUTATION_TX } from "@/lib/fees/prismaFeeMutationTx";
import { loadExtraFeesForStudentScope } from "@/lib/fees/loadExtraFeesForStudentScope";
import { discountedSnapshotDueForHead, studentFeeDiscountFromRecord } from "@/lib/fees/studentFeeHeadDiscount";
import {
  conversionDueCredit,
  includeExtraFeeOnStudentBill,
  residencyConversionStudentIds,
} from "@/lib/fees/residencyConversion";
import {
  isStaffChildStudent,
  isStudentRte,
  isTuitionExemptStudent,
  isTuitionNamedExtraFee,
} from "@/lib/students/studentRte";
import { canonicalizeGatewayForStorage } from "@/lib/fees/feePaymentGateway";
import {
  findExistingOfflinePaymentByRef,
  findExistingPaymentByClientRequestId,
  resolveOfflinePaymentTransactionId,
} from "@/lib/fees/offlinePaymentIdempotency";
import {
  planSameRefPayment,
  type ExistingPaymentAllocation,
} from "@/lib/fees/offlinePaymentSameRef";
import {
  labelForPaymentAllocation,
} from "@/lib/fees/paymentFeeHeadLines";
import { resolveFeesSchoolId } from "@/lib/fees/resolveFeesSchoolId";
import { resolveOfflinePaymentCollectorFromSession } from "@/lib/fees/offlinePaymentCollector";
import {
  canUseFastOfflineFeePayment,
  recordFastOfflineFeePayment,
} from "@/lib/fees/recordFastOfflineFeePayment";
import { reconcileStudentFeeIntegrity } from "@/lib/fees/reconcileStudentFeeIntegrity";
import { roundRupee } from "@/lib/formatRupee";
import { paymentAuditSnapshot, recordPaymentAudit } from "@/lib/fees/paymentAudit";
import { logger } from "@/lib/logger";
import { toClientErrorMessage } from "@/lib/errors/errorInfo";
import { ensureReceiptNo } from "@/lib/fees/receiptNumber";

const selectedHeadSchema = z.union([
  z.object({
    headType: z.literal("BASE_COMPONENT"),
    componentIndex: z.number(),
    componentName: z.string().optional(),
  }),
  z.object({
    headType: z.literal("EXTRA_FEE"),
    extraFeeId: z.string(),
  }),
]);

const explicitAllocationSchema = z.object({
  key: z.string(),
  amount: z.union([z.number(), z.string()]),
  label: z.string().optional(),
});

const offlinePaymentBodySchema = z.object({
  studentId: z.string().min(1),
  amount: z.union([z.number(), z.string()]),
  paymentMode: z.string().nullable().optional().transform((v) => v ?? undefined),
  refNo: z.string().nullable().optional().transform((v) => v ?? undefined),
  transactionId: z.string().nullable().optional().transform((v) => v ?? undefined),
  paymentDate: z.string().nullable().optional().transform((v) => v ?? undefined),
  selectedHeads: z.array(selectedHeadSchema).optional(),
  explicitAllocations: z.array(explicitAllocationSchema).optional(),
  clientRequestId: z.string().nullable().optional().transform((v) => v ?? undefined),
});

export async function POST(req: Request) {
  const [session, body] = await Promise.all([
    getServerSession(authOptions),
    req.json().catch(() => null),
  ]);
  if (!session?.user) {
    return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
  }
  const canManageFees =
    session.user.role === "SCHOOLADMIN" ||
    session.user.role === "SUPERADMIN" ||
    session.user.role === "TEACHER";
  if (!canManageFees) {
    return NextResponse.json({ message: "Forbidden" }, { status: 403 });
  }

  try {
    const schoolId = session.user.schoolId ?? (await resolveFeesSchoolId(session));
    if (!schoolId) {
      return NextResponse.json({ message: "School not found in session" }, { status: 400 });
    }

    const collector = resolveOfflinePaymentCollectorFromSession(session);

    if (!body || typeof body !== "object") {
      return NextResponse.json({ message: "Invalid request body" }, { status: 400 });
    }

    const parsedBody = offlinePaymentBodySchema.safeParse(body);
    if (!parsedBody.success) {
      return NextResponse.json(
        { message: "Invalid request body", issues: parsedBody.error.issues.map((i) => i.message) },
        { status: 400 }
      );
    }

    const {
      studentId,
      amount: rawAmount,
      paymentMode,
      refNo,
      transactionId,
      paymentDate,
      selectedHeads: rawSelectedHeads,
      explicitAllocations: rawExplicitAllocations,
      clientRequestId: rawClientRequestId,
    } = parsedBody.data;

    const clientRequestId =
      typeof rawClientRequestId === "string" && rawClientRequestId.trim()
        ? rawClientRequestId.trim().slice(0, 128)
        : null;

    const amount = typeof rawAmount === "string" ? parseFloat(rawAmount) : rawAmount;
    if (!studentId || typeof amount !== "number" || isNaN(amount) || amount <= 0) {
      return NextResponse.json({ message: "studentId and amount (positive number) required" }, { status: 400 });
    }

    type SelectedHead =
      | { headType: "BASE_COMPONENT"; componentIndex: number; componentName?: string }
      | { headType: "EXTRA_FEE"; extraFeeId: string };

    const normalizedSelectedHeads: SelectedHead[] = Array.isArray(rawSelectedHeads)
      ? rawSelectedHeads
          .map((raw: unknown): SelectedHead | null => {
            if (!raw || typeof raw !== "object") return null;
            const h = raw as Record<string, unknown>;
            if (h.headType === "BASE_COMPONENT" && typeof h.componentIndex === "number") {
              return {
                headType: "BASE_COMPONENT",
                componentIndex: h.componentIndex,
                componentName: typeof h.componentName === "string" ? h.componentName : undefined,
              };
            }
            if (h.headType === "EXTRA_FEE" && typeof h.extraFeeId === "string") {
              return { headType: "EXTRA_FEE", extraFeeId: h.extraFeeId };
            }
            return null;
          })
          .filter((x): x is SelectedHead => x !== null)
      : [];

    const normalizedExplicitAllocations = (Array.isArray(rawExplicitAllocations)
      ? rawExplicitAllocations
          .map((raw: unknown) => {
            const a = (raw ?? {}) as Record<string, unknown>;
            const key = typeof a.key === "string" ? a.key.trim() : "";
            const allocAmount = Number(a.amount);
            const label = typeof a.label === "string" ? a.label.trim() : undefined;
            if (!key || !Number.isFinite(allocAmount) || allocAmount <= 0) return null;
            return { key, amount: allocAmount, label };
          })
          .filter((a) => a !== null)
      : []) as Array<{ key: string; amount: number; label?: string }>;

    if (canUseFastOfflineFeePayment(normalizedSelectedHeads, normalizedExplicitAllocations)) {
      try {
        const fastResult = await recordFastOfflineFeePayment({
          schoolId,
          studentId,
          amount,
          paymentMode,
          refNo,
          transactionId,
          paymentDate,
          selectedHeads: normalizedSelectedHeads,
          explicitAllocations: normalizedExplicitAllocations,
          clientRequestId,
          collectedByUserId: collector?.collectedByUserId,
          collectedByName: collector?.collectedByName,
          collectedByRole: session.user.role,
        });
        const message = fastResult.idempotent
          ? "Payment already recorded for this reference"
          : fastResult.appendedToExistingRef
            ? "Additional fee heads linked to the existing UTR / reference"
            : "Payment recorded successfully";
        return NextResponse.json(
          { ...fastResult, message },
          {
            status: fastResult.idempotent ? 200 : 201,
          }
        );
      } catch (fastErr: unknown) {
        const msg = fastErr instanceof Error ? fastErr.message : "Payment failed";
        const status = msg.includes("not found") ? 404 : 400;
        return NextResponse.json({ message: msg }, { status });
      }
    }

    const student = await prisma.student.findUnique({
      where: { id: studentId },
      include: { fee: true, class: true },
    });

    if (!student || student.schoolId !== schoolId) {
      return NextResponse.json({ message: "Student not found in your school" }, { status: 404 });
    }

    if (!student.fee) {
      return NextResponse.json({ message: "Fee record not found for this student" }, { status: 404 });
    }

    const fee = student.fee;

    const classId = student.class?.id ?? null;
    const classSection = student.class?.section ?? null;

    const [classFeeStructure, extraFeesRaw, groupedAllocations] = await Promise.all([
      classId
        ? prisma.classFeeStructure.findUnique({
            where: { classId },
            select: { components: true },
          })
        : Promise.resolve(null),
      loadExtraFeesForStudentScope(
        { schoolId, studentId: student.id, classId, classSection },
        { id: true, name: true, amount: true, targetType: true, targetStudentId: true, residencyScope: true, residencyConversion: true }
      ),
      prisma.paymentFeeAllocation.groupBy({
        by: ["allocationType", "headType", "componentIndex", "extraFeeId"],
        where: {
          studentId: student.id,
          allocationType: { in: ["PAYMENT", "REFUND"] },
          payment: { status: { in: [...FEE_ALLOCATION_PAYMENT_STATUSES] } },
        },
        _sum: { allocatedAmount: true },
      }),
    ]);

    const baseComponents =
      ((classFeeStructure?.components as Array<{ name: string; amount: number }> | null) ?? []).map(
        (c) => ({
          name: c.name,
          amount: Number(c.amount) || 0,
        })
      );

    const discount = studentFeeDiscountFromRecord(
      {
        discountPercent: fee.discountPercent,
        totalFee: fee.totalFee,
        finalFee: fee.finalFee,
        discountFeeHeadKey: (fee as { discountFeeHeadKey?: string | null }).discountFeeHeadKey,
        discountFeeHeadLabel: (fee as { discountFeeHeadLabel?: string | null }).discountFeeHeadLabel,
      },
      baseComponents
    );

    const residency = student.residencyType ?? "Day Scholar";
    const rte = isStudentRte(residency);
    const staffChild = isStaffChildStudent({ residencyType: residency, isStaffChild: student.isStaffChild });
    const tuitionExempt = isTuitionExemptStudent({ residencyType: residency, isStaffChild: staffChild });
    const convertedStudentIds = residencyConversionStudentIds(extraFeesRaw);
    const extraFees = extraFeesRaw
      .filter((ef) => includeExtraFeeOnStudentBill(ef, residency, student.id, convertedStudentIds))
      .filter((ef) => !(tuitionExempt && isTuitionNamedExtraFee(ef.name)));

    type Head =
      | { key: string; headType: "BASE_COMPONENT"; componentIndex: number; componentName: string; snapshotDue: number }
      | { key: string; headType: "EXTRA_FEE"; extraFeeId: string; extraFeeName: string; snapshotDue: number };

    const headLabel = (h: Head) => (h.headType === "EXTRA_FEE" ? h.extraFeeName : h.componentName);
    const isPreviousYearHead = (h: Head) => isPreviousYearFeeHeadName(headLabel(h));

    const allHeads: Head[] = [];
    baseComponents.forEach((c, idx) => {
      const key = `BASE:${idx}`;
      const preDue = rte || (staffChild && isTuitionNamedExtraFee(c.name)) ? 0 : Number(c.amount) || 0;
      allHeads.push({
        key,
        headType: "BASE_COMPONENT",
        componentIndex: idx,
        componentName: c.name,
        snapshotDue: discountedSnapshotDueForHead(key, preDue, discount),
      });
    });
    for (const ef of extraFees) {
      const key = `EXTRA:${ef.id}`;
      const preDue = Number(ef.amount) || 0;
      allHeads.push({
        key,
        headType: "EXTRA_FEE",
        extraFeeId: ef.id,
        extraFeeName: ef.name,
        snapshotDue: discountedSnapshotDueForHead(key, preDue, discount),
      });
    }

    const extraFeesById = new Map(extraFeesRaw.map((ef) => [ef.id, { id: ef.id, name: ef.name }]));

    const getHeadKey = (h: SelectedHead) => {
      if (h.headType === "BASE_COMPONENT") return `BASE:${h.componentIndex}`;
      return `EXTRA:${h.extraFeeId}`;
    };

    const netPaidByHead = new Map<string, number>();
    for (const a of groupedAllocations) {
      const key =
        a.headType === "BASE_COMPONENT"
          ? `BASE:${a.componentIndex}`
          : `EXTRA:${a.extraFeeId}`;
      const amount = a._sum.allocatedAmount ?? 0;
      const sign = a.allocationType === "REFUND" ? -1 : 1;
      netPaidByHead.set(key, (netPaidByHead.get(key) ?? 0) + sign * amount);
    }

    redistributeBaseMinusOneAllocations(
      netPaidByHead,
      allHeads.map((h) => ({ key: h.key, snapshotDue: h.snapshotDue }))
    );
    rollupOrphanExtraFeeAllocations(
      netPaidByHead,
      allHeads.map((h) => ({
        key: h.key,
        label: h.headType === "EXTRA_FEE" ? h.extraFeeName : h.componentName,
        extraFeeId: h.headType === "EXTRA_FEE" ? h.extraFeeId : undefined,
        snapshotDue: h.snapshotDue,
      })),
      extraFeesById
    );
    const creditByKey = conversionDueCredit(
      allHeads.map((h) => ({
        key: h.key,
        snapshotDue: h.snapshotDue,
        extraFeeId: h.headType === "EXTRA_FEE" ? h.extraFeeId : undefined,
        residencyConversion:
          h.headType === "EXTRA_FEE" &&
          extraFees.some((ef) => ef.id === h.extraFeeId && ef.residencyConversion),
      })),
      netPaidByHead,
      new Map(extraFeesRaw.map((ef) => [ef.id, ef.name]))
    );

    const allocationsNetTotal = Array.from(netPaidByHead.values()).reduce((s, v) => s + v, 0);
    const legacyPaidTotal = Math.max(fee.amountPaid - allocationsNetTotal, 0);

    const totalSnapshotDue = Math.max(allHeads.reduce((s, h) => s + h.snapshotDue, 0), 0);

    const headsWithDueBefore: Array<Head & { paidBefore: number; dueBefore: number }> = allHeads.map((h) => {
      const paidAlloc = netPaidByHead.get(h.key) ?? 0;
      const paidLegacy =
        totalSnapshotDue > 0 ? legacyPaidTotal * (h.snapshotDue / totalSnapshotDue) : 0;
      const paidBefore = Math.max(paidAlloc + paidLegacy + (creditByKey.get(h.key) ?? 0), 0);
      const dueBefore = Math.max(h.snapshotDue - paidBefore, 0);
      return { ...h, paidBefore, dueBefore };
    });

    if (headsWithDueBefore.length === 0) {
      return NextResponse.json({ message: "No fee heads configured for this student" }, { status: 400 });
    }

    const selectedHeadKeys = new Set<string>(
      normalizedSelectedHeads.length > 0
        ? normalizedSelectedHeads.map(getHeadKey)
        : headsWithDueBefore.filter((h) => !isPreviousYearHead(h)).map((h) => h.key)
    );

    const selectedHeads = headsWithDueBefore.filter((h) => selectedHeadKeys.has(h.key));
    const unselectedHeads = headsWithDueBefore.filter((h) => !selectedHeadKeys.has(h.key));

    // Allocate: proportional on selected first, then spill remainder across unselected.
    const selectedDueSum = selectedHeads.reduce((s, h) => s + h.dueBefore, 0);
    const _unselectedDueSum = unselectedHeads.reduce((s, h) => s + h.dueBefore, 0);
    const totalDueSum = headsWithDueBefore.reduce((s, h) => s + h.dueBefore, 0);

    if (amount > totalDueSum + 0.01) {
      return NextResponse.json(
        { message: `Amount cannot exceed remaining due (₹${totalDueSum.toFixed(2)})` },
        { status: 400 }
      );
    }

    if (totalDueSum <= 0.00001) {
      return NextResponse.json({ message: "Nothing due for this student" }, { status: 400 });
    }

    const allocationsByKey = new Map<string, number>();
    if (normalizedExplicitAllocations.length > 0) {
      const dueByKey = new Map(headsWithDueBefore.map((h) => [h.key, h.dueBefore]));
      const selectedHeadKeysSet = new Set(selectedHeads.map((h) => h.key));
      let explicitTotal = 0;
      for (const a of normalizedExplicitAllocations) {
        const normKey = normalizeFeeAllocationKey(a.key);
        const due = dueByKey.get(normKey);
        if (due === undefined) {
          return NextResponse.json({ message: `Invalid fee head key: ${a.key}` }, { status: 400 });
        }
        if (!selectedHeadKeysSet.has(normKey)) {
          return NextResponse.json(
            { message: `Head ${normKey} must be present in selectedHeads` },
            { status: 400 }
          );
        }
        if (a.amount > due + 0.01) {
          return NextResponse.json(
            { message: `Amount for ${normKey} exceeds due (₹${due.toFixed(2)})` },
            { status: 400 }
          );
        }
        allocationsByKey.set(normKey, a.amount);
        explicitTotal += a.amount;
      }
      if (Math.abs(explicitTotal - amount) > 0.01) {
        return NextResponse.json(
          {
            message: `Sum of head-wise amounts (₹${explicitTotal.toFixed(2)}) must equal payment amount (₹${amount.toFixed(2)})`,
          },
          { status: 400 }
        );
      }
    } else {
      const allocateSelected = Math.min(amount, selectedDueSum);
      const spill = amount - allocateSelected;

      const proportionalAlloc = (
        amountToAllocate: number,
        heads: Array<{ key: string; dueBefore: number }>
      ): Map<string, number> => {
        const sum = heads.reduce((s, h) => s + h.dueBefore, 0);
        const out = new Map<string, number>();
        if (amountToAllocate <= 0 || sum <= 0) return out;
        let remaining = amountToAllocate;
        const eligible = heads.filter((h) => h.dueBefore > 0);
        if (eligible.length === 0) return out;
        for (let i = 0; i < eligible.length; i++) {
          const h = eligible[i];
          const value =
            i === eligible.length - 1
              ? Math.min(remaining, h.dueBefore)
              : (amountToAllocate * h.dueBefore) / sum;
          out.set(h.key, (out.get(h.key) ?? 0) + value);
          remaining -= value;
        }
        return out;
      };

      const selectedAlloc = proportionalAlloc(
        allocateSelected,
        selectedHeads.map((h) => ({ key: h.key, dueBefore: h.dueBefore }))
      );
      for (const [k, v] of selectedAlloc) allocationsByKey.set(k, v);

      if (spill > 0.00001) {
        const spillHeads = unselectedHeads.filter((h) => !isPreviousYearHead(h));
        const spillDueSum = spillHeads.reduce((s, h) => s + h.dueBefore, 0);
        if (spillDueSum <= 0) {
          return NextResponse.json(
            {
              message:
                "Remaining amount cannot be allocated to previous-year fee heads automatically. Select those heads explicitly or reduce the payment amount.",
            },
            { status: 400 }
          );
        }
        const spillAlloc = proportionalAlloc(
          spill,
          spillHeads.map((h) => ({ key: h.key, dueBefore: h.dueBefore }))
        );
        for (const [k, v] of spillAlloc) allocationsByKey.set(k, (allocationsByKey.get(k) ?? 0) + v);
      }
    }

    const paymentAllocationsData = Array.from(allocationsByKey.entries())
      .filter(([, v]) => v > 0.00001)
      .map(([key, allocatedAmount]) => {
        if (key.startsWith("BASE:")) {
          const componentIndex = Number(key.slice("BASE:".length));
          const componentName =
            baseComponents[componentIndex]?.name ?? `Component-${componentIndex + 1}`;
          return {
            paymentId: "__PAYMENT_ID__",
            studentId: student.id,
            allocationType: "PAYMENT",
            allocatedAmount,
            headType: "BASE_COMPONENT",
            componentIndex,
            componentName,
            extraFeeId: null,
          };
        }
        const extraFeeId = key.slice("EXTRA:".length);
        const extraFeeName = extraFees.find((ef) => ef.id === extraFeeId)?.name ?? "Extra Fee";
        return {
          paymentId: "__PAYMENT_ID__",
          studentId: student.id,
          allocationType: "PAYMENT",
          allocatedAmount,
          headType: "EXTRA_FEE",
          componentIndex: null,
          componentName: extraFeeName,
          extraFeeId,
          extraFeeName,
        };
      });

    const newAmountPaid = roundRupee(fee.amountPaid + amount);
    const newRemaining = Math.max(0, roundRupee(fee.finalFee - newAmountPaid));

    const token =
      typeof paymentMode === "string" && paymentMode.trim()
        ? paymentMode.trim().toUpperCase()
        : "CASH";
    const offlineGateway = token.startsWith("OFFLINE_")
      ? canonicalizeGatewayForStorage(token)
      : canonicalizeGatewayForStorage(`OFFLINE_${token}`);
    const txId = resolveOfflinePaymentTransactionId(transactionId, refNo);
    const selectedPaymentDate =
      typeof paymentDate === "string" && paymentDate.trim()
        ? new Date(`${paymentDate.trim()}T12:00:00.000Z`)
        : null;
    if (selectedPaymentDate && Number.isNaN(selectedPaymentDate.getTime())) {
      return NextResponse.json({ message: "Invalid paymentDate" }, { status: 400 });
    }

    const requestedAllocations =
      normalizedExplicitAllocations.length > 0
        ? normalizedExplicitAllocations.map((a) => ({
            key: normalizeFeeAllocationKey(a.key),
            amount: a.amount,
          }))
        : Array.from(allocationsByKey.entries()).map(([key, allocAmount]) => ({
            key,
            amount: allocAmount,
          }));

    const runOfflinePaymentTx = () => runInTenantScope(schoolId, () => prisma.$transaction(
      async (tx) => {
        const byClientRequestId = await findExistingPaymentByClientRequestId(tx, clientRequestId);
        if (byClientRequestId) {
          const updatedFee = await tx.studentFee.findUnique({ where: { studentId } });
          return {
            payment: byClientRequestId,
            updatedFee,
            idempotent: true as const,
            appended: false as const,
          };
        }

        if (txId) {
          const existing = await findExistingOfflinePaymentByRef(tx, studentId, txId);
          if (existing) {
            const existingRows = await tx.paymentFeeAllocation.findMany({
              where: { paymentId: existing.id, allocationType: "PAYMENT" },
              select: {
                headType: true,
                componentIndex: true,
                extraFeeId: true,
                allocatedAmount: true,
              },
            });

            const plan = planSameRefPayment(
              existingRows as ExistingPaymentAllocation[],
              requestedAllocations
            );

            if (plan.kind === "duplicate") {
              const updatedFee = await tx.studentFee.findUnique({ where: { studentId } });
              return { payment: existing, updatedFee, idempotent: true as const, appended: false as const };
            }

            const deltaByKey = new Map(plan.deltas.map((d) => [d.key, d.amount]));
            const appendRows = paymentAllocationsData.filter((d) => {
              const key =
                d.headType === "EXTRA_FEE" && d.extraFeeId
                  ? normalizeFeeAllocationKey(`EXTRA:${d.extraFeeId}`)
                  : d.headType === "BASE_COMPONENT" && d.componentIndex != null
                    ? normalizeFeeAllocationKey(`BASE:${d.componentIndex}`)
                    : null;
              return key != null && deltaByKey.has(key);
            });

            await tx.paymentFeeAllocation.createMany({
              data: appendRows.map((d) => ({
                paymentId: existing.id,
                studentId: d.studentId,
                allocationType: d.allocationType,
                allocatedAmount: deltaByKey.get(
                  d.headType === "EXTRA_FEE" && d.extraFeeId
                    ? normalizeFeeAllocationKey(`EXTRA:${d.extraFeeId}`)
                    : normalizeFeeAllocationKey(`BASE:${d.componentIndex}`)
                )!,
                headType: d.headType,
                componentIndex: d.componentIndex,
                componentName: d.componentName,
                extraFeeId: d.extraFeeId,
              })),
            });

            const updatedPayment = await tx.payment.update({
              where: { id: existing.id },
              data: { amount: roundRupee(existing.amount + plan.appendTotal) },
            });

            const appendedAmountPaid = roundRupee(fee.amountPaid + plan.appendTotal);
            const updatedFee = await tx.studentFee.update({
              where: { studentId },
              data: {
                amountPaid: appendedAmountPaid,
                remainingFee: Math.max(0, roundRupee(fee.finalFee - appendedAmountPaid)),
              },
            });

            await recordPaymentAudit(tx, {
              schoolId,
              paymentId: existing.id,
              studentId,
              action: "UPDATE",
              actor: {
                userId: collector?.collectedByUserId ?? null,
                name: collector?.collectedByName ?? null,
                role: session.user.role,
              },
              summary: `Added ${plan.appendTotal} of fee heads to existing reference ${txId} (amount ${existing.amount} -> ${updatedPayment.amount})`,
              before: paymentAuditSnapshot(existing),
              after: paymentAuditSnapshot(updatedPayment),
            });

            return {
              payment: updatedPayment,
              updatedFee,
              idempotent: false as const,
              appended: true as const,
            };
          }
        }

        const payment = await tx.payment.create({
          data: {
            studentId,
            amount,
            gateway: offlineGateway,
            status: "SUCCESS",
            transactionId: txId,
            clientRequestId,
            ...(collector?.collectedByUserId ? { collectedByUserId: collector.collectedByUserId } : {}),
            ...(collector?.collectedByName ? { collectedByName: collector.collectedByName } : {}),
            ...(selectedPaymentDate ? { createdAt: selectedPaymentDate } : {}),
          },
        });

        await ensureReceiptNo(tx, schoolId, payment.id);

        const allocationsCreateMany = paymentAllocationsData.map((d) => ({
          paymentId: payment.id,
          studentId: d.studentId,
          allocationType: d.allocationType,
          allocatedAmount: d.allocatedAmount,
          headType: d.headType,
          componentIndex: d.componentIndex,
          componentName: d.componentName,
          extraFeeId: d.extraFeeId,
        }));

        if (allocationsCreateMany.length > 0) {
          await tx.paymentFeeAllocation.createMany({ data: allocationsCreateMany });
        }

        const updatedFee = await tx.studentFee.update({
          where: { studentId },
          data: { amountPaid: newAmountPaid, remainingFee: newRemaining },
        });

        await recordPaymentAudit(tx, {
          schoolId,
          paymentId: payment.id,
          studentId,
          action: "CREATE",
          actor: {
            userId: collector?.collectedByUserId ?? null,
            name: collector?.collectedByName ?? null,
            role: session.user.role,
          },
          summary: `Recorded payment of ${amount} (${offlineGateway}${txId ? `, ref ${txId}` : ""})`,
          after: paymentAuditSnapshot(payment, paymentAllocationsData),
        });

        return { payment, updatedFee, idempotent: false as const, appended: false as const };
      },
      FEE_MUTATION_TX
    ));

    let paymentAndAllocations: Awaited<ReturnType<typeof runOfflinePaymentTx>>;
    try {
      paymentAndAllocations = await runOfflinePaymentTx();
    } catch (txError: unknown) {
      // Two truly concurrent requests carrying the same clientRequestId can both pass the
      // pre-check above and race on the unique index at insert time. Whichever loses just
      // re-reads the row the winner created and returns it as idempotent, instead of 500ing.
      const isClientRequestIdRace =
        clientRequestId &&
        txError instanceof Prisma.PrismaClientKnownRequestError &&
        txError.code === "P2002" &&
        Array.isArray((txError.meta as { target?: unknown } | undefined)?.target) &&
        ((txError.meta as { target?: string[] }).target ?? []).includes("clientRequestId");
      if (!isClientRequestIdRace) throw txError;

      const racedPayment = await findExistingPaymentByClientRequestId(prisma, clientRequestId);
      const updatedFee = await prisma.studentFee.findUnique({ where: { studentId } });
      if (!racedPayment) throw txError;
      paymentAndAllocations = {
        payment: racedPayment,
        updatedFee,
        idempotent: true as const,
        appended: false as const,
      };
    }

    if (!paymentAndAllocations.idempotent) {
      invalidateStudentFeeReadCaches({ studentId, schoolId });
      const runIntegrity = async () => {
        try {
          await reconcileStudentFeeIntegrity(schoolId, studentId, {
            repairAllocations: true,
            apply: true,
          });
        } catch (err) {
          logger.error("[offline-payment] post-commit integrity failed", {
            studentId,
            err,
          });
        }
      };
      try {
        after(runIntegrity);
      } catch {
        void runIntegrity();
      }
    } else {
      invalidateStudentFeeReadCaches({ studentId, schoolId });
    }

    let allocationLines = paymentAllocationsData
      .filter((d) => d.allocatedAmount > 0.00001)
      .map((d) => ({
        name:
          d.headType === "BASE_COMPONENT"
            ? String(d.componentName ?? "Fee")
            : String(extraFees.find((ef) => ef.id === d.extraFeeId)?.name ?? "Extra Fee"),
        amount: d.allocatedAmount,
      }));

    if (paymentAndAllocations.idempotent) {
      const existingAllocations = await prisma.paymentFeeAllocation.findMany({
        where: { paymentId: paymentAndAllocations.payment.id, allocationType: "PAYMENT" },
        select: {
          headType: true,
          componentIndex: true,
          componentName: true,
          extraFeeId: true,
          allocatedAmount: true,
        },
      });
      const extraIds = existingAllocations
        .filter((a) => a.headType === "EXTRA_FEE" && a.extraFeeId)
        .map((a) => a.extraFeeId as string);
      const extraNameById = new Map<string, string>();
      if (extraIds.length > 0) {
        const extras = await prisma.extraFee.findMany({
          where: { id: { in: extraIds }, schoolId },
          select: { id: true, name: true },
        });
        for (const ef of extras) extraNameById.set(ef.id, ef.name);
      }
      allocationLines = existingAllocations.map((a) => ({
        name:
          labelForPaymentAllocation(a, extraNameById) ??
          (a.headType === "EXTRA_FEE" ? "Extra Fee" : String(a.componentName ?? "Fee")),
        amount: a.allocatedAmount,
      }));
    }

    const updatedFeeRow = paymentAndAllocations.updatedFee;
    if (!updatedFeeRow) {
      return NextResponse.json({ message: "Fee record not found for this student" }, { status: 404 });
    }

    return NextResponse.json(
      {
        payment: paymentAndAllocations.payment,
        updatedFee: {
          amountPaid: updatedFeeRow.amountPaid,
          remainingFee: updatedFeeRow.remainingFee,
          finalFee: updatedFeeRow.finalFee,
          totalFee: updatedFeeRow.totalFee,
        },
        feeAllocations: allocationLines,
        message: paymentAndAllocations.idempotent
          ? "Payment already recorded for this reference"
          : paymentAndAllocations.appended
            ? "Additional fee heads linked to the existing UTR / reference"
            : "Payment recorded successfully",
      },
      { status: paymentAndAllocations.idempotent ? 200 : 201 }
    );
  } catch (error: unknown) {
    logger.error("Offline payment error:", error);
    return NextResponse.json(
      { message: toClientErrorMessage(error, "Internal server error") },
      { status: 500 }
    );
  }
}
