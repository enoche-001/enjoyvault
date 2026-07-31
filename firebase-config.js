// Shared Firebase initialization for the vault app.
// Loaded as a module by every page: import { auth, db, IMGBB_API_KEY } from './firebase-config.js'

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyC-mgFHlVaGXdD7ueyghDA3sBA1nHyNtO4",
  authDomain: "enjoy-a73a8.firebaseapp.com",
  projectId: "enjoy-a73a8",
  storageBucket: "enjoy-a73a8.firebasestorage.app",
  messagingSenderId: "468341987336",
  appId: "1:468341987336:web:0940d335b5b572465999bd"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

// Persistent local cache (IndexedDB): entries already seen load instantly from
// disk on the next visit instead of waiting on a fresh network round-trip, and
// still stay live-updated via onSnapshot once the network catches up. Works
// across multiple tabs of the same browser.
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});

// Your ImgBB API key — used to upload photos and get back a hosted URL.
export const IMGBB_API_KEY = "e77f866b202faec034d5307eae323cf6";

// Decodes an image file once, then produces one compressed JPEG Blob per
// requested size variant — e.g. a small feed-grid thumbnail and a larger
// full-viewer image — each generated straight from the original pixels.
// This matters: generating the thumbnail from the original (instead of by
// re-compressing the already-compressed display image, or by reusing
// ImgBB's own re-encoded thumb/medium) is what keeps it looking sharp for
// its size instead of soft/blurry — every extra JPEG re-encode of an
// already-lossy image compounds quality loss, it doesn't undo it.
function compressImageVariants(file, variants) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onload = (e) => { img.src = e.target.result; };
    reader.onerror = reject;
    img.onload = () => {
      const results = {};
      let pending = variants.length;
      variants.forEach(({ key, maxDim, quality }) => {
        let { width, height } = img;
        if (width > height && width > maxDim) { height *= maxDim / width; width = maxDim; }
        else if (height > maxDim) { width *= maxDim / height; height = maxDim; }
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        canvas.toBlob((blob) => {
          results[key] = blob;
          if (--pending === 0) resolve(results);
        }, 'image/jpeg', quality);
      });
    };
    img.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// Produces both derivatives for one uploaded photo: a small, fast-loading,
// still-sharp thumbnail for the feed grid, and a larger image for the
// full-screen viewer. thumbMaxDim/thumbQuality default to a size that
// looks crisp on a phone-width feed card without being heavy to download.
export function compressImage(file, maxDim = 1600, quality = 0.85, thumbMaxDim = 640, thumbQuality = 0.82) {
  return compressImageVariants(file, [
    { key: 'display', maxDim, quality },
    { key: 'thumb', maxDim: thumbMaxDim, quality: thumbQuality }
  ]);
}

// Uploads one image blob to ImgBB and returns its hosted URL. Tags the
// thrown error with `.rateLimited = true` when the failure looks like
// ImgBB's per-minute rate limit (HTTP 429, or an error message that
// mentions "rate limit"/"too many") so callers can retry those more
// patiently than a genuine, non-recoverable failure.
async function uploadOne(blob) {
  const formData = new FormData();
  formData.append('image', blob);
  const res = await fetch(`https://api.imgbb.com/1/upload?key=${IMGBB_API_KEY}`, {
    method: 'POST',
    body: formData
  });
  let data;
  try {
    data = await res.json();
  } catch {
    const err = new Error(`ImgBB: HTTP ${res.status}`);
    err.rateLimited = res.status === 429;
    throw err;
  }
  if (!data.success) {
    const msg = (data.error && data.error.message) || `HTTP ${res.status}`;
    const err = new Error(`ImgBB: ${msg}`);
    err.rateLimited = res.status === 429 || /rate limit|too many/i.test(msg);
    throw err;
  }
  return data.data.url;
}

// Wraps uploadOne with a patient retry loop instead of failing the photo
// the first time ImgBB hiccups. This is what fixes bulk uploads stalling
// partway through: instead of one rate-limited request killing that photo,
// we back off and try again, waiting longer each time, until it goes
// through. `onRetry(attempt, waitMs)` lets the caller show "waiting to
// retry…" in the UI instead of the upload silently sitting there.
async function uploadOneRetrying(blob, onRetry) {
  const MAX_ATTEMPTS = 12; // with the backoff below, this spans ~10+ minutes worst case
  let waitMs = 2000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await uploadOne(blob);
    } catch (err) {
      const isLastAttempt = attempt >= MAX_ATTEMPTS;
      // A non-rate-limit error (bad file, no network at all, etc.) still
      // gets a couple of quick retries in case it was a one-off blip, but
      // doesn't get the full patient treatment a rate limit does.
      if (isLastAttempt || (!err.rateLimited && attempt >= 3)) throw err;
      if (onRetry) onRetry(attempt, waitMs);
      await sleep(waitMs);
      waitMs = Math.min(Math.round(waitMs * 1.7), 30000); // cap the wait at 30s
    }
  }
}

// Uploads both derivatives (thumb + display) for one photo. Two requests
// instead of one, but each is small/fast, and it's what makes the feed grid
// load quickly *and* look sharp instead of picking one or the other. A
// short gap between the two keeps a big batch further from ImgBB's
// per-minute rate limit now that every photo is two requests, not one.
// Both requests are retried patiently (see uploadOneRetrying) so a rate
// limit mid-batch pauses and resumes instead of dropping the photo.
export async function uploadToImgBB(variants, onRetry) {
  const thumbUrl = await uploadOneRetrying(variants.thumb, onRetry);
  await sleep(150);
  const url = await uploadOneRetrying(variants.display, onRetry);
  return { url, thumbUrl };
}

// Small delay helper — used to space out back-to-back ImgBB uploads so a
// big batch doesn't trip its per-minute rate limit.
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
export function generateToken(length = 24) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  const arr = new Uint32Array(length);
  crypto.getRandomValues(arr);
  for (let i = 0; i < length; i++) out += chars[arr[i] % chars.length];
  return out;
}

// =====================================================================
// Admin login (password-only, no email)
// =====================================================================
// Change this to whatever you want your login password to be. This is
// the ONLY place in the code where it lives.
//
// IMPORTANT: if you change this, you must also update the matching hash
// stored in Firestore at config/security (see SETUP.md) — the two have
// to match or login will stop working. There's a helper at the bottom
// of index.html's console instructions for regenerating that hash.
export const ADMIN_PASSWORD = "0602";

// Turns a password into a SHA-256 hex hash using the browser's built-in
// Web Crypto API (no library needed). Used so the real password is never
// sent to Firestore — only proof that you know it.
export async function hashPassword(pw) {
  const enc = new TextEncoder().encode(pw);
  const buf = await crypto.subtle.digest('SHA-256', enc);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Every page (login, dashboard, guest) needs an anonymous Firebase Auth
// session for Firestore's rules to allow any read/write at all — this
// resolves once that session exists, signing in if needed.
export function ensureAnonAuth() {
  return new Promise((resolve, reject) => {
    const unsub = onAuthStateChanged(auth, (user) => {
      unsub();
      if (user) { resolve(user); return; }
      signInAnonymously(auth).then(cred => resolve(cred.user)).catch(reject);
    });
  });
}

// Local flag so the dashboard/login pages know this device already proved
// the password without re-checking Firestore on every page load. This is
// just a UX shortcut — the real gate for reads/writes is the adminSessions
// document checked by the Firestore rules.
const ADMIN_FLAG_KEY = 'enjoyVault_admin_v1';
const HIDDEN_AT_KEY = 'enjoyVault_hiddenAt_v1';
const LOCK_AFTER_MS = 20000; // re-ask for passkey after 20s in the background

// sessionStorage (not localStorage) on purpose: it survives a page refresh
// within the same tab/app instance, but is cleared once the tab/app is
// actually closed. On top of that, HIDDEN_AT_KEY tracks when the app was
// last sent to the background (see markAppHidden, wired up via
// visibilitychange in dashboard.html) so a short app-switch doesn't log
// you out, but stepping away for 20+ seconds does.
export function setAdminSession() {
  sessionStorage.setItem(ADMIN_FLAG_KEY, '1');
  sessionStorage.removeItem(HIDDEN_AT_KEY);
}
export function isAdminSession() {
  const hiddenAt = sessionStorage.getItem(HIDDEN_AT_KEY);
  if (hiddenAt && Date.now() - Number(hiddenAt) > LOCK_AFTER_MS) {
    clearAdminSession();
    return false;
  }
  return sessionStorage.getItem(ADMIN_FLAG_KEY) === '1';
}
export function clearAdminSession() {
  sessionStorage.removeItem(ADMIN_FLAG_KEY);
  sessionStorage.removeItem(HIDDEN_AT_KEY);
}
// Call when the page/app goes into the background (tab switch, app
// minimized, screen locked). Does nothing if not currently logged in.
export function markAppHidden() {
  if (sessionStorage.getItem(ADMIN_FLAG_KEY) === '1') {
    sessionStorage.setItem(HIDDEN_AT_KEY, String(Date.now()));
  }
}
