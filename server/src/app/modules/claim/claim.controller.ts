import { NextFunction, Request, Response } from "express";
import sendResponse from "../../global/response";
import { StatusCodes } from "http-status-codes";
import { Claim } from "@prisma/client";
import { claimsService } from "./claim.service";

const createClaim = async (req: Request, res: Response) => {
  try {
    const item: Claim = req.body;
    const result = await claimsService.createClaim(item, req.user);

    sendResponse(res, {
      statusCode: StatusCodes.CREATED,
      success: true,
      message: "Claim created successfully",
      data: result,
    });
  } catch (error: any) {
    sendResponse(res, {
      statusCode: StatusCodes.BAD_REQUEST,
      success: false,
      message: error?.message,
      data: null,
    });
  }
};

const getClaim = async (req: Request, res: Response) => {
  try {
    const result = await claimsService.getClaim();

    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Claims retrieved successfully",
      data: result,
    });
  } catch (error: any) {
    sendResponse(res, {
      statusCode: StatusCodes.BAD_REQUEST,
      success: false,
      message: error?.message,
      data: null,
    });
  }
};

const getMyClaim = async (req: Request, res: Response) => {
  try {
    const user = req.user
    const result = await claimsService.getMyClaim(user);

    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Claims retrieved successfully",
      data: result,
    });
  } catch (error: any) {
    sendResponse(res, {
      statusCode: StatusCodes.BAD_REQUEST,
      success: false,
      message: error?.message,
      data: null,
    });
  }
};

const updateClaimStatus = async (req: Request, res: Response,next:NextFunction) => {
  try {
    const result = await claimsService.updateClaimStatus(req.params.claimId, { status: req.body.status });
    // console.log(req.params.claimId);
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Claims updated successfully",
      data: result,
    });
  } catch (error: any) {
   next(error)
  }
};

const verifyClaimHandover = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await claimsService.verifyClaimHandover(
      req.params.claimId,
      String(req.body?.otp || ""),
      req.user
    );

    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Handover verified. The item is now marked as received.",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

const regenerateClaimHandoverOtp = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await claimsService.regenerateClaimHandoverOtp(
      req.params.claimId,
      req.user
    );

    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "New handover OTP generated.",
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

export const claimsController = {
  createClaim,
  getClaim,
  updateClaimStatus,
  getMyClaim,
  verifyClaimHandover,
  regenerateClaimHandoverOtp,
};
