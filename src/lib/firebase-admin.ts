import { initializeApp, getApps, getApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';

const projectId =
  process.env['FIREBASE_PROJECT_ID']?.trim() ||
  process.env['VITE_FIREBASE_PROJECT_ID']?.trim() ||
  '';

export const isFirebaseAdminConfigured = Boolean(projectId);

let adminApp: App | null = null;
if (isFirebaseAdminConfigured) {
  adminApp = getApps().length ? getApp() : initializeApp({ projectId });
}

export const adminAuth: Auth | null = adminApp ? getAuth(adminApp) : null;
