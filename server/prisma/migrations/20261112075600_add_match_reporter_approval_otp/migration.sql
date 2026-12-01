-- CreateTable
CREATE TABLE "matchApprovalOtps" (
    "id" TEXT NOT NULL,
    "matchCandidateId" TEXT NOT NULL,
    "otpHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verifiedAt" TIMESTAMP(3),

    CONSTRAINT "matchApprovalOtps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "matchApprovalOtps_matchCandidateId_key" ON "matchApprovalOtps"("matchCandidateId");

-- AddForeignKey
ALTER TABLE "matchApprovalOtps" ADD CONSTRAINT "matchApprovalOtps_matchCandidateId_fkey" FOREIGN KEY ("matchCandidateId") REFERENCES "matchCandidates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
