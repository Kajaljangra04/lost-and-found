ALTER TYPE "status" ADD VALUE 'RECEIVED';

CREATE TABLE "claimHandovers" (
    "id" TEXT NOT NULL,
    "claimId" TEXT NOT NULL,
    "otpHash" TEXT NOT NULL,
    "otpEncrypted" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verifiedAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3),

    CONSTRAINT "claimHandovers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "claimHandovers_claimId_key"
ON "claimHandovers"("claimId");

ALTER TABLE "claimHandovers"
ADD CONSTRAINT "claimHandovers_claimId_fkey"
FOREIGN KEY ("claimId") REFERENCES "claims"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
