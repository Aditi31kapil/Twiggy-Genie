import type { Request, Response, NextFunction } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth, isFirebaseAdminConfigured } from '../lib/firebase-admin.ts';
import { getOrCreateFirebaseUser, type UserRecord } from '../domain/auth-tokens.ts';

export interface AuthRequest extends Request {
  firebaseUser?: DecodedIdToken;
  appUser?: UserRecord;
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if (!isFirebaseAdminConfigured || !adminAuth) {
    res.status(503).json({
      error: 'Firebase Auth is not configured yet. Set FIREBASE_PROJECT_ID (or VITE_FIREBASE_PROJECT_ID) in your server environment.',
    });
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: Missing bearer token' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Unauthorized: Empty bearer token' });
    return;
  }

  try {
    const decoded = await adminAuth.verifyIdToken(token);
    req.firebaseUser = decoded;
    req.appUser = await getOrCreateFirebaseUser(
      decoded.uid,
      decoded.email ?? '',
      decoded.name ?? undefined
    );
    next();
  } catch (error) {
    console.error('Auth verification failed:', error);
    res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
};

export const requireAdmin = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  if (req.appUser.role !== 'admin') {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return;
  }
  next();
};
