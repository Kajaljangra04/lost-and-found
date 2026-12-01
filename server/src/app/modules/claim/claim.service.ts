import { Claim } from "@prisma/client";
import { JwtPayload } from "jsonwebtoken";
import { createCipheriv, createDecipheriv, randomBytes, randomInt } from "crypto";
import bcrypt from "bcrypt";
import prisma from "../../config/prisma";
import AppError from "../../global/error";
import { deliverOtp } from "../../utils/otpDelivery";

const getEncryptionKey = (): Buffer => {
  const value = process.env.HANDOVER_OTP_ENCRYPTION_KEY || "";
  if (!/^[a-fA-F0-9]{64}$/.test(value)) {
    throw new AppError(500, "Handover OTP encryption is not configured.");
  }
  return Buffer.from(value, "hex");
};

const encryptOtp = (otp: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(otp, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
};

const decryptOtp = (value: string): string => {
  const [ivHex, tagHex, encryptedHex] = value.split(":");
  if (!ivHex || !tagHex || !encryptedHex) {
    throw new AppError(500, "Stored handover code is invalid.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    Buffer.from(ivHex, "hex")
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
};

const createClaim = async (item: Claim, user: JwtPayload) => {
  const foundItem = await prisma.foundItem.findFirst({
    where: { id: item.foundItemId, isDeleted: false },
    select: { id: true, userId: true, isClaimed: true },
  });

  if (!foundItem) throw new AppError(404, "Found item not found.");
  if (foundItem.userId === user.id) {
    throw new AppError(400, "You cannot claim an item you reported as found.");
  }
  if (foundItem.isClaimed) throw new AppError(409, "This item has already been returned.");

  const existingClaim = await prisma.claim.findFirst({
    where: {
      userId: user.id,
      foundItemId: item.foundItemId,
      isDeleted: false,
      status: { in: ["PENDING", "APPROVED"] },
    },
  });
  if (existingClaim) throw new AppError(409, "You already have an active claim for this item.");

  const approvedClaim = await prisma.claim.findFirst({
    where: { foundItemId: item.foundItemId, status: "APPROVED", isDeleted: false },
  });
  if (approvedClaim) throw new AppError(409, "This item already has an approved claim awaiting handover.");

  return prisma.claim.create({
    data: {
      foundItemId: item.foundItemId,
      distinguishingFeatures: item.distinguishingFeatures,
      lostDate: new Date(item.lostDate),
      userId: user.id,
    },
  });
};

const getClaim = async () => {
  return prisma.claim.findMany({
    where: {
      isDeleted: false,
      foundItem: { isDeleted: false },
    },
    include: {
      foundItem: {
        include: {
          category: true,
          user: {
            select: { id: true, username: true, createdAt: true, updatedAt: true },
          },
        },
      },
      user: { select: { id: true, username: true, email: true } },
    },
  });
};

const getMyClaim = async (user: JwtPayload) => {
  const claims = await prisma.claim.findMany({
    where: {
      userId: user.id,
      isDeleted: false,
      foundItem: { isDeleted: false },
    },
    include: {
      foundItem: {
        include: {
          category: true,
          user: {
            select: { id: true, username: true, createdAt: true, updatedAt: true },
          },
        },
      },
      user: { select: { id: true, username: true, email: true } },
      handover: true,
    },
    orderBy: { createdAt: "desc" },
  });

  return claims.map(({ foundItem, handover, ...claim }) => {
    const { contactName, contactPhone, contactPhoneHash, ...publicFoundItem } =
      foundItem as any;

    const safeHandover = handover
      ? {
          expiresAt: handover.expiresAt,
          receivedAt: handover.receivedAt,
          verifiedAt: handover.verifiedAt,
          otp:
            claim.status === "APPROVED" &&
            !handover.receivedAt &&
            handover.expiresAt > new Date()
              ? decryptOtp(handover.otpEncrypted)
              : null,
        }
      : null;

    return { ...claim, foundItem: publicFoundItem, handover: safeHandover };
  });
};

const updateClaimStatus = async (claimId: string, data: Partial<Claim>) => {
  if (data.status !== "APPROVED" && data.status !== "REJECTED") {
    throw new AppError(400, "Only APPROVED or REJECTED are valid admin actions.");
  }

  const claim = await prisma.claim.findFirst({
    where: { id: claimId, isDeleted: false },
    include: {
      foundItem: true,
      user: { select: { id: true, email: true, emailVerified: true } },
    },
  });

  if (!claim) throw new AppError(404, "Claim not found.");
  if (claim.status !== "PENDING") {
    throw new AppError(409, "Only pending claims can be approved or rejected.");
  }

  if (data.status === "REJECTED") {
    return prisma.$transaction(async (tx) => {
      const rejected = await tx.claim.update({
        where: { id: claimId },
        data: { status: "REJECTED" },
      });
      await tx.notification.create({
        data: {
          userId: claim.userId,
          title: "Claim request update",
          message: `Your claim for "${claim.foundItem.foundItemName}" was not approved.`,
          type: "CLAIM_REJECTED",
          metadata: { claimId },
        },
      });
      return rejected;
    });
  }

  if (claim.foundItem.isClaimed) {
    throw new AppError(409, "This item has already been returned.");
  }

  const otherApproved = await prisma.claim.findFirst({
    where: {
      foundItemId: claim.foundItemId,
      id: { not: claimId },
      status: "APPROVED",
      isDeleted: false,
    },
  });
  if (otherApproved) {
    throw new AppError(409, "Another claim for this item is already approved.");
  }

  if (!claim.user.emailVerified) {
    throw new AppError(400, "The claimant must verify their email before approval.");
  }

  const otp = String(randomInt(100000, 1000000));
  const otpHash = await bcrypt.hash(otp, 12);
  const otpEncrypted = encryptOtp(otp);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  const updatedClaim = await prisma.$transaction(async (tx) => {
    const updatedClaim = await tx.claim.update({
      where: { id: claimId },
      data: { status: "APPROVED" },
    });

    await tx.claimHandover.upsert({
      where: { claimId },
      create: { claimId, otpHash, otpEncrypted, expiresAt, attempts: 0 },
      update: {
        otpHash,
        otpEncrypted,
        expiresAt,
        attempts: 0,
        sentAt: new Date(),
        verifiedAt: null,
        receivedAt: null,
      },
    });

    // Approval means approved for handover, not yet returned.
    await tx.foundItem.update({
      where: { id: claim.foundItemId },
      data: { status: "HANDOVER_PENDING", isClaimed: false },
    });

    await tx.claim.updateMany({
      where: {
        foundItemId: claim.foundItemId,
        id: { not: claimId },
        status: "PENDING",
      },
      data: { status: "REJECTED" },
    });

    await tx.notification.createMany({
      data: [
        {
          userId: claim.userId,
          title: "Your claim was approved",
          message: `Your claim for "${claim.foundItem.foundItemName}" was approved. Retrieve your handover code from My Claims and share it with the finder only when you receive the item.`,
          type: "CLAIM_APPROVED",
          metadata: { claimId },
        },
        {
          userId: claim.foundItem.userId,
          title: "A claim was approved",
          message: `A claim for "${claim.foundItem.foundItemName}" was approved. Verify the claimant's handover code when returning the item.`,
          type: "CLAIM_HANDOVER_PENDING",
          metadata: { claimId },
        },
      ],
    });

    return updatedClaim;
  });

  // Email is sent only after the OTP and approval have committed.
  // The claimant can still retrieve the code securely from My Claims if email fails.
  const safeItemName = claim.foundItem.foundItemName.replace(
    /[&<>"']/g,
    (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[character]!
  );

  try {
    await deliverOtp({
      to: claim.user.email,
      otp,
      subject: "Your Findora item handover code",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto">
          <h2>Your claim has been approved</h2>
          <p>Your claim for <strong>${safeItemName}</strong> has been approved.</p>
          <p>Share this code with the finder only when you are physically receiving the item:</p>
          <div style="font-size:32px;font-weight:bold;letter-spacing:8px;padding:16px;background:#f3f4f6;text-align:center">${otp}</div>
          <p>This code expires in 10 minutes. Do not share it before the handover.</p>
        </div>
      `,
    });
  } catch (emailError) {
    console.error(
      `Claim ${claimId} was approved, but handover OTP email delivery failed:`,
      emailError
    );
  }

  return updatedClaim;
};

const verifyClaimHandover = async (
  claimId: string,
  otp: string,
  finder: JwtPayload
) => {
  if (!/^\d{6}$/.test(otp)) {
    throw new AppError(400, "Enter a valid six-digit code.");
  }

  const claim = await prisma.claim.findFirst({
    where: { id: claimId, isDeleted: false },
    include: {
      foundItem: true,
      handover: true,
    },
  });

  if (!claim) throw new AppError(404, "Claim not found.");

  if (claim.foundItem.userId !== finder.id) {
    throw new AppError(403, "Only the finder who reported this item can verify the handover.");
  }

  if (claim.status !== "APPROVED" || claim.handover?.receivedAt) {
    throw new AppError(409, "This claim is not awaiting handover.");
  }

  if (claim.foundItem.isClaimed) {
    await prisma.foundItem.update({
      where: { id: claim.foundItemId },
      data: { isClaimed: false, status: "HANDOVER_PENDING" },
    });
  }

  if (!claim.handover) {
    throw new AppError(404, "Handover code not found.");
  }

  const handover = claim.handover;
  const now = new Date();

  if (handover.receivedAt || handover.verifiedAt) {
    throw new AppError(409, "This handover has already been completed.");
  }

  if (handover.expiresAt <= now) {
    throw new AppError(410, "The handover code has expired. Ask the claimant to contact support.");
  }

  if (handover.attempts >= 5) {
    throw new AppError(429, "Too many incorrect attempts. Contact support.");
  }

  const matches = await bcrypt.compare(otp, handover.otpHash);

  if (!matches) {
    const attemptUpdate = await prisma.claimHandover.updateMany({
      where: {
        claimId,
        verifiedAt: null,
        receivedAt: null,
        expiresAt: { gt: now },
        attempts: { lt: 5 },
      },
      data: { attempts: { increment: 1 } },
    });

    if (attemptUpdate.count === 0) {
      throw new AppError(429, "The handover code is expired, completed, or has reached its attempt limit.");
    }

    throw new AppError(400, "Incorrect handover code.");
  }

  await prisma.$transaction(async (tx) => {
    // Conditional update ensures only one concurrent request can complete this handover.
    const handoverUpdate = await tx.claimHandover.updateMany({
      where: {
        claimId,
        verifiedAt: null,
        receivedAt: null,
        expiresAt: { gt: now },
        attempts: { lt: 5 },
      },
      data: { verifiedAt: now, receivedAt: now },
    });

    if (handoverUpdate.count !== 1) {
      throw new AppError(409, "This handover has expired, already been completed, or reached its attempt limit.");
    }

    const claimUpdate = await tx.claim.updateMany({
      where: {
        id: claimId,
        status: "APPROVED",
        isDeleted: false,
      },
      data: { status: "RECEIVED" },
    });

    if (claimUpdate.count !== 1) {
      throw new AppError(409, "The claim is no longer awaiting handover.");
    }

    await tx.foundItem.update({
      where: { id: claim.foundItemId },
      data: { isClaimed: true, status: "RECEIVED" },
    });

    await tx.notification.createMany({
      data: [
        {
          userId: claim.userId,
          title: "Item handover confirmed",
          message: `Your receipt of "${claim.foundItem.foundItemName}" has been confirmed.`,
          type: "RECEIVED",
          metadata: { claimId },
        },
        {
          userId: finder.id,
          title: "Handover completed",
          message: `The handover for "${claim.foundItem.foundItemName}" has been confirmed. Thank you for returning it.`,
          type: "RECEIVED",
          metadata: { claimId },
        },
      ],
    });
  });

  return { status: "RECEIVED" };
};

const regenerateClaimHandoverOtp = async (
  claimId: string,
  requester: JwtPayload
) => {
  const claim = await prisma.claim.findFirst({
    where: { id: claimId, isDeleted: false },
    include: {
      foundItem: true,
      user: { select: { id: true, email: true, emailVerified: true } },
      handover: true,
    },
  });

  if (!claim) throw new AppError(404, "Claim not found.");

  const isFinder = claim.foundItem.userId === requester.id;
  const isClaimant = claim.userId === requester.id;
  const isAdmin = requester.role === "ADMIN" || requester.role === "SUPER_ADMIN";

  if (!isFinder && !isClaimant && !isAdmin) {
    throw new AppError(403, "You are not authorized to regenerate this handover code.");
  }

  if (claim.status !== "APPROVED" || claim.foundItem.isClaimed) {
    throw new AppError(409, "This claim is not awaiting handover.");
  }

  if (claim.handover?.receivedAt || claim.handover?.verifiedAt) {
    throw new AppError(409, "This handover has already been completed.");
  }

  const otp = String(randomInt(100000, 1000000));
  const otpHash = await bcrypt.hash(otp, 12);
  const otpEncrypted = encryptOtp(otp);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await prisma.claimHandover.upsert({
    where: { claimId },
    create: { claimId, otpHash, otpEncrypted, expiresAt, attempts: 0 },
    update: {
      otpHash,
      otpEncrypted,
      expiresAt,
      attempts: 0,
      sentAt: new Date(),
      verifiedAt: null,
      receivedAt: null,
    },
  });

  const safeItemName = claim.foundItem.foundItemName.replace(
    /[&<>\"']/g,
    (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "\"": "&quot;",
      "'": "&#39;",
    })[character]!
  );

  try {
    await deliverOtp({
      to: claim.user.email,
      otp,
      subject: "Your new Findora item handover code",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto">
          <h2>Your new handover code</h2>
          <p>A new handover code was generated for <strong>${safeItemName}</strong>.</p>
          <p>Share this code with the finder only when you are physically receiving the item:</p>
          <div style="font-size:32px;font-weight:bold;letter-spacing:8px;padding:16px;background:#f3f4f6;text-align:center">${otp}</div>
          <p>This code expires in 10 minutes.</p>
        </div>
      `,
    });
  } catch (emailError) {
    console.error(
      `Claim ${claimId} handover OTP regenerated, but email delivery failed:`,
      emailError
    );
  }

  return { expiresAt };
};

export const claimsService = {
  createClaim,
  getClaim,
  getMyClaim,
  updateClaimStatus,
  verifyClaimHandover,
  regenerateClaimHandoverOtp,
};
