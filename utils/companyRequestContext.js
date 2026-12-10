import mongoose from 'mongoose';
import { AppError } from './errorHandler.js';

export function companyIdFromRequest(req) {
  const companyId = req.user?.companyId || req.user?.company?._id || req.user?.company;
  if (!mongoose.isValidObjectId(companyId)) {
    throw new AppError('A valid company context is required', {
      statusCode: 401,
      code: 'COMPANY_CONTEXT_REQUIRED',
    });
  }
  return companyId;
}

export const actorIdFromRequest = req =>
  req.user?.userId || req.user?.id || req.user?._id || null;
