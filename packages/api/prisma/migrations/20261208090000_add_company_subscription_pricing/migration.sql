-- Per-active-site pricing, recorded by operators (scripts/company-admin.ts).
-- Nothing is computed or charged. Additive only: one new enum and four new
-- nullable columns on company_subscriptions. No existing column or row is
-- changed.

-- CreateEnum
CREATE TYPE "CompanyPricingModel" AS ENUM ('per_active_site');

-- AlterTable
ALTER TABLE "company_subscriptions" ADD COLUMN     "activeSites" INTEGER,
ADD COLUMN     "currency" TEXT,
ADD COLUMN     "pricePerSite" DECIMAL(15,2),
ADD COLUMN     "pricingModel" "CompanyPricingModel";
