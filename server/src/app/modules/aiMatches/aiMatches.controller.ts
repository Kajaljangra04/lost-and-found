import bcrypt from "bcrypt";
import { randomInt } from "crypto";
import { Request, Response } from "express";
import prisma from "../../config/prisma";
import { matchingService } from "./matching.service";
import { deliverOtp } from "../../utils/otpDelivery";

const aiMatches = async (req: Request, res: Response) => {
  try {
    const lostItemId = String(req.params.id || "");
    const lost = await prisma.lostItem.findFirst({
      where: { id: lostItemId, userId: req.user.id, isDeleted: false },
      select: { id: true, lostItemName: true },
    });
    if (!lost) return res.status(404).json({ success: false, message: "Lost item not found." });

    await matchingService.forLostItem(lostItemId);
    const candidates = await prisma.matchCandidate.findMany({
      where: { lostItemId },
      include: {
        foundItem: {
          select: {
            id: true, foundItemName: true, description: true, img: true,
            location: true, date: true,
            category: { select: { name: true } },
          },
        },
      },
      orderBy: { score: "desc" },
      take: 10,
    });
    const safeCandidates = candidates;
    return res.json({
      success: true,
      message: "Potential matches ranked. Ownership is not confirmed.",
      data: { lostItem: lost, count: safeCandidates.length, candidates: safeCandidates },
      disclaimer: "AI and text similarity scores are ranking signals, never proof of ownership.",
    });
  } catch (error) {
    console.error("AI matching failed:", error);
    return res.status(503).json({ success: false, message: "Matching is temporarily unavailable." });
  }
};


const aiMatchesForFound = async (req: Request, res: Response) => {
  try {
    const foundItemId = String(req.params.id || "");
    const found = await prisma.foundItem.findFirst({
      where: { id: foundItemId, userId: req.user.id, isDeleted: false },
      select: { id: true, foundItemName: true },
    });
    if (!found) return res.status(404).json({ success: false, message: "Found item not found." });
    await matchingService.forFoundItem(foundItemId);
    const candidates = await prisma.matchCandidate.findMany({
      where: { foundItemId },
      include: {
        lostItem: {
          select: {
            id: true, lostItemName: true, description: true, img: true,
            location: true, date: true, category: { select: { name: true } },
          },
        },
      },
      orderBy: { score: "desc" },
      take: 10,
    });
    return res.json({
      success: true,
      message: "Potential lost-item candidates ranked.",
      data: { foundItem: found, count: candidates.length, candidates },
      disclaimer: "A ranking score is not proof of ownership.",
    });
  } catch (error) {
    console.error("Found-item matching failed:", error);
    return res.status(503).json({ success: false, message: "Matching is temporarily unavailable." });
  }
};

const getMyMatches = async (req: Request, res: Response) => {
  try {
    const userId = req.user.id;

    const candidates = await prisma.matchCandidate.findMany({
      where: {
        OR: [
          {
            lostItem: { is: { userId, isDeleted: false } },
            foundItem: { is: { isDeleted: false } },
          },
          {
            foundItem: { is: { userId, isDeleted: false } },
            lostItem: { is: { isDeleted: false } },
          },
        ],
      },
      include: {
        lostItem: {
          select: {
            id: true,
            userId: true,
            lostItemName: true,
            description: true,
            img: true,
            location: true,
            date: true,
            status: true,
            category: { select: { name: true } },
          },
        },
        foundItem: {
          select: {
            id: true,
            userId: true,
            foundItemName: true,
            description: true,
            img: true,
            location: true,
            date: true,
            status: true,
            category: { select: { name: true } },
          },
        },
      },
      orderBy: [
        { score: "desc" },
        { updatedAt: "desc" },
      ],
      take: 100,
    });

    const safeCandidates = candidates.map(({ lostItem, foundItem, ...match }) => {
      const { userId: lostOwnerId, ...safeLostItem } = lostItem;
      const { userId: foundOwnerId, ...safeFoundItem } = foundItem;

      return {
        ...match,
        lostItem: {
          ...safeLostItem,
          isMine: lostOwnerId === userId,
        },
        foundItem: {
          ...safeFoundItem,
          isMine: foundOwnerId === userId,
        },
      };
    });

    const counts = {
      total: safeCandidates.length,
      pending: safeCandidates.filter((m) =>
        ["POTENTIAL_MATCH", "VERIFICATION_PENDING"].includes(m.status)
      ).length,
      verified: safeCandidates.filter((m) =>
        ["MATCHED", "HANDOVER_PENDING"].includes(m.status)
      ).length,
      received: safeCandidates.filter((m) => m.status === "RECEIVED").length,
    };

    return res.json({
      success: true,
      data: { candidates: safeCandidates, counts },
      disclaimer: "Similarity scores are ranking signals, not proof of ownership.",
    });
  } catch (error) {
    console.error("Could not load account matches:", error);
    return res.status(500).json({
      success: false,
      message: "Could not load your matches.",
    });
  }
};

const getChallenge = async (req: Request, res: Response) => {
  const candidate = await prisma.matchCandidate.findUnique({
    where: { id: req.params.matchId },
    include: { foundItem: { select: { userId: true } }, lostItem: true },
  });
  if (!candidate) return res.status(404).json({ success: false, message: "Match not found." });
  if (candidate.foundItem.userId !== req.user.id) {
    return res.status(403).json({ success: false, message: "Only the finder can complete this verification." });
  }
  if (candidate.score < 55 || !["POTENTIAL_MATCH", "VERIFICATION_PENDING"].includes(candidate.status)) {
    return res.status(409).json({ success: false, message: "This candidate is not eligible for verification." });
  }
  const secret = await prisma.ownershipSecret.findUnique({
    where: { lostItemId: candidate.lostItemId },
    select: { question1: true, question2: true, question3: true, lockedUntil: true },
  });
  if (!secret) return res.status(404).json({ success: false, message: "The reporter did not provide ownership questions." });
  if (secret.lockedUntil && secret.lockedUntil > new Date()) {
    return res.status(429).json({ success: false, message: "Verification is temporarily locked. Try again later." });
  }
  if (["POTENTIAL_MATCH", "VERIFICATION_PENDING"].includes(candidate.status)) {
    await prisma.$transaction([
      prisma.matchCandidate.update({ where: { id: candidate.id }, data: { status: "VERIFICATION_PENDING" } }),
      prisma.lostItem.update({ where: { id: candidate.lostItemId }, data: { status: "VERIFICATION_PENDING" } }),
      prisma.foundItem.update({ where: { id: candidate.foundItemId }, data: { status: "VERIFICATION_PENDING" } }),
    ]);
  }
  return res.json({ success: true, data: { questions: [secret.question1, secret.question2, secret.question3] } });
};

const verifyOwnership = async (req: Request, res: Response) => {
  try {
    const candidate = await prisma.matchCandidate.findUnique({
      where: { id: req.params.matchId },
      include: {
        foundItem: true,
        lostItem: {
          include: {
            user: { select: { email: true } },
          },
        },
        approvalOtp: true,
      },
    });

    if (!candidate) {
      return res.status(404).json({ success: false, message: "Match not found." });
    }

    if (candidate.foundItem.userId !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: "Only the finder can submit ownership verification.",
      });
    }

    if (!["POTENTIAL_MATCH", "VERIFICATION_PENDING"].includes(candidate.status)) {
      return res.status(409).json({
        success: false,
        message: "This match is not awaiting ownership verification.",
      });
    }

    if (
      !Array.isArray(req.body.answers) ||
      req.body.answers.length !== 3 ||
      req.body.answers.some(
        (answer: unknown) => typeof answer !== "string" || !answer.trim()
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "Submit all three ownership answers.",
      });
    }

    const secret = await prisma.ownershipSecret.findUnique({
      where: { lostItemId: candidate.lostItemId },
    });

    if (!secret) {
      return res.status(404).json({
        success: false,
        message: "Ownership questions are unavailable.",
      });
    }

    if (secret.lockedUntil && secret.lockedUntil > new Date()) {
      return res.status(429).json({
        success: false,
        message: "Verification is temporarily locked.",
      });
    }

    const hashes = [
      secret.answerHash1,
      secret.answerHash2,
      secret.answerHash3,
    ];

    const checks = await Promise.all(
      req.body.answers.map((answer: string, index: number) =>
        bcrypt.compare(answer.trim().toLowerCase(), hashes[index])
      )
    );

    if (!checks.every(Boolean)) {
      const attempts = secret.verificationAttempts + 1;

      await prisma.ownershipSecret.update({
        where: { id: secret.id },
        data: {
          verificationAttempts: attempts >= 5 ? 0 : attempts,
          lockedUntil:
            attempts >= 5
              ? new Date(Date.now() + 15 * 60 * 1000)
              : null,
        },
      });

      return res.status(400).json({
        success: false,
        message:
          attempts >= 5
            ? "Too many incorrect attempts. Verification is locked for 15 minutes."
            : "One or more answers did not match. Please try again.",
      });
    }

    if (candidate.approvalOtp && !candidate.approvalOtp.verifiedAt) {
      const elapsed = Date.now() - candidate.approvalOtp.sentAt.getTime();

      if (elapsed < 60_000) {
        return res.status(429).json({
          success: false,
          message: "An approval code was sent recently. Wait one minute before requesting another.",
        });
      }
    }

    const reporterEmail = candidate.lostItem.user.email;

    if (!reporterEmail) {
      return res.status(400).json({
        success: false,
        message: "The original reporter does not have a registered email address.",
      });
    }

    const otp = String(randomInt(100000, 1000000));
    const otpHash = await bcrypt.hash(otp, 12);
    const expiry = new Date(Date.now() + 10 * 60 * 1000);
    const sentAt = new Date();

    await prisma.$transaction([
      prisma.matchApprovalOtp.upsert({
        where: { matchCandidateId: candidate.id },
        create: {
          matchCandidateId: candidate.id,
          otpHash,
          expiresAt: expiry,
          attempts: 0,
          sentAt,
        },
        update: {
          otpHash,
          expiresAt: expiry,
          attempts: 0,
          sentAt,
          verifiedAt: null,
        },
      }),
      prisma.matchCandidate.update({
        where: { id: candidate.id },
        data: { status: "VERIFICATION_PENDING" },
      }),
      prisma.lostItem.update({
        where: { id: candidate.lostItemId },
        data: { status: "VERIFICATION_PENDING" },
      }),
      prisma.foundItem.update({
        where: { id: candidate.foundItemId },
        data: { status: "VERIFICATION_PENDING" },
      }),
    ]);

    let deliveryMode: string;

    try {
      deliveryMode = await deliverOtp({
        to: reporterEmail,
        otp,
        subject: "Findora: approve a potential item match",
        html: `
          <p>A finder has successfully answered the private ownership questions for your reported item <strong>${candidate.lostItem.lostItemName}</strong>.</p>
          <p>Your six-digit approval code is <strong>${otp}</strong>.</p>
          <p>Enter this code in Findora to approve the match. It expires in 10 minutes.</p>
          <p>If you did not expect this request, do not share the code with anyone.</p>
        `,
      });
    } catch (deliveryError) {
      await prisma.matchApprovalOtp.deleteMany({
        where: {
          matchCandidateId: candidate.id,
          otpHash,
          verifiedAt: null,
        },
      });

      console.error("Reporter approval email delivery failed:", deliveryError);

      return res.status(502).json({
        success: false,
        message: "The approval email could not be delivered. Please try again later.",
      });
    }

    return res.json({
      success: true,
      message:
        deliveryMode === "TEST"
          ? "Ownership answers verified. A reporter approval test code has been issued."
          : "Ownership answers verified. An approval code has been emailed to the original reporter.",
      data: {
        status: "VERIFICATION_PENDING",
        reporterApprovalRequired: true,
        expiresInSeconds: 600,
      },
    });
  } catch (error) {
    console.error("Ownership verification failed:", error);
    return res.status(500).json({
      success: false,
      message: "Ownership verification failed.",
    });
  }
};

const approveMatch = async (req: Request, res: Response) => {
  try {
    const candidate = await prisma.matchCandidate.findUnique({
      where: { id: req.params.matchId },
      include: {
        lostItem: true,
        foundItem: true,
        approvalOtp: true,
      },
    });

    if (!candidate) {
      return res.status(404).json({ success: false, message: "Match not found." });
    }

    if (candidate.lostItem.userId !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: "Only the original reporter can approve this match.",
      });
    }

    if (candidate.status !== "VERIFICATION_PENDING") {
      return res.status(409).json({
        success: false,
        message: "This match is not awaiting reporter approval.",
      });
    }

    const approvalOtp = candidate.approvalOtp;

    if (!approvalOtp || approvalOtp.verifiedAt) {
      return res.status(400).json({
        success: false,
        message: "No active reporter approval code exists.",
      });
    }

    if (approvalOtp.expiresAt < new Date()) {
      return res.status(410).json({
        success: false,
        message: "The approval code has expired. Ask the finder to request a new code.",
      });
    }

    if (approvalOtp.attempts >= 5) {
      return res.status(429).json({
        success: false,
        message: "Too many incorrect approval attempts. Ask the finder to request a new code.",
      });
    }

    const code = String(req.body.otp || "").trim();

    if (!/^\d{6}$/.test(code) || !(await bcrypt.compare(code, approvalOtp.otpHash))) {
      await prisma.matchApprovalOtp.update({
        where: { id: approvalOtp.id },
        data: { attempts: { increment: 1 } },
      });

      return res.status(400).json({
        success: false,
        message: "Invalid reporter approval code.",
      });
    }

    await prisma.$transaction(async (tx) => {
      const claimed = await tx.matchCandidate.updateMany({
        where: {
          id: candidate.id,
          status: "VERIFICATION_PENDING",
        },
        data: { status: "MATCHED" },
      });

      if (claimed.count !== 1) {
        throw new Error("MATCH_STATUS_CHANGED");
      }

      await tx.matchApprovalOtp.update({
        where: { id: approvalOtp.id },
        data: { verifiedAt: new Date() },
      });

      await tx.lostItem.update({
        where: { id: candidate.lostItemId },
        data: { status: "MATCHED" },
      });

      await tx.foundItem.update({
        where: { id: candidate.foundItemId },
        data: { status: "MATCHED" },
      });

      await tx.matchCandidate.updateMany({
        where: {
          lostItemId: candidate.lostItemId,
          id: { not: candidate.id },
          status: { in: ["POTENTIAL_MATCH", "VERIFICATION_PENDING"] },
        },
        data: { status: "REJECTED" },
      });

      await tx.ownershipSecret.updateMany({
        where: { lostItemId: candidate.lostItemId },
        data: { verificationAttempts: 0, lockedUntil: null },
      });

      await tx.notification.create({
        data: {
          userId: candidate.lostItem.userId,
          title: "Your item has been verified",
          message: `The finder passed the private ownership check for "${candidate.lostItem.lostItemName}". You approved the match. Arrange a safe handover.`,
          type: "MATCHED",
          metadata: { matchId: candidate.id },
        },
      });

      await tx.notification.create({
        data: {
          userId: candidate.foundItem.userId,
          title: "Reporter approved the match",
          message: `The reporter approved the match for "${candidate.foundItem.foundItemName}". You can now arrange a handover.`,
          type: "MATCHED",
          metadata: { matchId: candidate.id },
        },
      });
    });

    return res.json({
      success: true,
      message: "Reporter approval successful. The item is matched and ready for handover.",
      data: { status: "MATCHED" },
    });
  } catch (error) {
    if (error instanceof Error && error.message === "MATCH_STATUS_CHANGED") {
      return res.status(409).json({
        success: false,
        message: "This match has already been processed or is no longer awaiting approval.",
      });
    }

    console.error("Reporter match approval failed:", error);
    return res.status(500).json({
      success: false,
      message: "Could not approve this match.",
    });
  }
};

const startHandover = async (req: Request, res: Response) => {
  try {
    const candidate = await prisma.matchCandidate.findUnique({
      where: { id: req.params.matchId },
      include: {
        lostItem: {
          include: {
            user: {
              select: {
                email: true,
                name: true,
                emailVerified: true,
              },
            },
          },
        },
        foundItem: { include: { user: { select: { id: true } } } },
        handover: true,
      },
    });
    if (!candidate) return res.status(404).json({ success: false, message: "Match not found." });
    if (candidate.foundItem.user.id !== req.user.id) return res.status(403).json({ success: false, message: "Only the finder can initiate handover." });
    if (!["MATCHED", "HANDOVER_PENDING"].includes(candidate.status)) return res.status(409).json({ success: false, message: "Ownership must be verified before handover." });
    if (!candidate.lostItem.user.email || !candidate.lostItem.user.emailVerified) {
      return res.status(409).json({
        success: false,
        message: "The claimant must have a registered, verified email address before handover.",
      });
    }

    if (candidate.status === "HANDOVER_PENDING" && candidate.handover && Date.now() - candidate.handover.sentAt.getTime() < 60_000) {
      return res.status(429).json({ success: false, message: "A handover code was sent recently. Wait one minute before requesting another." });
    }

    const otp = String(randomInt(100000, 1000000));
    const otpHash = await bcrypt.hash(otp, 12);
    const expiry = new Date(Date.now() + 10 * 60 * 1000);
    const deliveryMode = await deliverOtp({
      to: candidate.lostItem.user.email,
      otp,
      subject: "Findora handover verification code",
      html: `<p>Your Findora handover code is <strong>${otp}</strong>.</p><p>Share it with the finder only when you are physically receiving your item. It expires in 10 minutes.</p>`,
    });

    await prisma.$transaction([
      prisma.handover.upsert({
        where: { matchCandidateId: candidate.id },
        create: { matchCandidateId: candidate.id, otpHash, expiresAt: expiry, attempts: 0 },
        update: { otpHash, expiresAt: expiry, attempts: 0, verifiedAt: null, receivedAt: null, sentAt: new Date() },
      }),
      prisma.matchCandidate.update({ where: { id: candidate.id }, data: { status: "HANDOVER_PENDING" } }),
      prisma.lostItem.update({ where: { id: candidate.lostItemId }, data: { status: "HANDOVER_PENDING" } }),
      prisma.foundItem.update({ where: { id: candidate.foundItemId }, data: { status: "HANDOVER_PENDING" } }),
    ]);
    return res.json({
      success: true,
      message: deliveryMode === "TEST"
        ? "A handover test code has been issued. Check the restricted backend logs."
        : "A one-time handover code was emailed to the item reporter. It expires in 10 minutes.",
    });
  } catch (error) {
    console.error("Handover initiation failed:", error);
    return res.status(500).json({ success: false, message: "Could not start the handover." });
  }
};

const confirmHandover = async (req: Request, res: Response) => {
  try {
    const candidate = await prisma.matchCandidate.findUnique({
      where: { id: req.params.matchId },
      include: { foundItem: true, lostItem: true, handover: true },
    });
    if (!candidate) return res.status(404).json({ success: false, message: "Match not found." });
    if (candidate.foundItem.userId !== req.user.id) return res.status(403).json({ success: false, message: "Only the finder can confirm receipt." });
    if (candidate.status !== "HANDOVER_PENDING" || !candidate.handover) return res.status(409).json({ success: false, message: "No active handover exists." });
    if (candidate.handover.expiresAt < new Date()) return res.status(410).json({ success: false, message: "The handover code has expired." });
    if (candidate.handover.attempts >= 5) return res.status(429).json({ success: false, message: "Too many incorrect attempts." });
    const code = String(req.body.otp || "").trim();
    if (!/^\d{6}$/.test(code) || !(await bcrypt.compare(code, candidate.handover.otpHash))) {
      await prisma.handover.update({ where: { id: candidate.handover.id }, data: { attempts: { increment: 1 } } });
      return res.status(400).json({ success: false, message: "Invalid handover code." });
    }
    await prisma.$transaction([
      prisma.handover.update({ where: { id: candidate.handover.id }, data: { verifiedAt: new Date(), receivedAt: new Date() } }),
      prisma.matchCandidate.update({ where: { id: candidate.id }, data: { status: "RECEIVED" } }),
      prisma.lostItem.update({ where: { id: candidate.lostItemId }, data: { isFound: true, status: "RECEIVED" } }),
      prisma.foundItem.update({ where: { id: candidate.foundItemId }, data: { isClaimed: true, status: "RECEIVED" } }),
      prisma.notification.create({
        data: {
          userId: candidate.lostItem.userId,
          title: "Item successfully returned",
          message: `Receipt of "${candidate.lostItem.lostItemName}" has been confirmed.`,
          type: "RECEIVED",
          metadata: { matchId: candidate.id },
        },
      }),
      prisma.notification.create({
        data: {
          userId: candidate.foundItem.userId,
          title: "Handover completed",
          message: `The handover for "${candidate.foundItem.foundItemName}" has been confirmed. Thank you for helping return it.`,
          type: "RECEIVED",
          metadata: { matchId: candidate.id },
        },
      }),
    ]);
    return res.json({ success: true, message: "Handover confirmed. The item is marked as received.", data: { status: "RECEIVED" } });
  } catch (error) {
    console.error("Handover confirmation failed:", error);
    return res.status(500).json({ success: false, message: "Could not confirm handover." });
  }
};

export const aiMatchesController = { aiMatches, aiMatchesForFound, getMyMatches, getChallenge, verifyOwnership, approveMatch, startHandover, confirmHandover };
