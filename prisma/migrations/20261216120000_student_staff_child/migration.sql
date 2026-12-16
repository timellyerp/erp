-- Staff children pay no tuition fee.
ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "isStaffChild" BOOLEAN NOT NULL DEFAULT false;
