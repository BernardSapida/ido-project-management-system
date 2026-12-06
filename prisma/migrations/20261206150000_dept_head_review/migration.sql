-- AlterEnum
ALTER TYPE "Role" ADD VALUE 'DEPT_HEAD';

-- AlterEnum
ALTER TYPE "Action" ADD VALUE 'APPROVE_DEPT_HEAD';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "department" TEXT;

-- AlterTable
ALTER TABLE "requests" ADD COLUMN     "department" TEXT,
ADD COLUMN     "deptHeadSignatureUrl" TEXT,
ADD COLUMN     "deptHeadSignedAt" TIMESTAMP(3),
ADD COLUMN     "deptHeadStatus" TEXT;
