-- Company plan and subscription status, kept by operators (no payment
-- processor). Additive only: one new enum and one new table. No existing
-- table, column or row is changed.

-- CreateEnum
CREATE TYPE "CompanySubscriptionStatus" AS ENUM ('trial', 'active', 'past_due', 'cancelled');

-- CreateTable
CREATE TABLE "company_subscriptions" (
    "companyId" TEXT NOT NULL,
    "plan" TEXT NOT NULL,
    "status" "CompanySubscriptionStatus" NOT NULL,
    "trialEndsOn" DATE,
    "periodEndsOn" DATE,
    "cancelledOn" DATE,
    "note" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "company_subscriptions_pkey" PRIMARY KEY ("companyId")
);

-- AddForeignKey
ALTER TABLE "company_subscriptions" ADD CONSTRAINT "company_subscriptions_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
