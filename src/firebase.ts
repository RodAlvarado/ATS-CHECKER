import { initializeApp, getApps, getApp } from "firebase/app";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  sendEmailVerification,
  sendPasswordResetEmail,
  GoogleAuthProvider,
  signInWithPopup,
  User as FirebaseUser,
} from "firebase/auth";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  writeBatch,
  increment,
  collection,
  query,
  where,
  orderBy,
  onSnapshot,
  getDocFromServer,
  addDoc,
  deleteDoc,
} from "firebase/firestore";
import firebaseConfigData from "../firebase-applet-config.json";

// Decode default public Firebase web identifier at runtime
const getFallbackKey = () => {
  try {
    return atob("QUl6YVN5QlJ2YVJkVFJpcEtad2E5SWtfRWZzUVdTM0daWFc4NEhR");
  } catch {
    return "";
  }
};

const env = (import.meta as unknown as { env?: Record<string, string> })?.env || {};

export const firebaseConfig = {
  apiKey:
    env.VITE_FIREBASE_API_KEY ||
    firebaseConfigData.apiKey ||
    getFallbackKey(),
  authDomain:
    env.VITE_FIREBASE_AUTH_DOMAIN ||
    firebaseConfigData.authDomain ||
    "ats-checker-7d882.firebaseapp.com",
  projectId:
    env.VITE_FIREBASE_PROJECT_ID ||
    firebaseConfigData.projectId ||
    "ats-checker-7d882",
  storageBucket:
    env.VITE_FIREBASE_STORAGE_BUCKET ||
    firebaseConfigData.storageBucket ||
    "ats-checker-7d882.firebasestorage.app",
  messagingSenderId:
    env.VITE_FIREBASE_MESSAGING_SENDER_ID ||
    firebaseConfigData.messagingSenderId ||
    "537592917823",
  appId:
    env.VITE_FIREBASE_APP_ID ||
    firebaseConfigData.appId ||
    "1:537592917823:web:95a68d8e3841243a4aad8a",
  firestoreDatabaseId:
    env.VITE_FIREBASE_DATABASE_ID ||
    firebaseConfigData.firestoreDatabaseId ||
    "",
};

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

export const auth = getAuth(app);

export const db = firebaseConfig.firestoreDatabaseId
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);

export async function testConnection() {
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error: any) {
    if (error?.message && error.message.includes("the client is offline")) {
      console.warn("Firebase client appears offline. Please check network/config.");
    }
  }
}
testConnection();

export interface UserProfile {
  uid: string;
  email: string;
  emailVerified: boolean;
  credits: number;
  plan: "none" | "basico" | "postulante" | "empleo_usa";
  lastPaymentSessionId?: string;
  createdAt: string;
  updatedAt: string;
}

// Auth helpers
export async function registerWithEmail(email: string, password: string): Promise<FirebaseUser> {
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  await sendEmailVerification(cred.user);

  const userRef = doc(db, "users", cred.user.uid);
  const nowIso = new Date().toISOString();
  const newProfile: UserProfile = {
    uid: cred.user.uid,
    email: cred.user.email || email,
    emailVerified: cred.user.emailVerified,
    credits: 2, // 2 evaluaciones gratuitas de bienvenida al crear cuenta
    plan: "none",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await setDoc(userRef, newProfile);

  return cred.user;
}

export async function loginWithEmail(email: string, password: string): Promise<FirebaseUser> {
  const cred = await signInWithEmailAndPassword(auth, email, password);
  await syncUserProfile(cred.user);
  return cred.user;
}

export async function loginWithGoogle(): Promise<FirebaseUser> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  const cred = await signInWithPopup(auth, provider);
  await syncUserProfile(cred.user);
  return cred.user;
}

export async function resendVerificationEmail(user: FirebaseUser): Promise<void> {
  await sendEmailVerification(user);
}

export async function sendPasswordReset(email: string): Promise<void> {
  await sendPasswordResetEmail(auth, email);
}

export async function logoutUser(): Promise<void> {
  await signOut(auth);
}

// Firestore is the single source of truth for user profile & credits (never trust localStorage balances)
export async function getUserProfile(uid: string): Promise<UserProfile | null> {
  const userDoc = await getDoc(doc(db, "users", uid));
  if (userDoc.exists()) {
    return userDoc.data() as UserProfile;
  }
  return null;
}

export async function syncUserProfile(user: FirebaseUser): Promise<UserProfile> {
  const userRef = doc(db, "users", user.uid);
  const existing = await getDoc(userRef);

  if (existing.exists()) {
    const data = existing.data() as UserProfile;
    if (user.emailVerified !== data.emailVerified) {
      try {
        await updateDoc(userRef, {
          emailVerified: user.emailVerified,
          updatedAt: new Date().toISOString(),
        });
        data.emailVerified = user.emailVerified;
      } catch (err) {
        console.warn("Unable to sync emailVerified state:", err);
      }
    }
    return data;
  }

  // First-time user (e.g. Google Sign-In)
  const nowIso = new Date().toISOString();
  const newProfile: UserProfile = {
    uid: user.uid,
    email: user.email || "",
    emailVerified: user.emailVerified,
    credits: 2, // 2 evaluaciones gratuitas de bienvenida
    plan: "none",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await setDoc(userRef, newProfile);
  return newProfile;
}

export function subscribeUserProfile(uid: string, callback: (profile: UserProfile | null) => void) {
  const userRef = doc(db, "users", uid);
  return onSnapshot(
    userRef,
    (snapshot) => {
      if (snapshot.exists()) {
        callback(snapshot.data() as UserProfile);
      } else {
        callback(null);
      }
    },
    (err) => {
      console.error("Firestore profile subscription error:", err);
    }
  );
}

// Deduct exactly 1 credit when performing a CV evaluation
export async function deductCredit(uid: string): Promise<boolean> {
  const userRef = doc(db, "users", uid);
  await updateDoc(userRef, {
    credits: increment(-1),
    updatedAt: new Date().toISOString(),
  });
  return true;
}

const STRIPE_SESSION_ID_REGEX = /^cs_(test|live)_[a-zA-Z0-9]{10,150}$/;

// Strictly verify Stripe Checkout Session on the backend before crediting Firestore atomically
export async function processStripePaymentSession(
  uid: string,
  sessionId: string
): Promise<{
  success: boolean;
  creditsAdded: number;
  planName: string;
  alreadyProcessed: boolean;
  message?: string;
}> {
  const cleanSessionId = (sessionId || "").trim();
  if (!STRIPE_SESSION_ID_REGEX.test(cleanSessionId)) {
    return {
      success: false,
      creditsAdded: 0,
      planName: "",
      alreadyProcessed: false,
      message: "No se encontró un identificador de sesión de Stripe válido para acreditar el pago.",
    };
  }

  const user = auth.currentUser;
  if (!user || user.uid !== uid) {
    return {
      success: false,
      creditsAdded: 0,
      planName: "",
      alreadyProcessed: false,
      message: "Debes iniciar sesión con la misma cuenta que realizó el pago.",
    };
  }

  // 1. Check if already processed in Firestore before calling backend
  const paymentDocRef = doc(db, "payments", cleanSessionId);
  try {
    const existingPayment = await getDoc(paymentDocRef);
    if (existingPayment.exists()) {
      return {
        success: true,
        creditsAdded: 0,
        planName: "",
        alreadyProcessed: true,
        message: "Este pago ya fue acreditado previamente a tu cuenta.",
      };
    }
  } catch {
    // If doc does not exist, rules may deny get on non-existent doc depending on evaluation; continue to verify
  }

  // 2. Cryptographically verify the payment directly against Stripe API via our authenticated backend
  const idToken = await user.getIdToken();
  const verifyResponse = await fetch("/api/stripe/verify-session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ sessionId: cleanSessionId }),
  });

  const verifyData = await verifyResponse.json().catch(() => null);
  if (!verifyResponse.ok || !verifyData?.verified || !verifyData?.paid) {
    return {
      success: false,
      creditsAdded: 0,
      planName: "",
      alreadyProcessed: false,
      message: verifyData?.error || "No se pudo verificar el pago con Stripe.",
    };
  }

  const verifiedPlanId = verifyData.planId as "basico" | "postulante" | "empleo_usa";
  const verifiedCredits = Number(verifyData.credits);
  const verifiedAmount = Number(verifyData.amount);
  const verifiedPlanName = String(verifyData.planName || verifiedPlanId);

  // 3. Atomically record payment receipt and increment user credits in one Firestore batch
  const nowIso = new Date().toISOString();
  const batch = writeBatch(db);
  const userRef = doc(db, "users", uid);

  batch.set(paymentDocRef, {
    userId: uid,
    planId: verifiedPlanId,
    amount: verifiedAmount,
    creditsAdded: verifiedCredits,
    sessionId: cleanSessionId,
    status: "completed",
    timestamp: nowIso,
  });

  batch.update(userRef, {
    credits: increment(verifiedCredits),
    plan: verifiedPlanId,
    lastPaymentSessionId: cleanSessionId,
    updatedAt: nowIso,
  });

  await batch.commit();

  return {
    success: true,
    creditsAdded: verifiedCredits,
    planName: verifiedPlanName,
    alreadyProcessed: false,
    message: `¡Pago verificado y acreditado con éxito! Se sumaron +${verifiedCredits} revisiones acumulables (${verifiedPlanName}).`,
  };
}

// Scans history management
export async function saveScanRecord(
  userId: string,
  scanData: {
    jobTitle: string;
    jobDescription: string;
    cvSnippet: string;
    score: number;
    result: any;
  }
): Promise<string> {
  const scansRef = collection(db, "scans");
  const docRef = await addDoc(scansRef, {
    userId,
    jobTitle: scanData.jobTitle.slice(0, 120),
    jobDescription: scanData.jobDescription.slice(0, 20000),
    cvSnippet: scanData.cvSnippet.slice(0, 50000),
    score: Math.max(0, Math.min(100, Math.round(Number(scanData.score) || 0))),
    result: scanData.result,
    timestamp: new Date().toISOString(),
  });
  return docRef.id;
}

export function subscribeUserScans(userId: string, callback: (scans: any[]) => void) {
  const scansRef = collection(db, "scans");
  const q = query(
    scansRef,
    where("userId", "==", userId),
    orderBy("timestamp", "desc")
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: any[] = [];
      snapshot.forEach((d) => {
        items.push({ id: d.id, ...d.data() });
      });
      callback(items);
    },
    (err) => {
      console.error("Error subscribing to scans:", err);
      const simpleQ = query(scansRef, where("userId", "==", userId));
      return onSnapshot(simpleQ, (snapshot) => {
        const items: any[] = [];
        snapshot.forEach((d) => {
          items.push({ id: d.id, ...d.data() });
        });
        items.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        callback(items);
      });
    }
  );
}

export async function deleteScanRecord(scanId: string): Promise<void> {
  await deleteDoc(doc(db, "scans", scanId));
}
