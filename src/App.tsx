import React, { useState, useEffect, useRef } from "react";
import {
  Camera,
  FileSpreadsheet,
  Download,
  ScanLine,
  CheckCircle,
  ChevronRight,
  Settings,
  Loader2,
  ArrowLeft,
  Trash2,
  Edit3,
  FileText,
  UploadCloud,
  Key,
  XCircle,
  AlertCircle,
  Archive,
  Building2,
  MapPin,
  Microscope,
  Activity,
  Scan,
  Briefcase,
  Bone,
  Smile,
  Zap,
  Files,
  Radio,
  MoreVertical,
  LogOut,
  User,
  Clock,
  ChevronDown,
  ChevronUp,
  Shield,
  Mail,
  Lock,
  ArrowRight,
  UserPlus,
  LogIn,
} from "lucide-react";
import * as XLSX from "xlsx";
import PizZip from "pizzip";
import Docxtemplater from "docxtemplater";
import { saveAs } from "file-saver";
import { GoogleGenerativeAI } from "@google/generative-ai";

// Firebase imports
import { auth, db } from "./firebase";
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  createUserWithEmailAndPassword,
  updateProfile,
  updatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider,
  signOut,
  User as FirebaseUser,
} from "firebase/auth";
import {
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  deleteDoc,
  deleteField,
  onSnapshot,
  serverTimestamp,
  Bytes,
  query,
  orderBy,
  limit,
  getCountFromServer,
} from "firebase/firestore";

// --- CONFIGURATION ---
const DB_NAME = "RayScanDB";
const DB_VERSION = 1;
const STORE_NAME = "templates";

// --- INDEXED DB HELPERS ---
const openDB = (): Promise<IDBDatabase> => {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event: any) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "type" });
      }
    };
    request.onsuccess = (event: any) => resolve(event.target.result);
    request.onerror = (event) => reject(event);
  });
};

// Legacy: templates used to be stored only in this browser. Read once to
// migrate them into the signed-in user's account, then cleared.
const getLegacyTemplatesFromDB = async () => {
  const idb = await openDB();
  return new Promise<{ type: string; name: string; buffer: ArrayBuffer }[]>(
    (resolve) => {
      const tx = idb.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve([]);
    }
  );
};

const clearLegacyTemplatesDB = async () => {
  const idb = await openDB();
  const tx = idb.transaction(STORE_NAME, "readwrite");
  tx.objectStore(STORE_NAME).clear();
};

// --- PER-USER TEMPLATE STORAGE (Firestore) ---
// Firestore documents max out at 1 MiB, so each template file is split into
// ~900 KB chunks: users/{uid}/templates/{type} holds the name and chunk count,
// users/{uid}/templates/{type}/chunks/{i} holds the bytes.
const TEMPLATE_CHUNK_SIZE = 900 * 1024;

const saveTemplateToFirestore = async (
  uid: string,
  type: string,
  name: string,
  buffer: ArrayBuffer
) => {
  const bytes = new Uint8Array(buffer);
  const chunkCount = Math.max(1, Math.ceil(bytes.length / TEMPLATE_CHUNK_SIZE));
  const templateRef = doc(db, "users", uid, "templates", type);
  const chunksRef = collection(templateRef, "chunks");

  for (let i = 0; i < chunkCount; i++) {
    const slice = bytes.slice(
      i * TEMPLATE_CHUNK_SIZE,
      (i + 1) * TEMPLATE_CHUNK_SIZE
    );
    await setDoc(doc(chunksRef, String(i)), {
      data: Bytes.fromUint8Array(slice),
    });
  }
  await setDoc(templateRef, {
    name,
    chunkCount,
    size: bytes.length,
    updatedAt: serverTimestamp(),
  });

  // Remove leftover chunks from a previous, larger version of this template
  const existing = await getDocs(chunksRef);
  await Promise.all(
    existing.docs
      .filter((d) => Number(d.id) >= chunkCount)
      .map((d) => deleteDoc(d.ref))
  );
};

const loadTemplatesFromFirestore = async (uid: string) => {
  const metaSnap = await getDocs(collection(db, "users", uid, "templates"));
  const results = await Promise.all(
    metaSnap.docs.map(async (metaDoc) => {
      const meta = metaDoc.data();
      const chunkCount: number = meta.chunkCount || 0;
      const chunkSnap = await getDocs(collection(metaDoc.ref, "chunks"));
      const chunks = chunkSnap.docs
        .filter((d) => Number(d.id) < chunkCount)
        .sort((a, b) => Number(a.id) - Number(b.id))
        .map((d) => (d.data().data as Bytes).toUint8Array());
      if (chunks.length !== chunkCount) return null; // incomplete upload
      const total = chunks.reduce((sum, c) => sum + c.length, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      chunks.forEach((c) => {
        merged.set(c, offset);
        offset += c.length;
      });
      return {
        type: metaDoc.id,
        name: meta.name as string,
        buffer: merged.buffer as ArrayBuffer,
      };
    })
  );
  return results.filter(
    (t): t is { type: string; name: string; buffer: ArrayBuffer } => t !== null
  );
};

const deleteTemplateFromFirestore = async (uid: string, type: string) => {
  const templateRef = doc(db, "users", uid, "templates", type);
  await deleteDoc(templateRef);
  const chunkSnap = await getDocs(collection(templateRef, "chunks"));
  await Promise.all(chunkSnap.docs.map((d) => deleteDoc(d.ref)));
};

// --- TYPES ---
type InspectionType =
  | "dental"
  | "general"
  | "analytical"
  | "fluoroscope"
  | "ct"
  | "cabinet"
  | "bone_density"
  | "industrial"
  | "cbct"
  | "panoramic"
  | "combination_rf"
  | "accelerator"
  | "non_mqsa";

type Machine = {
  id: string;
  fullDetails: string;
  make: string;
  model: string;
  serial: string;
  type: string;
  inspectionType: InspectionType;
  location: string;
  registrantName: string;
  entityId: string;
  data: { [key: string]: string };
  isComplete: boolean;
  // ISO time the machine was first completed. Kept when the inspection is
  // later updated; cleared by Undo Complete All. Absent on older machines.
  completedAt?: string;
};

// When a machine is marked complete, keep the time it was first completed
const getCompletedAt = (machine: Machine | undefined) =>
  machine?.isComplete && machine.completedAt
    ? machine.completedAt
    : new Date().toISOString();

// --- HELPER FUNCTIONS ---
const fileToGenerativePart = async (file: File) => {
  const base64EncodedDataPromise = new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve((reader.result as string).split(",")[1]);
    reader.readAsDataURL(file);
  });
  return {
    inlineData: {
      data: (await base64EncodedDataPromise) as string,
      mimeType: file.type,
    },
  };
};

const parseExcel = (file: File, callback: (data: any[]) => void) => {
  const reader = new FileReader();
  reader.onload = (evt) => {
    const arrayBuffer = evt.target?.result;
    const wb = XLSX.read(arrayBuffer, { type: "array" });
    const wsname = wb.SheetNames[0];
    const ws = wb.Sheets[wsname];
    const rawData = XLSX.utils.sheet_to_json(ws, { header: 1 }) as any[][];
    let headerRowIndex = -1;
    for (let i = 0; i < Math.min(20, rawData.length); i++) {
      if (
        rawData[i] &&
        rawData[i].some(
          (cell: any) => cell && cell.toString().includes("Inspection Number")
        )
      ) {
        headerRowIndex = i;
        break;
      }
    }
    if (headerRowIndex === -1) {
      alert("Could not find header row 'Inspection Number'.");
      return;
    }
    const data = XLSX.utils.sheet_to_json(ws, { range: headerRowIndex });
    callback(data);
  };
  reader.readAsArrayBuffer(file);
};

const createWordDoc = (
  templateBuffer: ArrayBuffer,
  data: any,
  filename: string
) => {
  try {
    const zip = new PizZip(templateBuffer);
    const doc = new Docxtemplater(zip, {
      paragraphLoop: true,
      linebreaks: true,
      nullGetter: () => "",
    });
    doc.render(data);
    const out = doc.getZip().generate({
      type: "blob",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    saveAs(out, filename);
  } catch (error) {
    console.error(error);
    alert("Error generating document. Check your template tags!");
  }
};

// --- STEP CONFIGURATIONS ---
// A step is a scatter measurement when its name or field mentions scatter,
// operator, or 6 ft / 6 foot / six foot. These use the scatter scan prompt.
const SCATTER_PATTERN = /scatter|operator|\b6\s*-?\s*f(oo)?t|six[\s_-]*f(oo)?t/i;
const isScatterStep = (step: { label?: string; fields?: string[] }) =>
  SCATTER_PATTERN.test(step.label || "") ||
  (step.fields || []).some((f) => SCATTER_PATTERN.test(f));

// Scatter fields the downloaded doc fills with "<1" when left empty (see the
// "<1" defaults in generateDoc). The form shows a greyed-out "<1" in them.
// Keep the two lists in step.
const SCATTER_LT1_FIELDS: Partial<Record<InspectionType, string[]>> = {
  dental: ["operator location"],
  cbct: ["operator location"],
  panoramic: ["operator location"],
  general: ["g6_scatter"], // operator only; 6ft (g5) has no default
  analytical: ["scatter_6ft", "scatter_operator"],
  bone_density: ["scatter_6ft", "scatter_operator"],
  industrial: ["scatter_6ft", "scatter_operator"],
  ct: ["operator_scatter"],
  cabinet: ["entrance", "exit", "operator_scatter"],
  accelerator: ["door_scatter", "console_scatter"],
  non_mqsa: ["six_foot_input", "six_foot_output", "operator"], // cabinet subtype
};

const DENTAL_STEPS = [
  {
    id: "scan1",
    label: "1. Technique Scan",
    desc: "Order: kVp, Dose, Time, HVL",
    indices: ["kvp", "mR", "time", "hvl"],
    fields: ["kvp", "mR1", "time1", "hvl"],
    scanType: "screen",
  },
  {
    id: "scan2",
    label: "2. Reproducibility",
    desc: "Order: Dose (2nd), Time (3rd)",
    fields: ["mR2", "time2"],
    indices: ["mR", "time"],
    scanType: "screen",
  },
  {
    id: "scan3",
    label: "3. Reproducibility",
    desc: "Order: Dose (2nd), Time (3rd)",
    fields: ["mR3", "time3"],
    indices: ["mR", "time"],
    scanType: "screen",
  },
  {
    id: "scan4",
    label: "4. Reproducibility",
    desc: "Order: Dose (2nd), Time (3rd)",
    fields: ["mR4", "time4"],
    indices: ["mR", "time"],
    scanType: "screen",
  },
  {
    id: "scan5",
    label: "5. Scatter (6ft)",
    desc: "Order: Dose (2nd)",
    fields: ["6 foot"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "scan6",
    label: "6. Scatter (Operator)",
    desc: "Order: Dose (2nd)",
    fields: ["operator location"],
    indices: ["mR"],
    scanType: "screen",
  },
];

const GENERAL_STEPS = [
  {
    id: "g1",
    label: "1. Linearity (Low)",
    desc: "Exp 1",
    settingsGroup: "g1",
    showSettings: true,
    defaultPresets: { kvp: "70", mas: "10", time: "" },
    indices: ["kvp", "mR", "time", "fields"],
    fields: ["g1_kvp", "g1_mr", "g1_time"],
    scanType: "screen",
  },
  {
    id: "g2a",
    label: "2. Reproducibility (1/4)",
    desc: "Exp 2",
    settingsGroup: "g2",
    showSettings: true,
    defaultPresets: { kvp: "70", mas: "16", time: "" },
    indices: ["kvp", "mR", "time"],
    fields: ["g2a_kvp", "g2a_mr", "g2a_time"],
    scanType: "screen",
  },
  {
    id: "g2b",
    label: "2. Reproducibility (2/4)",
    desc: "Exp 3",
    settingsGroup: "g2",
    showSettings: false,
    indices: ["kvp", "mR", "time"],
    fields: ["g2b_kvp", "g2b_mr", "g2b_time"],
    scanType: "screen",
  },
  {
    id: "g2c",
    label: "2. Reproducibility (3/4)",
    desc: "Exp 4",
    settingsGroup: "g2",
    showSettings: false,
    indices: ["kvp", "mR", "time"],
    fields: ["g2c_kvp", "g2c_mr", "g2c_time"],
    scanType: "screen",
  },
  {
    id: "g2d",
    label: "2. Reproducibility (4/4)",
    desc: "Exp 5",
    settingsGroup: "g2",
    showSettings: false,
    indices: ["kvp", "mR", "time"],
    fields: ["g2d_kvp", "g2d_mr", "g2d_time"],
    scanType: "screen",
  },
  {
    id: "g3",
    label: "3. Linearity (High)",
    desc: "Exp 6",
    settingsGroup: "g3",
    showSettings: true,
    defaultPresets: { kvp: "70", mas: "20", time: "" },
    indices: ["kvp", "mR", "time"],
    fields: ["g3_kvp", "g3_mr", "g3_time"],
    scanType: "screen",
  },
  {
    id: "g4",
    label: "4. HVL Check",
    desc: "Exp 7",
    settingsGroup: "g4",
    showSettings: true,
    defaultPresets: { kvp: "90", mas: "40", time: null },
    indices: ["kvp", "hvl"],
    fields: ["g4_kvp", "g4_hvl"],
    scanType: "screen",
  },
  {
    id: "g5",
    label: "5. Scatter (6ft)",
    desc: "Exp 8",
    settingsGroup: "g4",
    showSettings: false,
    indices: ["mR"],
    fields: ["g5_scatter"],
    scanType: "screen",
  },
  {
    id: "g6",
    label: "6. Scatter (Operator)",
    desc: "Exp 9",
    settingsGroup: "g4",
    showSettings: false,
    indices: ["mR"],
    fields: ["g6_scatter"],
    scanType: "screen",
  },
];

const ANALYTICAL_STEPS = [
  {
    id: "a1",
    label: "1. Scatter (6ft)",
    desc: "Order: Dose",
    fields: ["scatter_6ft"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "a2",
    label: "2. Scatter (Operator)",
    desc: "Order: Dose",
    fields: ["scatter_operator"],
    indices: ["mR"],
    scanType: "screen",
  },
];

const BONE_DENSITY_STEPS = [
  {
    id: "bd1",
    label: "1. Scatter (6ft)",
    desc: "Order: Dose (Default <1)",
    fields: ["scatter_6ft"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "bd2",
    label: "2. Scatter (Operator)",
    desc: "Order: Dose (Default <1)",
    fields: ["scatter_operator"],
    indices: ["mR"],
    scanType: "screen",
  },
];

const INDUSTRIAL_STEPS = [
  {
    id: "i1",
    label: "1. Scatter (6ft)",
    desc: "Order: Dose (Default <1)",
    fields: ["scatter_6ft"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "i2",
    label: "2. Scatter (Operator)",
    desc: "Order: Dose (Default <1)",
    fields: ["scatter_operator"],
    indices: ["mR"],
    scanType: "screen",
  },
];

const CBCT_STEPS = [
  {
    id: "cbct1",
    label: "1. Scatter (6ft)",
    desc: "Order: Dose",
    fields: ["6 foot"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "cbct2",
    label: "2. Scatter (Operator)",
    desc: "Order: Dose (Default <1)",
    fields: ["operator location"],
    indices: ["mR"],
    scanType: "screen",
  },
];

const PANORAMIC_STEPS = [
  {
    id: "pano1",
    label: "1. Scatter (6ft)",
    desc: "Order: Dose",
    fields: ["6 foot"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "pano2",
    label: "2. Scatter (Operator)",
    desc: "Order: Dose (Default <1)",
    fields: ["operator location"],
    indices: ["mR"],
    scanType: "screen",
  },
];

const FLUORO_STEPS = [
  {
    id: "f1",
    label: "1. Max Exposure & HVL (Standard)",
    desc: "RaySafe: Measure kVp, Rate & HVL.",
    showSettings: true,
    settingsGroup: "f1",
    defaultPresets: { mas: "Manual mA", kvp: "120", time: null },
    fields: ["kvp", "r/min", "hvl"],
    indices: ["kvp", "mR", "hvl"],
    scanType: "screen",
  },
  {
    id: "f3",
    label: "Physicist Report Data",
    desc: "Scan the previous report for the physicist's name and date.",
    isManualEntry: false,
    scanType: "document",
    fields: ["pname", "pdate"],
    indices: ["pname", "pdate"],
  },
];

const CT_STEPS = [
  {
    id: "ct1",
    label: "1. Technique Data",
    desc: "Manual Entry (Time, kVp, mA/mAs)",
    isManualEntry: true,
    fields: ["time", "kvp", "ma", "mas"],
    indices: [] as string[],
    scanType: "screen",
  },
  {
    id: "ct2",
    label: "2. Scatter (Operator)",
    desc: "Scan Dose (Usually <1)",
    fields: ["operator_scatter"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "ct3",
    label: "3. Physicist Info",
    desc: "Scan report for Name & Date (no data needed).",
    isManualEntry: false,
    scanType: "document",
    fields: ["pname", "pdate"],
    indices: ["pname", "pdate"],
  },
];

const CABINET_STEPS = [
  {
    id: "cab1",
    label: "1. Entrance Scatter",
    desc: "Scan Dose (Default <1)",
    fields: ["entrance"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "cab2",
    label: "2. Exit Scatter",
    desc: "Scan Dose (Default <1)",
    fields: ["exit"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "cab3",
    label: "3. Operator Scatter",
    desc: "Scan Dose (Default <1)",
    fields: ["operator_scatter"],
    indices: ["mR"],
    scanType: "screen",
  },
];

// --- HLC STEPS (Dynamic Additions) ---
const FLUORO_BOOST_MEASURE_STEP = {
  id: "f1_boost",
  label: "1b. Max Exposure (Boost)",
  desc: "Set Boost mA. Measure kVp & Rate.",
  showSettings: true,
  settingsGroup: "f1_boost",
  defaultPresets: { mas: "Boost mA", kvp: "120", time: null },
  fields: ["kvp_boost", "r/min_boost"],
  indices: ["kvp", "mR"],
  scanType: "screen",
};

const ACCELERATOR_STEPS = [
  {
    id: "acc1",
    label: "1. Door Scatter",
    desc: "Order: Dose",
    fields: ["door_scatter"],
    indices: ["mR"],
    scanType: "screen",
  },
  {
    id: "acc2",
    label: "2. Console Scatter",
    desc: "Order: Dose",
    fields: ["console_scatter"],
    indices: ["mR"],
    scanType: "screen",
  },
];

// Non-MQSA Standard Steps - Phantom exposures (4)
const NON_MQSA_STANDARD_PHANTOM_STEPS = [
  {
    id: "nmqsa_phantom1",
    label: "1. Phantom Exposure 1",
    desc: "Order: kVp, mAs, Dose, Time",
    fields: ["phantom_kvp1", "phantom_mas1", "phantom_R1", "phantom_time1"],
    indices: ["kvp", "mas", "mR", "time"],
    scanType: "screen",
  },
  {
    id: "nmqsa_phantom2",
    label: "2. Phantom Exposure 2",
    desc: "Order: kVp, mAs, Dose, Time",
    fields: ["phantom_kvp2", "phantom_mas2", "phantom_R2", "phantom_time2"],
    indices: ["kvp", "mas", "mR", "time"],
    scanType: "screen",
  },
  {
    id: "nmqsa_phantom3",
    label: "3. Phantom Exposure 3",
    desc: "Order: kVp, mAs, Dose, Time",
    fields: ["phantom_kvp3", "phantom_mas3", "phantom_R3", "phantom_time3"],
    indices: ["kvp", "mas", "mR", "time"],
    scanType: "screen",
  },
  {
    id: "nmqsa_phantom4",
    label: "4. Phantom Exposure 4",
    desc: "Order: kVp, mAs, Dose, Time",
    fields: ["phantom_kvp4", "phantom_mas4", "phantom_R4", "phantom_time4"],
    indices: ["kvp", "mas", "mR", "time"],
    scanType: "screen",
  },
];

// Non-MQSA Standard Steps - Manual exposures (4)
const NON_MQSA_STANDARD_MANUAL_STEPS = [
  {
    id: "nmqsa_manual1",
    label: "5. Manual Exposure 1",
    desc: "Order: kVp, HVL",
    fields: ["manual_kvp1", "manual_hvl1"],
    indices: ["kvp", "hvl"],
    scanType: "screen",
    showSettings: true,
    settingsGroup: "nmqsa_m1", // Added settingsGroup
    defaultPresets: { kvp: "25", mas: "" }, // Added defaultPresets
  },
  {
    id: "nmqsa_manual2",
    label: "6. Manual Exposure 2",
    desc: "Order: kVp, HVL",
    fields: ["manual_kvp2", "manual_hvl2"],
    indices: ["kvp", "hvl"],
    scanType: "screen",
    showSettings: true,
    settingsGroup: "nmqsa_m2",
    defaultPresets: { kvp: "27", mas: "" },
  },
  {
    id: "nmqsa_manual3",
    label: "7. Manual Exposure 3",
    desc: "Order: kVp, HVL",
    fields: ["manual_kvp3", "manual_hvl3"],
    indices: ["kvp", "hvl"],
    scanType: "screen",
    showSettings: true,
    settingsGroup: "nmqsa_m3",
    defaultPresets: { kvp: "29", mas: "" },
  },
  {
    id: "nmqsa_manual4",
    label: "8. Manual Exposure 4",
    desc: "Order: kVp, HVL",
    fields: ["manual_kvp4", "manual_hvl4"],
    indices: ["kvp", "hvl"],
    scanType: "screen",
    showSettings: true,
    settingsGroup: "nmqsa_m4",
    defaultPresets: { kvp: "31", mas: "" },
  },
];

// Non-MQSA Stereotactic Steps
const NON_MQSA_STEREO_STEPS = [
  {
    id: "nmqsa_stereo1",
    label: "1. Stereo Exposure 1",
    desc: "Order: kVp, HVL",
    fields: ["stereo_kvp1", "stereo_hvl1"],
    indices: ["kvp", "hvl"],
    scanType: "screen",
    showSettings: true,
    settingsGroup: "nmqsa_s1",
    defaultPresets: { kvp: "28", mas: "" },
  },
  {
    id: "nmqsa_stereo2",
    label: "2. Stereo Exposure 2",
    desc: "Order: kVp, HVL",
    fields: ["stereo_kvp2", "stereo_hvl2"],
    indices: ["kvp", "hvl"],
    scanType: "screen",
    showSettings: true,
    settingsGroup: "nmqsa_s2",
    defaultPresets: { kvp: "31", mas: "" },
  },
];

// Non-MQSA Cabinet Steps
const NON_MQSA_CABINET_STEPS = [
  {
    id: "nmqsa_cab1",
    label: "1. Input Doorway Scatter",
    desc: "Order: Dose",
    fields: ["six_foot_input"],
    indices: ["mR"],
    scanType: "screen",
    defaultValue: "<1",
  },
  {
    id: "nmqsa_cab2",
    label: "2. Exit Doorway Scatter",
    desc: "Order: Dose",
    fields: ["six_foot_output"],
    indices: ["mR"],
    scanType: "screen",
    defaultValue: "<1",
  },
  {
    id: "nmqsa_cab3",
    label: "3. Operator Location Scatter",
    desc: "Order: Dose",
    fields: ["operator"],
    indices: ["mR"],
    scanType: "screen",
    defaultValue: "<1",
  },
];

// --- COMPLIANCE CHECKS ---
// Intraoral dental: NAC 459.580.  General radiographic (stationary, mobile,
// U-arm): NAC 459.622 and 459.624.  Both use the same tolerances:
//  - kVp within 10% and exposure time within 20% of the indicated value
//    (absent manufacturer specifications), checked on every exposure.
//  - Timer reproducibility, four tests at identical settings <= 0.5 s:
//    T_avg >= 5 * (T_max - T_min)  ->  (T_max - T_min) <= 0.2 * T_avg
//  - Exposure reproducibility, four exposures at identical technique:
//    E_avg >= 5 * (E_max - E_min)  ->  (E_max - E_min) <= 0.2 * E_avg
//  - General rad only, linearity (NAC 459.622(7)): average mR/mAs at two
//    techniques: |X1 - X2| <= 0.10 * (X1 + X2), checked for every pair.
const KVP_TOLERANCE = 0.1;
const TIME_TOLERANCE = 0.2;
const REPRO_FACTOR = 0.2; // 1/5 per the T >= 5(Tmax-Tmin) / E >= 5(Emax-Emin) rule
const TIMER_REPRO_MAX_SEC = 0.5;
const LINEARITY_FACTOR = 0.1;
const MS_THRESHOLD = 5; // time values above this are milliseconds

// 21 CFR 1020.30(m)(1) Table 1 (adopted by NAC 459.564(5)): minimum HVL in
// mm Al by measured kVp, with linear interpolation between listed points.
//   Specified Dental Systems: intraoral dental made after Dec 1, 1980
//   I - Other X-Ray Systems:  intraoral dental made on/before Dec 1, 1980, and
//                             all other systems made before June 10, 2006
//   II - Other X-Ray Systems: non-intraoral systems made on/after June 10, 2006
// The app doesn't know the manufacture date, so an HVL between the newer and
// older limits is a *possible* discrepancy; below both it fails for any age.
const HVL_TABLE_KVP = [30, 40, 50, 51, 60, 70, 71, 80, 90, 100, 110, 120, 130, 140, 150];
const HVL_MIN_SPECIFIED_DENTAL = [1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 2.1, 2.3, 2.5, 2.7, 3.0, 3.2, 3.5, 3.8, 4.1];
const HVL_MIN_OTHER_I = [0.3, 0.4, 0.5, 1.2, 1.3, 1.5, 2.1, 2.3, 2.5, 2.7, 3.0, 3.2, 3.5, 3.8, 4.1];
const HVL_MIN_OTHER_II = [0.3, 0.4, 0.5, 1.3, 1.5, 1.8, 2.5, 2.9, 3.2, 3.6, 3.9, 4.3, 4.7, 5.0, 5.4];

const interpolateHvl = (kvp: number, mins: number[]) => {
  const xs = HVL_TABLE_KVP;
  // Find the bracketing segment (extrapolate off either end)
  let i = 0;
  while (i < xs.length - 2 && kvp > xs[i + 1]) i++;
  const t = (kvp - xs[i]) / (xs[i + 1] - xs[i]);
  return mins[i] + t * (mins[i + 1] - mins[i]);
};

type ComplianceFailure = { badge: string; detail: string };

const parseNum = (v: string | undefined): number | null => {
  if (v === undefined || v === null) return null;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
};

const fmt = (n: number) => String(Number(n.toPrecision(4)));
const fmtMs = (sec: number) => `${fmt(sec * 1000)} ms`;
const mean = (vals: number[]) => vals.reduce((a, b) => a + b, 0) / vals.length;

// Times may be entered/reported in ms (usual) or s. Exposures are never longer
// than a few seconds, so any value above 5 is taken as ms. Each value is
// converted on its own, so the preset and the readings can differ.
const toSec = (n: number | null) =>
  n === null ? null : n > MS_THRESHOLD ? n / 1000 : n;

type Exposure = {
  label: string;
  kvp: number | null;
  setKvp: number | null;
  sec: number | null;
  setSec: number | null;
};

const checkKvpAccuracy = (exps: Exposure[]): ComplianceFailure[] => {
  const bad = exps.flatMap((e) =>
    e.kvp !== null && e.setKvp
      ? [{ ...e, kvp: e.kvp, setKvp: e.setKvp, dev: Math.abs(e.kvp - e.setKvp) / e.setKvp }]
      : []
  ).filter((e) => e.dev > KVP_TOLERANCE);
  if (!bad.length) return [];
  return [
    {
      badge: "kVp ACCURACY",
      detail: `Limit 10%. ${bad
        .map(
          (e) =>
            `${e.label}: ${fmt(e.kvp)} kVp vs set ${fmt(e.setKvp)} (${fmt(
              e.dev * 100
            )}% off)`
        )
        .join("; ")}`,
    },
  ];
};

const checkTimerAccuracy = (exps: Exposure[]): ComplianceFailure[] => {
  const bad = exps.flatMap((e) =>
    e.sec !== null && e.setSec
      ? [{ ...e, sec: e.sec, setSec: e.setSec, dev: Math.abs(e.sec - e.setSec) / e.setSec }]
      : []
  ).filter((e) => e.dev > TIME_TOLERANCE);
  if (!bad.length) return [];
  return [
    {
      badge: "TIMER ACCURACY",
      detail: `Limit 20%. ${bad
        .map(
          (e) =>
            `${e.label}: ${fmtMs(e.sec)} vs set ${fmtMs(e.setSec)} (${fmt(
              e.dev * 100
            )}% off)`
        )
        .join("; ")}`,
    },
  ];
};

// Four readings at identical technique: (max - min) <= 0.2 * average
const checkRepro = (
  raw: (number | null)[],
  kind: "time" | "dose"
): ComplianceFailure[] => {
  const vals = raw.filter((n): n is number => n !== null);
  if (vals.length !== 4) return [];
  const avg = mean(vals);
  const range = Math.max(...vals) - Math.min(...vals);
  if (range <= REPRO_FACTOR * avg) return [];
  if (kind === "time") {
    if (avg > TIMER_REPRO_MAX_SEC) return []; // only required at <= 0.5 s
    return [
      {
        badge: "TIME REPRO",
        detail: `Time range ${fmtMs(range)} exceeds 0.2 x avg ${fmtMs(avg)}`,
      },
    ];
  }
  return [
    {
      badge: "DOSE REPRO",
      detail: `Dose range ${fmt(range)} exceeds 0.2 x avg ${fmt(avg)}`,
    },
  ];
};

const checkHvl = (
  hvl: number | null,
  kvp: number | null,
  newer: { mins: number[]; label: string },
  older: { mins: number[]; label: string }
): ComplianceFailure[] => {
  if (hvl === null || !kvp) return [];
  const minNew = interpolateHvl(kvp, newer.mins);
  const minOld = interpolateHvl(kvp, older.mins);
  const at = `at ${fmt(kvp)} kVp`;
  if (hvl < minOld)
    return [
      {
        badge: "HVL LOW",
        detail: `HVL ${fmt(hvl)} mm Al ${at} is below the minimum for any age of unit (${fmt(
          minOld
        )} mm Al ${older.label}, ${fmt(minNew)} mm Al ${newer.label})`,
      },
    ];
  if (hvl < minNew)
    return [
      {
        badge: "POSSIBLE HVL",
        detail: `HVL ${fmt(hvl)} mm Al ${at} is below ${fmt(
          minNew
        )} mm Al required for units ${newer.label}. OK only if ${
          older.label
        } (min ${fmt(minOld)} mm Al)`,
      },
    ];
  return [];
};

const checkDentalCompliance = (machine: Machine): ComplianceFailure[] => {
  const d = machine.data;
  const setKvp = parseNum(d["preset_kvp"]);
  const setSec = toSec(parseNum(d["preset_time"]));
  const kvp = parseNum(d["kvp"]);

  // The kVp is read on the first exposure only; time on all four
  const exps: Exposure[] = [1, 2, 3, 4].map((n) => ({
    label: `Exp ${n}`,
    kvp: n === 1 ? kvp : null,
    setKvp,
    sec: toSec(parseNum(d[`time${n}`])),
    setSec,
  }));

  return [
    ...checkKvpAccuracy(exps),
    ...checkHvl(
      parseNum(d["hvl"]),
      kvp ?? setKvp,
      { mins: HVL_MIN_SPECIFIED_DENTAL, label: "made after 12/1/1980" },
      { mins: HVL_MIN_OTHER_I, label: "made on/before 12/1/1980" }
    ),
    ...checkTimerAccuracy(exps),
    ...checkRepro(exps.map((e) => e.sec), "time"),
    ...checkRepro([1, 2, 3, 4].map((n) => parseNum(d[`mR${n}`])), "dose"),
  ];
};

// General rad techniques (see GENERAL_STEPS). Blank presets fall back to the
// same defaults the form shows and the report uses.
const GENERAL_TECHNIQUES = [
  { group: "g1", kvp: "70", mas: "10", steps: ["g1"] },
  { group: "g2", kvp: "70", mas: "16", steps: ["g2a", "g2b", "g2c", "g2d"] },
  { group: "g3", kvp: "70", mas: "20", steps: ["g3"] },
  { group: "g4", kvp: "90", mas: "40", steps: ["g4"] },
];

const checkGeneralCompliance = (machine: Machine): ComplianceFailure[] => {
  const d = machine.data;
  const preset = (group: string, key: string, fallback: string) =>
    parseNum(d[`${group}_preset_${key}`] || fallback);

  let expNo = 0;
  const exps: (Exposure & { step: string })[] = GENERAL_TECHNIQUES.flatMap(
    (tech) =>
      tech.steps.map((step) => ({
        step,
        label: `Exp ${++expNo}`,
        kvp: parseNum(d[`${step}_kvp`]),
        setKvp: preset(tech.group, "kvp", tech.kvp),
        sec: toSec(parseNum(d[`${step}_time`])),
        setSec: toSec(preset(tech.group, "time", "")),
      }))
  );
  const g2 = exps.filter((e) => e.step.startsWith("g2"));
  const g4 = exps.find((e) => e.step === "g4")!;

  // Linearity: average mR / indicated mAs at techniques 1-3, every pair
  const ratios = GENERAL_TECHNIQUES.slice(0, 3).map((tech, i) => {
    const doses = tech.steps
      .map((step) => parseNum(d[`${step}_mr`]))
      .filter((n): n is number => n !== null && n > 0);
    const mas = preset(tech.group, "mas", tech.mas);
    return {
      tech: i + 1,
      x: doses.length && mas && mas > 0 ? mean(doses) / mas : null,
    };
  });
  const badPairs: string[] = [];
  for (let i = 0; i < ratios.length; i++)
    for (let j = i + 1; j < ratios.length; j++) {
      const a = ratios[i].x;
      const b = ratios[j].x;
      if (a === null || b === null) continue;
      const diff = Math.abs(a - b);
      const limit = LINEARITY_FACTOR * (a + b);
      if (diff > limit)
        badPairs.push(
          `Tech ${ratios[i].tech} vs ${ratios[j].tech}: ${fmt(a)} vs ${fmt(
            b
          )} mR/mAs (diff ${fmt(diff)} > ${fmt(limit)})`
        );
    }
  const linearity: ComplianceFailure[] = badPairs.length
    ? [{ badge: "LINEARITY", detail: `|X1-X2| must be <= 0.10(X1+X2). ${badPairs.join("; ")}` }]
    : [];

  return [
    ...checkKvpAccuracy(exps),
    ...checkHvl(
      parseNum(d["g4_hvl"]),
      g4.kvp ?? g4.setKvp,
      { mins: HVL_MIN_OTHER_II, label: "made on/after 6/10/2006" },
      { mins: HVL_MIN_OTHER_I, label: "made before 6/10/2006" }
    ),
    ...checkTimerAccuracy(exps),
    ...checkRepro(g2.map((e) => e.sec), "time"),
    ...checkRepro(g2.map((e) => parseNum(d[`${e.step}_mr`])), "dose"),
    ...linearity,
  ];
};

// Fluoroscopic (C-arm, mobile C-arm, O-arm, fluoroscope): NAC 459.570 limits
// the entrance exposure rate measured at the max kVp:
//  - No high level control (HLC): <= 10 R/min (459.570(1))
//  - With HLC, HLC not activated: <= 5 R/min (459.570(2)(a))
//  - With HLC activated: <= 20 R/min if made on/after May 19, 1995
//    (459.570(2)(b)). Older units have no listed limit, so over 20 is a
//    *possible* discrepancy.
// Dose-rate units (used only by the fluoro dose-rate check). The RaySafe shows
// R/min for most units and mR/min for mini C-arms. The app decides the unit:
//  1. A unit typed with the value ("450 mR/min"). (Older records may also
//     carry a <field>_unit read by the scan, or a <field>_unit_override.)
//  2. A sanity check on that: no fluoroscope reads over 100 R/min, so an
//     "R/min" reading above 100 must really be mR/min (a misread prefix).
//  3. With no unit at all, the size of the number and the machine decide:
//     above 100 is mR/min; for a mini C-arm (which runs at a few hundred
//     mR/min to a few R/min) anything above 20 is mR/min.
// Gy units use NAC 459.570's own equivalence (10 R/min = 100 mSv/min).
type DoseRateUnit = "R/min" | "mR/min" | "mGy/min" | "uGy/s";
const DOSE_RATE_TO_R_PER_MIN: Record<DoseRateUnit, number> = {
  "R/min": 1,
  "mR/min": 1 / 1000,
  "mGy/min": 1 / 10,
  "uGy/s": 60 / 1000 / 10,
};

const normalizeDoseRateUnit = (raw: string | undefined): DoseRateUnit | null => {
  const u = (raw || "").replace(/\s/g, "").replace("µ", "u").replace("μ", "u").toLowerCase();
  if (!u) return null;
  if (u.startsWith("mr")) return "mR/min";
  if (u.startsWith("r")) return "R/min";
  if (u.startsWith("mgy")) return "mGy/min";
  if (u.startsWith("ugy")) return "uGy/s";
  return null;
};

const MINI_C_ARM_HINTS = ["mini", "orthoscan", "fluoroscan", "insight"];
const isMiniCArm = (machine: Machine) => {
  const text = [machine.type, machine.fullDetails, machine.make, machine.model]
    .join(" ")
    .toLowerCase();
  return MINI_C_ARM_HINTS.some((h) => text.includes(h));
};

const getDoseRateUnit = (machine: Machine, field: string): DoseRateUnit => {
  const d = machine.data;
  const override = normalizeDoseRateUnit(d[`${field}_unit_override`]);
  if (override) return override;
  const n = parseNum(d[field]);
  const given =
    normalizeDoseRateUnit((d[field] || "").replace(/^[\s\d.,<>-]+/, "")) ||
    normalizeDoseRateUnit(d[`${field}_unit`]);
  if (given) return given === "R/min" && n !== null && n > 100 ? "mR/min" : given;
  const cutoff = isMiniCArm(machine) ? 20 : 100;
  return n !== null && n > cutoff ? "mR/min" : "R/min";
};

// Reading converted to R/min, plus how to show it
const readDoseRate = (machine: Machine, field: string) => {
  const n = parseNum(machine.data[field]);
  if (n === null) return null;
  const unit = getDoseRateUnit(machine, field);
  const rMin = n * DOSE_RATE_TO_R_PER_MIN[unit];
  const shown =
    unit === "R/min"
      ? `${fmt(n)} R/min`
      : `${fmt(n)} ${unit} (${fmt(rMin)} R/min)`;
  return { rMin, shown };
};

const FLUORO_MAX_R_MIN_NO_HLC = 10;
const FLUORO_MAX_R_MIN_HLC_OFF = 5;
const FLUORO_MAX_R_MIN_HLC_ON = 20;

const checkFluoroCompliance = (machine: Machine): ComplianceFailure[] => {
  const d = machine.data;
  const hasHlc = d["has_hlc"] === "true";
  const exps: Exposure[] = [
    {
      label: "Standard",
      kvp: parseNum(d["kvp"]),
      setKvp: parseNum(d["f1_preset_kvp"] || "120"),
      sec: null,
      setSec: null,
    },
  ];
  if (hasHlc)
    exps.push({
      label: "Boost",
      kvp: parseNum(d["kvp_boost"]),
      setKvp: parseNum(d["f1_boost_preset_kvp"] || "120"),
      sec: null,
      setSec: null,
    });

  const dose: ComplianceFailure[] = [];
  const rate = readDoseRate(machine, "r/min");
  const limit = hasHlc ? FLUORO_MAX_R_MIN_HLC_OFF : FLUORO_MAX_R_MIN_NO_HLC;
  if (rate && rate.rMin > limit)
    dose.push({
      badge: "DOSE RATE",
      detail: hasHlc
        ? `${rate.shown} exceeds ${limit} R/min, the limit without HLC activated on a unit that has HLC`
        : `${rate.shown} exceeds ${limit} R/min, the limit for a unit without HLC`,
    });
  const boostRate = hasHlc ? readDoseRate(machine, "r/min_boost") : null;
  if (boostRate && boostRate.rMin > FLUORO_MAX_R_MIN_HLC_ON)
    dose.push({
      badge: "POSSIBLE HLC RATE",
      detail: `Boost ${boostRate.shown} exceeds ${FLUORO_MAX_R_MIN_HLC_ON} R/min, the limit with HLC activated for units made on/after 5/19/1995. No limit is listed for older units`,
    });

  const standard = exps[0];
  return [
    ...checkKvpAccuracy(exps),
    ...checkHvl(
      parseNum(d["hvl"]),
      standard.kvp ?? standard.setKvp,
      { mins: HVL_MIN_OTHER_II, label: "made on/after 6/10/2006" },
      { mins: HVL_MIN_OTHER_I, label: "made before 6/10/2006" }
    ),
    ...dose,
  ];
};

// Discrepancy checks (kVp/timer accuracy, reproducibility, linearity, HVL,
// fluoro dose rate) are switched off for now. Set to true to show them again
// as amber badges on completed machines in the machine list.
const COMPLIANCE_CHECKS_ENABLED = false;

const checkCompliance = (machine: Machine): ComplianceFailure[] => {
  if (!COMPLIANCE_CHECKS_ENABLED) return [];
  if (machine.data.noDataReason) return [];
  if (machine.inspectionType === "dental") return checkDentalCompliance(machine);
  if (machine.inspectionType === "general") return checkGeneralCompliance(machine);
  if (machine.inspectionType === "fluoroscope") return checkFluoroCompliance(machine);
  return [];
};

// --- FIELD LABEL MAPPING ---
const getFieldLabel = (field: string): string => {
  const labels: Record<string, string> = {
    // Dental
    kvp: "kVp",
    mR1: "Dose",
    time1: "Time",
    hvl: "HVL",
    mR2: "Dose",
    time2: "Time",
    mR3: "Dose",
    time3: "Time",
    mR4: "Dose",
    time4: "Time",
    "6 foot": "6ft Scatter",
    "operator location": "Operator",
    // General
    g1_kvp: "kVp",
    g1_mr: "Dose",
    g1_time: "Time",
    g2a_kvp: "kVp",
    g2a_mr: "Dose",
    g2a_time: "Time",
    g2b_kvp: "kVp",
    g2b_mr: "Dose",
    g2b_time: "Time",
    g2c_kvp: "kVp",
    g2c_mr: "Dose",
    g2c_time: "Time",
    g2d_kvp: "kVp",
    g2d_mr: "Dose",
    g2d_time: "Time",
    g3_kvp: "kVp",
    g3_mr: "Dose",
    g3_time: "Time",
    g4_kvp: "kVp",
    g4_hvl: "HVL",
    g5_scatter: "6ft Scatter",
    g6_scatter: "Operator",
    // Scatter
    scatter_6ft: "6ft Scatter",
    scatter_operator: "Operator",
    // Fluoro
    "r/min": "R/min",
    pkvp: "Physicist kVp",
    pma: "Physicist mA",
    "pr/min": "Physicist R/min",
    phvl: "Physicist HVL",
    phvl_kvp: "HVL kVp",
    pname: "Physicist Name",
    pdate: "Date",
    time: "Time",
    ma: "mA",
    mas: "mAs",
    operator_scatter: "Operator",
    entrance: "Entrance",
    exit: "Exit",
    kvp_boost: "kVp (Boost)",
    "r/min_boost": "R/min (Boost)",
    pkvp_boost: "Physicist kVp (Boost)",
    pma_boost: "Physicist mA (Boost)",
    "pr/min_boost": "Physicist R/min (Boost)",
    // Accelerator
    door_scatter: "Door Scatter",
    console_scatter: "Console Scatter",
    // Non-MQSA Standard - Phantom
    phantom_kvp1: "kVp",
    phantom_mas1: "mAs",
    phantom_R1: "Dose",
    phantom_time1: "Time",
    phantom_kvp2: "kVp",
    phantom_mas2: "mAs",
    phantom_R2: "Dose",
    phantom_time2: "Time",
    phantom_kvp3: "kVp",
    phantom_mas3: "mAs",
    phantom_R3: "Dose",
    phantom_time3: "Time",
    phantom_kvp4: "kVp",
    phantom_mas4: "mAs",
    phantom_R4: "Dose",
    phantom_time4: "Time",
    // Non-MQSA Standard - Manual
    manual_kvp1: "kVp",
    manual_hvl1: "HVL",
    manual_kvp2: "kVp",
    manual_hvl2: "HVL",
    manual_kvp3: "kVp",
    manual_hvl3: "HVL",
    manual_kvp4: "kVp",
    manual_hvl4: "HVL",
    // Non-MQSA Stereotactic
    stereo_kvp1: "kVp",
    stereo_hvl1: "HVL",
    stereo_kvp2: "kVp",
    stereo_hvl2: "HVL",
    // Non-MQSA Cabinet
    six_foot_input: "Input Doorway",
    six_foot_output: "Exit Doorway",
    operator: "Operator",
  };
  return labels[field] || field;
};

// --- HISTORY ENTRY CARD COMPONENT ---
type HistoryEntry = {
  id: string;
  facilityName: string;
  entityId: string;
  completedAt: string;
  machines: Machine[];
  facilityNote?: string; // absent on entries archived before notes were saved
};

const HistoryEntryCard: React.FC<{
  entry: HistoryEntry;
  onDownload: (entry: HistoryEntry) => void;
}> = ({ entry, onDownload }) => {
  const [showMenu, setShowMenu] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [downloading, setDownloading] = useState(false);

  // Facility note first, then each machine's note
  const notes: { kind: "facility" | "machine"; title: string; sub: string; text: string }[] = [];
  if (entry.facilityNote?.trim())
    notes.push({
      kind: "facility",
      title: entry.facilityName,
      sub: entry.entityId,
      text: entry.facilityNote.trim(),
    });
  entry.machines.forEach((m) => {
    if (m.data?.note?.trim())
      notes.push({
        kind: "machine",
        title: m.location,
        sub: [m.make, m.model, m.serial].filter(Boolean).join(" - "),
        text: m.data.note.trim(),
      });
  });

  // Machine pages that can be downloaded = completed machines
  const pageCount = entry.machines.filter((m) => m.isComplete).length;
  const machineCount = entry.machines.length;

  const handleDownload = async () => {
    setShowMenu(false);
    setDownloading(true);
    try {
      await onDownload(entry);
    } finally {
      setDownloading(false);
    }
  };

  const completedDate = new Date(entry.completedAt);
  const formattedDate = completedDate.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const formattedTime = completedDate.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });

  return (
    <>
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 flex items-center gap-3">
        <div className="h-10 w-10 bg-blue-100 rounded-full flex items-center justify-center shrink-0">
          <Building2 className="text-blue-600" size={18} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-bold text-slate-800 truncate">
            {entry.facilityName}
          </p>
          <p className="text-xs text-slate-500">
            {formattedDate} at {formattedTime} • {machineCount} machine
            {machineCount !== 1 ? "s" : ""} • {pageCount} page
            {pageCount !== 1 ? "s" : ""}
          </p>
        </div>
        {downloading ? (
          <div className="p-2">
            <Loader2 className="animate-spin text-blue-600" size={18} />
          </div>
        ) : (
          <button
            onClick={() => setShowMenu(true)}
            className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors shrink-0"
            title="More"
          >
            <MoreVertical size={18} />
          </button>
        )}
      </div>

      {/* --- HISTORY ENTRY MENU MODAL --- */}
      {showMenu && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm"
          onClick={() => setShowMenu(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b border-slate-100 text-center">
              <h3 className="text-lg font-bold text-slate-800 truncate">
                {entry.facilityName}
              </h3>
              <p className="text-xs text-slate-500">
                {formattedDate} at {formattedTime}
              </p>
            </div>
            <div className="p-2 space-y-1">
              <button
                onClick={handleDownload}
                disabled={pageCount === 0}
                className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3 disabled:text-slate-300 disabled:hover:bg-transparent disabled:cursor-not-allowed"
              >
                <Download
                  size={18}
                  className={pageCount > 0 ? "text-blue-500" : "text-slate-300"}
                />
                <span className="flex-1">
                  Download Machine Pages
                  {pageCount === 0 && (
                    <span className="block text-xs font-normal text-slate-400">
                      No machine pages were generated for this inspection
                    </span>
                  )}
                </span>
              </button>
              <button
                onClick={() => {
                  setShowMenu(false);
                  setShowNotes(true);
                }}
                disabled={notes.length === 0}
                className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3 disabled:text-slate-300 disabled:hover:bg-transparent disabled:cursor-not-allowed"
              >
                <FileText
                  size={18}
                  className={notes.length > 0 ? "text-amber-500" : "text-slate-300"}
                />
                <span className="flex-1">
                  Read Notes
                  <span className="block text-xs font-normal text-slate-400">
                    {notes.length === 0
                      ? "No notes were made for this inspection"
                      : `${notes.length} note${notes.length !== 1 ? "s" : ""}`}
                  </span>
                </span>
              </button>
            </div>
            <div className="p-4 pt-2">
              <button
                onClick={() => setShowMenu(false)}
                className="w-full py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- HISTORY NOTES MODAL --- */}
      {showNotes && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm"
          onClick={() => setShowNotes(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden flex flex-col max-h-[85vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b border-slate-100 text-center">
              <h3 className="text-lg font-bold text-slate-800 truncate">
                Notes
              </h3>
              <p className="text-xs text-slate-500 truncate">
                {entry.facilityName} • {formattedDate}
              </p>
            </div>
            <div className="p-3 space-y-2 overflow-y-auto">
              {notes.map((n, i) => (
                <div
                  key={i}
                  className="p-3 rounded-lg border border-slate-200 bg-slate-50"
                >
                  <div className="flex items-center gap-2 mb-1">
                    <span
                      className={`text-[9px] font-bold uppercase px-1.5 py-0.5 rounded shrink-0 ${
                        n.kind === "facility"
                          ? "bg-blue-100 text-blue-700"
                          : "bg-amber-100 text-amber-700"
                      }`}
                    >
                      {n.kind === "facility" ? "Facility" : "Machine"}
                    </span>
                    <span className="text-sm font-bold text-slate-800 truncate">
                      {n.title}
                    </span>
                  </div>
                  {n.sub && (
                    <div className="text-[10px] font-mono text-slate-500 mb-1 truncate">
                      {n.sub}
                    </div>
                  )}
                  <p className="text-sm text-slate-700 whitespace-pre-wrap break-words">
                    {n.text}
                  </p>
                </div>
              ))}
            </div>
            <div className="p-4 pt-2 border-t border-slate-100">
              <button
                onClick={() => setShowNotes(false)}
                className="w-full py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

// --- AUTH ERROR MESSAGES ---
const getAuthErrorMessage = (code: string | undefined): string => {
  switch (code) {
    case "auth/invalid-email":
      return "That email address isn't valid.";
    case "auth/user-not-found":
      return "No account found with that email.";
    case "auth/wrong-password":
      return "Incorrect password. Please try again.";
    case "auth/invalid-credential":
    case "auth/invalid-login-credentials":
      return "Incorrect email or password. Please try again.";
    case "auth/user-disabled":
      return "This account has been disabled.";
    case "auth/email-already-in-use":
      return "An account with that email already exists. Try logging in instead.";
    case "auth/weak-password":
      return "Password must be at least 6 characters.";
    case "auth/missing-email":
      return "Please enter your email.";
    case "auth/missing-password":
      return "Please enter your password.";
    case "auth/too-many-requests":
      return "Too many attempts. Please wait a moment and try again.";
    case "auth/network-request-failed":
      return "Network error. Check your connection and try again.";
    default:
      return "Something went wrong. Please try again.";
  }
};

type UserProfile = {
  firstName: string;
  lastName: string;
  institution: string;
};

const getInitials = (profile: UserProfile | null): string => {
  if (!profile) return "";
  return `${profile.firstName.trim().charAt(0)}${profile.lastName
    .trim()
    .charAt(0)}`.toUpperCase();
};

const TEMPLATE_TYPES = [
  "dental",
  "general",
  "analytical",
  "fluoroscope",
  "ct",
  "cabinet",
  "bone_density",
  "industrial",
  "accelerator",
  "non_mqsa",
];
// Names shown to the user, matching the Templates list in Settings
const TEMPLATE_LABELS: Record<string, string> = {
  dental: "Dental",
  general: "General",
  analytical: "Analytical",
  fluoroscope: "Fluoroscope",
  ct: "CT",
  cabinet: "Cabinet / Baggage",
  bone_density: "Bone Density",
  industrial: "Industrial",
  accelerator: "Accelerator",
  non_mqsa: "Non-MQSA",
};

// --- TEMPLATE FILE NAME MATCHING ---
// An uploaded template is matched to a machine type by keywords in its file
// name, listed here in the order Settings shows them. Short keywords (5
// characters or fewer, e.g. "ct", "ir", "gen", "rad", "c-arm") must be a
// separate word, so "IR" no longer matches inside "director" or "air".
// Longer ones may appear anywhere ("DentalTemplate.docx").
const TEMPLATE_NAME_KEYWORDS: [string, string[]][] = [
  ["dental", ["dental"]],
  ["general", ["general", "radiographic", "gen", "rad"]],
  ["analytical", ["analytical", "diffraction", "fluorescence"]],
  ["bone_density", ["bone"]],
  ["fluoroscope", ["fluoro", "c-arm", "o-arm"]],
  ["ct", ["ct", "computed", "tomography"]],
  ["industrial", ["industrial", "ir"]],
  ["cabinet", ["cabinet", "baggage", "security"]],
  ["accelerator", ["accelerator"]],
  ["non_mqsa", ["non-mqsa", "nonmqsa"]],
];
const WHOLE_WORD_MAX_LENGTH = 5;

// Lowercase, split letters from digits, and turn any run of other characters
// into one space: "CT_Template-2024" -> "ct template 2024"
const normalizeTemplateName = (s: string) =>
  s
    .toLowerCase()
    .replace(/([a-z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-z])/g, "$1 $2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// Every template type whose keywords appear in the file name
const getTemplateTypesForFileName = (fileName: string): string[] => {
  const name = normalizeTemplateName(fileName.replace(/\.[^.]*$/, ""));
  return TEMPLATE_NAME_KEYWORDS.filter(([, keywords]) =>
    keywords.some((kw) => {
      const k = normalizeTemplateName(kw);
      return k.length <= WHOLE_WORD_MAX_LENGTH
        ? ` ${name} `.includes(` ${k} `)
        : name.includes(k);
    })
  ).map(([type]) => type);
};

const TEMPLATE_NAMING_HELP = [
  "Put one of these words in the file name:",
  ...TEMPLATE_NAME_KEYWORDS.map(
    ([type, keywords]) => `  ${TEMPLATE_LABELS[type]}: ${keywords.join(", ")}`
  ),
  `Words of ${WHOLE_WORD_MAX_LENGTH} letters or fewer (like CT, IR, gen, rad, c-arm) must stand on their own, e.g. "CT Template.docx".`,
].join("\n");

const EMPTY_TEMPLATES: Record<string, ArrayBuffer | null> = Object.fromEntries(
  TEMPLATE_TYPES.map((t) => [t, null])
);
const EMPTY_TEMPLATE_NAMES: Record<string, string> = Object.fromEntries(
  TEMPLATE_TYPES.map((t) => [t, "No Template"])
);

// --- HISTORY LIMITS ---
const HISTORY_PAGE_SIZE = 15;
const HISTORY_MAX_PAGES = 10;
const HISTORY_MAX_ENTRIES = HISTORY_PAGE_SIZE * HISTORY_MAX_PAGES; // 150

// --- MULTI-TUBE LIMITS ---
// General, fluoro, CT and accelerator machines can be split into up to
// MAX_TUBES machines, labelled (1) to (MAX_TUBES). R&F machines are always 2
// and can't be changed.
const MAX_TUBES = 5;
const MULTI_TUBE_TYPES: InspectionType[] = [
  "general",
  "fluoroscope",
  "ct",
  "accelerator",
];
const isRFMachine = (machine: Machine) => machine.type.includes("(R&F)");
// A whole number from 1 to MAX_TUBES. Empty is not a bad value (it means 1).
const isValidTubeCount = (value: string) =>
  /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= MAX_TUBES;
const isBadTubeCount = (value: string | undefined) =>
  !!value && !isValidTubeCount(value);
const TUBE_COUNT_ERROR = `Please enter a number from 1 to ${MAX_TUBES}. If left unchanged, '# of Tubes' will default to 1 or the last valid value.`;

export default function App(): JSX.Element | null {
  // --- AUTH STATE ---
  const [currentUser, setCurrentUser] = useState<FirebaseUser | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authScreen, setAuthScreen] = useState<
    "welcome" | "login" | "signup" | "reset"
  >(
    "welcome"
  );
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authFirstName, setAuthFirstName] = useState("");
  const [authLastName, setAuthLastName] = useState("");
  const [authInstitution, setAuthInstitution] = useState("");
  const [authSubmitting, setAuthSubmitting] = useState(false);
  // Forgot password: true once the reset email has been sent
  const [resetEmailSent, setResetEmailSent] = useState(false);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [profileLoading, setProfileLoading] = useState(true);

  const [view, setViewState] = useState<
    "facility-list" | "machine-list" | "mobile-form" | "settings"
  >("facility-list");

  // Track scroll positions for each view independently
  const scrollPositions = useRef<{ [key: string]: number }>({
    "facility-list": 0,
    "machine-list": 0,
    "mobile-form": 0,
    settings: 0,
  });

  // Custom setView that saves/restores scroll positions
  const setView = (
    newView: "facility-list" | "machine-list" | "mobile-form" | "settings",
    resetScroll = false
  ) => {
    // Save current scroll position before leaving
    scrollPositions.current[view] = window.scrollY;

    // Reset scroll for the new view if requested (e.g., when opening a new machine)
    if (resetScroll) {
      scrollPositions.current[newView] = 0;
    }

    // Change view
    setViewState(newView);

    // Restore scroll position after view change (use setTimeout to ensure DOM is updated)
    setTimeout(() => {
      window.scrollTo(0, scrollPositions.current[newView] || 0);
    }, 0);
  };

  const [apiKey, setApiKey] = useState<string>("");
  const [machines, setMachines] = useState<Machine[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isTemplateDragging, setIsTemplateDragging] = useState(false);

  const [activeFacilityId, setActiveFacilityId] = useState<string | null>(null);
  const [activeMachineId, setActiveMachineId] = useState<string | null>(null);

  const [showNoDataModal, setShowNoDataModal] = useState(false);
  const [showLogoutModal, setShowLogoutModal] = useState(false);
  const [settingsTab, setSettingsTab] = useState<
    "profile" | "apiKey" | "templates" | "history"
  >("profile");

  // --- PROFILE TAB STATE ---
  type FormMessage = { kind: "success" | "error"; text: string } | null;
  const [profileForm, setProfileForm] = useState<UserProfile>({
    firstName: "",
    lastName: "",
    institution: "",
  });
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileMessage, setProfileMessage] = useState<FormMessage>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  // Whether the "Change password" fields are showing
  const [changingPassword, setChangingPassword] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [inspectionHistory, setInspectionHistory] = useState<
    Array<{
      id: string;
      facilityName: string;
      entityId: string;
      completedAt: string;
      machines: Machine[];
    }>
  >([]);

  // Machine list menu state
  const [showMachineMenu, setShowMachineMenu] = useState(false);
  const [showMachineSelector, setShowMachineSelector] = useState(false);
  const [showTypeSelector, setShowTypeSelector] = useState(false);
  const [selectedMachineForTypeChange, setSelectedMachineForTypeChange] =
    useState<string | null>(null);
  const [typeChangeSelection, setTypeChangeSelection] = useState({
    inspectionType: "dental" as InspectionType,
    typeLabel: "Intraoral",
  });

  // XX Machine creation state
  const [showXXMachineModal, setShowXXMachineModal] = useState(false);
  const [xxMachineData, setXXMachineData] = useState({
    make: "",
    model: "",
    serial: "",
    inspectionType: "dental" as InspectionType,
    typeLabel: "Intraoral",
  });

  // Per-machine menu state
  const [machineMenuId, setMachineMenuId] = useState<string | null>(null);
  const [showNotesModal, setShowNotesModal] = useState(false);
  const [notesText, setNotesText] = useState("");

  // Facility-level notes state
  const [facilityNotes, setFacilityNotes] = useState<Record<string, string>>({});
  const [showFacilityNotesModal, setShowFacilityNotesModal] = useState(false);
  const [facilityNotesText, setFacilityNotesText] = useState("");

  // Complete All tracking state
  const [autoCompletedMachineIds, setAutoCompletedMachineIds] = useState<string[]>([]);

  const [templates, setTemplates] =
    useState<Record<string, ArrayBuffer | null>>(EMPTY_TEMPLATES);
  const [templateNames, setTemplateNames] =
    useState<Record<string, string>>(EMPTY_TEMPLATE_NAMES);
  const apiKeySaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isScanning, setIsScanning] = useState<string | null>(null);
  // Lets the user cancel the scan that is running
  const scanAbortRef = useRef<AbortController | null>(null);
  // Testing aid: which prompt each step's last scan used, shown under its button
  const [lastScanKind, setLastScanKind] = useState<Record<string, string>>({});
  const [lastScannedText, setLastScannedText] = useState<string>("");
  // Last valid '# of Tubes' per machine, used to undo a bad value on leaving
  const lastValidTubeCount = useRef<Record<string, string>>({});
  const [isParsingDetails, setIsParsingDetails] = useState(false);

  // --- AUTH LISTENER ---
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setCurrentUser(user);
      setAuthLoading(false);
    });
    return () => unsubscribe();
  }, []);

  // --- FIRESTORE SYNC: Load user profile (name, institution) ---
  useEffect(() => {
    if (!currentUser) {
      setUserProfile(null);
      setProfileLoading(false);
      return;
    }
    setProfileLoading(true);
    const unsubscribe = onSnapshot(
      doc(db, "users", currentUser.uid),
      (snapshot) => {
        const data = snapshot.data();
        if (data && data.firstName && data.lastName) {
          setUserProfile({
            firstName: data.firstName,
            lastName: data.lastName,
            institution: data.institution || "",
          });
        } else {
          setUserProfile(null);
        }
        setProfileLoading(false);
      },
      (error) => {
        console.error("Profile sync error:", error);
        setProfileLoading(false);
      }
    );
    return () => unsubscribe();
  }, [currentUser]);

  // --- INACTIVITY AUTO-LOGOUT (48 hours) ---
  const INACTIVITY_TIMEOUT = 48 * 60 * 60 * 1000; // 48 hours in milliseconds
  const ACTIVITY_KEY = "lastActivityTimestamp";

  // Update last activity timestamp
  const updateLastActivity = () => {
    localStorage.setItem(ACTIVITY_KEY, Date.now().toString());
  };

  // Track user activity
  useEffect(() => {
    if (!currentUser) return;

    // Set initial activity timestamp on login
    if (!localStorage.getItem(ACTIVITY_KEY)) {
      updateLastActivity();
    }

    const handleActivity = () => updateLastActivity();

    // Listen for user interactions
    window.addEventListener("click", handleActivity);
    window.addEventListener("keydown", handleActivity);
    window.addEventListener("touchstart", handleActivity);
    window.addEventListener("scroll", handleActivity);

    return () => {
      window.removeEventListener("click", handleActivity);
      window.removeEventListener("keydown", handleActivity);
      window.removeEventListener("touchstart", handleActivity);
      window.removeEventListener("scroll", handleActivity);
    };
  }, [currentUser]);

  // Check for inactivity timeout
  useEffect(() => {
    if (!currentUser) return;

    const checkInactivity = async () => {
      const lastActivity = localStorage.getItem(ACTIVITY_KEY);
      if (lastActivity) {
        const elapsed = Date.now() - parseInt(lastActivity, 10);
        if (elapsed >= INACTIVITY_TIMEOUT) {
          localStorage.removeItem(ACTIVITY_KEY);
          await signOut(auth);
        }
      }
    };

    // Check immediately on mount
    checkInactivity();

    // Check every 5 minutes
    const interval = setInterval(checkInactivity, 5 * 60 * 1000);

    return () => clearInterval(interval);
  }, [currentUser]);

  // --- FIRESTORE SYNC: Load machines when user logs in ---
  useEffect(() => {
    if (!currentUser) {
      setMachines([]);
      return;
    }

    const machinesRef = collection(db, "users", currentUser.uid, "machines");

    const unsubscribe = onSnapshot(
      machinesRef,
      (snapshot) => {
        const loadedMachines: Machine[] = [];
        snapshot.forEach((doc) => {
          loadedMachines.push({ id: doc.id, ...doc.data() } as Machine);
        });
        // Sort by location for stable ordering
        loadedMachines.sort((a, b) => a.location.localeCompare(b.location));
        setMachines(loadedMachines);
      },
      (error) => {
        console.error("Firestore sync error:", error);
      }
    );

    return () => unsubscribe();
  }, [currentUser]);

  // --- FIRESTORE SYNC: Load facility notes ---
  // One doc per facility at users/{uid}/facilityNotes/{docId}; the entityId is
  // stored in the doc so IDs containing "/" still map back correctly.
  useEffect(() => {
    if (!currentUser) {
      setFacilityNotes({});
      return;
    }
    const unsubscribe = onSnapshot(
      collection(db, "users", currentUser.uid, "facilityNotes"),
      (snapshot) => {
        const notes: Record<string, string> = {};
        snapshot.forEach((d) => {
          const data = d.data();
          if (data.note) notes[data.entityId || d.id] = data.note;
        });
        setFacilityNotes(notes);
      },
      (error) => {
        console.error("Facility notes sync error:", error);
      }
    );
    return () => unsubscribe();
  }, [currentUser]);

  // --- FIRESTORE SYNC: Load inspection history ---
  // Only listens while the History tab is open, and only fetches the newest
  // HISTORY_MAX_ENTRIES entries, to keep Firestore reads low.
  // Fill the Profile form with the saved profile each time the tab opens,
  // and clear the password fields and any old messages
  const isProfileTabOpen = view === "settings" && settingsTab === "profile";
  useEffect(() => {
    if (!isProfileTabOpen) return;
    setProfileForm({
      firstName: userProfile?.firstName || "",
      lastName: userProfile?.lastName || "",
      institution: userProfile?.institution || "",
    });
    setProfileMessage(null);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setChangingPassword(false);
  }, [isProfileTabOpen]);

  const isHistoryTabOpen = view === "settings" && settingsTab === "history";
  useEffect(() => {
    if (!currentUser) {
      setInspectionHistory([]);
      return;
    }
    if (!isHistoryTabOpen) return;

    const historyQuery = query(
      collection(db, "users", currentUser.uid, "history"),
      orderBy("completedAt", "desc"),
      limit(HISTORY_MAX_ENTRIES)
    );

    const unsubscribe = onSnapshot(
      historyQuery,
      (snapshot) => {
        const loadedHistory: typeof inspectionHistory = [];
        snapshot.forEach((doc) => {
          loadedHistory.push({ id: doc.id, ...doc.data() } as any);
        });
        setInspectionHistory(loadedHistory);
      },
      (error) => {
        console.error("History sync error:", error);
      }
    );

    return () => unsubscribe();
  }, [currentUser, isHistoryTabOpen]);

  // Keep the current history page in range as entries come and go
  const historyPageCount = Math.max(
    1,
    Math.ceil(inspectionHistory.length / HISTORY_PAGE_SIZE)
  );
  useEffect(() => {
    if (historyPage > historyPageCount) setHistoryPage(historyPageCount);
  }, [historyPage, historyPageCount]);

  // --- FIRESTORE HELPER: Archive facility to history ---
  const archiveFacilityToHistory = async (
    entityId: string,
    facilityName: string
  ) => {
    if (!currentUser) return;

    const facilityMachines = machines.filter((m) => m.entityId === entityId);
    if (facilityMachines.length === 0) return;

    const historyEntry = {
      facilityName,
      entityId,
      completedAt: new Date().toISOString(),
      facilityNote: facilityNotes[entityId] || "",
      machines: facilityMachines.map((m) => ({
        ...m,
        // Remove any circular references or functions
      })),
    };

    const historyRef = doc(
      db,
      "users",
      currentUser.uid,
      "history",
      `${entityId}_${Date.now()}`
    );
    await setDoc(historyRef, historyEntry);
  };

  // --- FIRESTORE HELPER: Delete history beyond the newest HISTORY_MAX_ENTRIES ---
  const pruneHistory = async () => {
    if (!currentUser) return;
    const historyRef = collection(db, "users", currentUser.uid, "history");
    const countSnap = await getCountFromServer(historyRef);
    const excess = countSnap.data().count - HISTORY_MAX_ENTRIES;
    if (excess <= 0) return;
    const oldest = await getDocs(
      query(historyRef, orderBy("completedAt", "asc"), limit(excess))
    );
    await Promise.all(oldest.docs.map((d) => deleteDoc(d.ref)));
  };

  // --- AUTH FUNCTIONS ---
  const switchAuthScreen = (
    screen: "welcome" | "login" | "signup" | "reset"
  ) => {
    setAuthError(null);
    setResetEmailSent(false);
    setAuthPassword("");
    setAuthScreen(screen);
  };

  // --- PROFILE TAB: what has been edited ---
  // The Save button only shows once something differs from what's saved
  const profileChanged =
    !!userProfile &&
    (profileForm.firstName !== userProfile.firstName ||
      profileForm.lastName !== userProfile.lastName ||
      profileForm.institution !== userProfile.institution);
  const passwordChanged =
    changingPassword && !!(currentPassword || newPassword || confirmPassword);
  const profileDirty = profileChanged || passwordChanged;

  const openPasswordChange = () => {
    setProfileMessage(null);
    setChangingPassword(true);
  };

  const cancelPasswordChange = () => {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setChangingPassword(false);
  };

  // --- PROFILE TAB: save ---
  // Saves the name and institution if they changed, and changes the password
  // if new ones were entered. Firebase requires a recent sign-in to change a
  // password, so the current password is checked first.
  const handleProfileSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser || !profileDirty) return;
    setProfileMessage(null);
    const fail = (text: string) => setProfileMessage({ kind: "error", text });

    const profile: UserProfile = {
      firstName: profileForm.firstName.trim(),
      lastName: profileForm.lastName.trim(),
      institution: profileForm.institution.trim(),
    };
    if (
      profileChanged &&
      (!profile.firstName || !profile.lastName || !profile.institution)
    )
      return fail("Please fill in your first name, last name and institution.");

    if (passwordChanged) {
      if (!currentUser.email) return;
      if (!currentPassword) return fail("Please enter your current password.");
      if (newPassword.length < 6)
        return fail("New password must be at least 6 characters.");
      if (newPassword !== confirmPassword)
        return fail("The new passwords don't match.");
      if (newPassword === currentPassword)
        return fail("The new password must be different from the current one.");
    }

    setProfileSaving(true);
    const saved: string[] = [];
    try {
      if (profileChanged) {
        try {
          await saveUserProfile(currentUser.uid, profile);
          await updateProfile(currentUser, {
            displayName: `${profile.firstName} ${profile.lastName}`,
          });
          setProfileForm(profile);
          saved.push("Profile saved.");
        } catch (error) {
          console.error("Profile save error:", error);
          return fail("Couldn't save your profile. Please try again.");
        }
      }

      if (passwordChanged && currentUser.email) {
        try {
          await reauthenticateWithCredential(
            currentUser,
            EmailAuthProvider.credential(currentUser.email, currentPassword)
          );
          await updatePassword(currentUser, newPassword);
          cancelPasswordChange();
          saved.push("Password changed.");
        } catch (error: any) {
          console.error("Password change error:", error);
          const code = error?.code;
          const reason =
            code === "auth/wrong-password" ||
            code === "auth/invalid-credential" ||
            code === "auth/invalid-login-credentials"
              ? "Your current password is incorrect."
              : getAuthErrorMessage(code);
          return fail(
            saved.length
              ? `Profile saved, but your password wasn't changed. ${reason}`
              : reason
          );
        }
      }

      setProfileMessage({ kind: "success", text: saved.join(" ") });
    } finally {
      setProfileSaving(false);
    }
  };

  // --- PROFILE TAB: forgot current password ---
  const handleProfileResetEmail = async () => {
    if (!currentUser?.email) return;
    setProfileMessage(null);
    try {
      await sendPasswordResetEmail(auth, currentUser.email);
      setProfileMessage({
        kind: "success",
        text: `We've sent a password reset link to ${currentUser.email}.`,
      });
    } catch (error: any) {
      console.error("Password reset error:", error);
      setProfileMessage({
        kind: "error",
        text: getAuthErrorMessage(error?.code),
      });
    }
  };

  const saveUserProfile = async (uid: string, profile: UserProfile) => {
    await setDoc(
      doc(db, "users", uid),
      { ...profile, updatedAt: serverTimestamp() },
      { merge: true }
    );
  };

  const handleEmailAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    const email = authEmail.trim();
    const profile: UserProfile = {
      firstName: authFirstName.trim(),
      lastName: authLastName.trim(),
      institution: authInstitution.trim(),
    };
    if (
      authScreen === "signup" &&
      (!profile.firstName || !profile.lastName || !profile.institution)
    ) {
      setAuthError("Please fill in your first name, last name and institution.");
      return;
    }
    if (!email) {
      setAuthError("Please enter your email.");
      return;
    }
    if (!authPassword) {
      setAuthError("Please enter your password.");
      return;
    }

    setAuthSubmitting(true);
    try {
      if (authScreen === "login") {
        await signInWithEmailAndPassword(auth, email, authPassword);
      } else {
        const cred = await createUserWithEmailAndPassword(
          auth,
          email,
          authPassword
        );
        await saveUserProfile(cred.user.uid, profile);
        await updateProfile(cred.user, {
          displayName: `${profile.firstName} ${profile.lastName}`,
        });
      }
      setAuthPassword("");
    } catch (error: any) {
      console.error("Auth error:", error);
      setAuthError(getAuthErrorMessage(error?.code));
    } finally {
      setAuthSubmitting(false);
    }
  };

  // --- FORGOT PASSWORD ---
  // Firebase emails a link to set a new password. The same message is shown
  // whether or not an account exists, so the screen can't be used to find
  // out who has one.
  const handlePasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const email = authEmail.trim();
    if (!email) {
      setAuthError("Please enter your email.");
      return;
    }
    setAuthSubmitting(true);
    try {
      await sendPasswordResetEmail(auth, email);
      setResetEmailSent(true);
    } catch (error: any) {
      if (error?.code === "auth/user-not-found") {
        setResetEmailSent(true);
      } else {
        console.error("Password reset error:", error);
        setAuthError(getAuthErrorMessage(error?.code));
      }
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleCompleteProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser) return;
    setAuthError(null);
    const profile: UserProfile = {
      firstName: authFirstName.trim(),
      lastName: authLastName.trim(),
      institution: authInstitution.trim(),
    };
    if (!profile.firstName || !profile.lastName || !profile.institution) {
      setAuthError("Please fill in your first name, last name and institution.");
      return;
    }
    setAuthSubmitting(true);
    try {
      await saveUserProfile(currentUser.uid, profile);
      await updateProfile(currentUser, {
        displayName: `${profile.firstName} ${profile.lastName}`,
      });
    } catch (error: any) {
      console.error("Profile save error:", error);
      setAuthError("Couldn't save your profile. Please try again.");
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    localStorage.removeItem(ACTIVITY_KEY);
    await signOut(auth);
    setView("facility-list");
    setAuthScreen("welcome");
    setAuthError(null);
    setAuthPassword("");
  };

  // --- FIRESTORE HELPER: Save a whole machine (only for NEW machines) ---
  // Writing a whole machine from this device's copy would overwrite anything
  // another device changed in the meantime, so existing machines are updated
  // with patchMachineInFirestore instead.
  const saveMachineToFirestore = (machine: Machine) => {
    if (!currentUser) return;
    const machineRef = doc(
      db,
      "users",
      currentUser.uid,
      "machines",
      machine.id
    );
    setDoc(
      machineRef,
      {
        ...machine,
        updatedAt: serverTimestamp(),
        createdAt: serverTimestamp(),
      },
      { merge: true }
    ).catch((err) => console.error("Failed to save machine:", err));
  };

  // --- FIRESTORE HELPER: Update only the given fields of a machine ---
  // Nested maps such as `data` merge key by key, so
  // { data: { kvp: "80" } } touches only data.kvp. Use deleteField() to remove
  // a key.
  const patchMachineInFirestore = (
    machineId: string,
    patch: Record<string, any>
  ) => {
    if (!currentUser) return;
    const machineRef = doc(db, "users", currentUser.uid, "machines", machineId);
    setDoc(
      machineRef,
      { ...patch, updatedAt: serverTimestamp() },
      { merge: true }
    ).catch((err) => console.error("Failed to update machine:", err));
  };

  // --- FIRESTORE HELPER: Delete machine ---
  const deleteMachineFromFirestore = async (machineId: string) => {
    if (!currentUser) return;
    const machineRef = doc(db, "users", currentUser.uid, "machines", machineId);
    await deleteDoc(machineRef);
  };

  // --- FIRESTORE HELPERS: Facility notes ---
  const facilityNoteRef = (uid: string, entityId: string) =>
    doc(db, "users", uid, "facilityNotes", entityId.replace(/\//g, "_"));

  const saveFacilityNote = (entityId: string, note: string) => {
    if (currentUser) {
      const ref = facilityNoteRef(currentUser.uid, entityId);
      (note
        ? setDoc(ref, { entityId, note, updatedAt: serverTimestamp() })
        : deleteDoc(ref)
      ).catch((err) => console.error("Failed to save facility note:", err));
    }
    // Update local state immediately (the listener will confirm it)
    setFacilityNotes((prev) => {
      const updated = { ...prev };
      if (note) updated[entityId] = note;
      else delete updated[entityId];
      return updated;
    });
  };

  useEffect(() => {
    if (!document.getElementById("tailwind-script")) {
      const script = document.createElement("script");
      script.src = "https://cdn.tailwindcss.com";
      script.id = "tailwind-script";
      document.head.appendChild(script);
    }

    const savedMachines = localStorage.getItem("rayScanMachines");
    if (savedMachines) {
      try {
        const parsed: any[] = JSON.parse(savedMachines);
        const migrated = parsed.map((m) => ({
          ...m,
          inspectionType: m.inspectionType || "dental",
          make: m.make || "",
          model: m.model || "",
          serial: m.serial || "",
          data: m.data || {},
        }));
        setMachines(migrated);
      } catch (e) {
        console.error("Failed to load machines", e);
      }
    }
  }, []);

  // --- PER-USER SETTINGS: load this user's API key and templates on login ---
  useEffect(() => {
    if (apiKeySaveTimer.current) {
      clearTimeout(apiKeySaveTimer.current);
      apiKeySaveTimer.current = null;
    }
    setApiKey("");
    setTemplates(EMPTY_TEMPLATES);
    setTemplateNames(EMPTY_TEMPLATE_NAMES);
    if (!currentUser) return;

    const uid = currentUser.uid;
    let cancelled = false;

    // API key (stored on the user's profile document)
    (async () => {
      try {
        const snap = await getDoc(doc(db, "users", uid));
        let key: string = snap.data()?.geminiApiKey || "";
        // One-time migration of a key that was saved in this browser before
        const legacyKey = localStorage.getItem("rayScanApiKey");
        if (!key && legacyKey) {
          key = legacyKey;
          await setDoc(
            doc(db, "users", uid),
            { geminiApiKey: key },
            { merge: true }
          );
        }
        localStorage.removeItem("rayScanApiKey");
        if (!cancelled) setApiKey(key);
      } catch (error) {
        console.error("Failed to load API key:", error);
      }
    })();

    // Templates
    (async () => {
      try {
        let stored = await loadTemplatesFromFirestore(uid);
        // One-time migration of templates that were saved in this browser before
        const legacy = await getLegacyTemplatesFromDB().catch(() => []);
        if (stored.length === 0 && legacy.length > 0) {
          for (const t of legacy) {
            await saveTemplateToFirestore(uid, t.type, t.name, t.buffer);
          }
          stored = legacy;
        }
        if (legacy.length > 0) await clearLegacyTemplatesDB().catch(() => {});
        if (cancelled) return;
        const loadedTemplates = { ...EMPTY_TEMPLATES };
        const loadedNames = { ...EMPTY_TEMPLATE_NAMES };
        stored.forEach((t) => {
          loadedTemplates[t.type] = t.buffer;
          loadedNames[t.type] = t.name;
        });
        setTemplates(loadedTemplates);
        setTemplateNames(loadedNames);
      } catch (error) {
        console.error("Failed to load templates:", error);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [currentUser]);

  // Machines are now synced via Firestore onSnapshot listener
  // Local storage backup for offline (optional)
  useEffect(() => {
    if (currentUser && machines.length > 0) {
      localStorage.setItem("rayScanMachines", JSON.stringify(machines));
    }
  }, [machines, currentUser]);

  const parseDetailsWithGemini = async (machine: Machine) => {
    if (!apiKey || (machine.make && machine.model && machine.serial)) return;
    setIsParsingDetails(true);
    try {
      const genAI = new GoogleGenerativeAI(apiKey);
      const model = genAI.getGenerativeModel({ model: "gemini-3.8-flash" });
      const prompt = `Parse X-ray string: "${machine.fullDetails}". Return JSON: { "make": "", "model": "", "serial": "" }.`;
      const result = await model.generateContent(prompt);
      const text = result.response
        .text()
        .replace(/```json/g, "")
        .replace(/```/g, "")
        .trim();
      const data = JSON.parse(text);
      setMachines((prev) =>
        prev.map((m) =>
          m.id === machine.id
            ? { ...m, make: data.make, model: data.model, serial: data.serial }
            : m
        )
      );
      patchMachineInFirestore(machine.id, {
        make: data.make ?? "",
        model: data.model ?? "",
        serial: data.serial ?? "",
      });
    } catch (error) {
      console.error(error);
    } finally {
      setIsParsingDetails(false);
    }
  };

  const handleApiKeyChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setApiKey(val);
    if (!currentUser) return;
    const uid = currentUser.uid;
    // Save to the user's account shortly after they stop typing
    if (apiKeySaveTimer.current) clearTimeout(apiKeySaveTimer.current);
    apiKeySaveTimer.current = setTimeout(() => {
      apiKeySaveTimer.current = null;
      setDoc(doc(db, "users", uid), { geminiApiKey: val }, { merge: true }).catch(
        (error) => console.error("Failed to save API key:", error)
      );
    }, 600);
  };

  const processTemplateFiles = (files: FileList | File[]) => {
    const allFiles = Array.from(files);
    const isWordFile = (file: File) => /\.(doc|docx)$/i.test(file.name);
    const invalidFiles = allFiles.filter((file) => !isWordFile(file));
    const unmatchedFiles: string[] = [];
    const ambiguousFiles: string[] = [];

    allFiles.filter(isWordFile).forEach((file) => {
      const matches = getTemplateTypesForFileName(file.name);
      if (matches.length === 0) {
        unmatchedFiles.push(file.name);
        return;
      }
      if (matches.length > 1) {
        ambiguousFiles.push(
          `${file.name} (matches ${matches
            .map((t) => TEMPLATE_LABELS[t])
            .join(", ")})`
        );
        return;
      }
      const type = matches[0];

      const reader = new FileReader();
      reader.onload = (evt) => {
        if (evt.target?.result) {
          const buffer = evt.target?.result as ArrayBuffer;
          setTemplates((prev) => ({ ...prev, [type]: buffer }));
          setTemplateNames((prev) => ({ ...prev, [type]: file.name }));
          if (currentUser) {
            saveTemplateToFirestore(
              currentUser.uid,
              type,
              file.name,
              buffer
            ).catch((error) => {
              console.error("Failed to save template:", error);
              alert(
                `Couldn't save "${file.name}" to your account. It will only be available until you reload.`
              );
            });
          }
        }
      };
      reader.readAsArrayBuffer(file);
    });

    // One message covering every file that wasn't uploaded
    const problems: string[] = [];
    if (invalidFiles.length > 0)
      problems.push(
        `Please upload a .doc or .docx file. Not uploaded: ${invalidFiles
          .map((f) => f.name)
          .join(", ")}`
      );
    if (unmatchedFiles.length > 0)
      problems.push(
        `Couldn't tell which machine type these are for, so they weren't uploaded:\n${unmatchedFiles
          .map((n) => `  • ${n}`)
          .join("\n")}`
      );
    if (ambiguousFiles.length > 0)
      problems.push(
        `These match more than one machine type, so they weren't uploaded. Rename them so they match only one:\n${ambiguousFiles
          .map((n) => `  • ${n}`)
          .join("\n")}`
      );
    if (unmatchedFiles.length > 0 || ambiguousFiles.length > 0)
      problems.push(TEMPLATE_NAMING_HELP);
    if (problems.length > 0) alert(problems.join("\n\n"));
  };

  const handleBulkTemplateUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files) processTemplateFiles(files);
    e.target.value = "";
  };

  const handleTemplateDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsTemplateDragging(true);
  };

  const handleTemplateDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsTemplateDragging(false);
  };

  const handleTemplateDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsTemplateDragging(false);
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      processTemplateFiles(files);
    }
  };

  const removeTemplate = (type: string, label: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (
      !window.confirm(
        `Delete the ${label} template "${templateNames[type]}"? You'll need to upload it again to generate ${label} reports.`
      )
    )
      return;
    setTemplates((prev) => ({ ...prev, [type]: null }));
    setTemplateNames((prev) => ({ ...prev, [type]: "No Template" }));
    if (currentUser) {
      deleteTemplateFromFirestore(currentUser.uid, type).catch((error) =>
        console.error("Failed to delete template:", error)
      );
    }
  };

  // --- REUSABLE DATA PROCESSOR FOR EXCEL ---
  const processImportedData = (data: any[]) => {
    // Check for duplicate uploads - get entity IDs from the Excel data
    const incomingEntityIds = new Set(
      data
        .filter((row: any) => row["Entity ID"])
        .map((row: any) => row["Entity ID"]?.toString())
    );

    // Check if any of these entity IDs already exist in our machines
    const existingEntityIds = new Set(machines.map((m) => m.entityId));
    const duplicateIds = Array.from(incomingEntityIds).filter((id) =>
      existingEntityIds.has(id)
    );

    if (duplicateIds.length > 0) {
      alert(
        `This Excel sheet has already been uploaded. Facility with Entity ID ${duplicateIds[0]} already exists.`
      );
      return;
    }

    // Track R&F machines we've seen to alternate between general and fluoro
    const seenRFMachines = new Set<string>();

    const newMachines: Machine[] = data
      .filter((row: any) => row["Entity Name"] && row["Inspection Number"])
      .filter((row: any) => {
        const name = row["Entity Name"] || "";
        return name.includes("(") && name.includes(")");
      })
      .flatMap((row: any, index: number) => {
        const rawString = row["Entity Name"] || "";
        const credTypeRaw = row["License/Credential Type"] || "";
        const credType = credTypeRaw.toLowerCase();

        let fullDetails = "Unknown Machine";
        let facility = rawString;
        let make = "",
          model = "",
          serial = "";

        if (rawString.includes("(") && rawString.includes(")")) {
          const parts = rawString.split("(");
          facility = parts[0].trim();
          fullDetails = parts[1].replace(")", "");
          const detailsParts = fullDetails.split(/-\s+/);
          if (detailsParts.length >= 3) {
            make = detailsParts[0].trim();
            model = detailsParts[1].trim();
            serial = detailsParts[2].trim();
          } else if (detailsParts.length === 2) {
            make = detailsParts[0].trim();
            model = detailsParts[1].trim();
          } else {
            make = detailsParts[0].trim();
          }
        }

        // --- DETERMINE INSPECTION TYPE ---
        let inspectionType: InspectionType = "dental";

        // FIX: Check Analytical FIRST because "diffraction" contains "ct"
        // Check CBCT before CT and Panoramic (since "panoramic ct" contains both)
        // Check MQSA first as it's a distinct category
        if (credType.includes("mqsa") || credType.includes("sterotactic")) {
          inspectionType = "non_mqsa";
        } else if (credType.includes("industrial")) {
          inspectionType = "industrial";
        } else if (
          credType.includes("fluorescence") ||
          credType.includes("diffraction") ||
          credType.includes("electron microscope")
        ) {
          inspectionType = "analytical";
        } else if (credType.includes("bone")) {
          inspectionType = "bone_density";
        } else if (
          credType.includes("cbct") ||
          credType.includes("panoramic ct") ||
          credType.includes("panoramic cephalometric ct")
        ) {
          inspectionType = "cbct";
        } else if (
          credType.includes("panoramic") ||
          credType.includes("panoramic cephalometric")
        ) {
          inspectionType = "panoramic";
        } else if (credType.includes("ct") || credType.includes("tomography")) {
          inspectionType = "ct";
        } else if (
          credType.includes("cabinet") ||
          credType.includes("security")
        ) {
          inspectionType = "cabinet";
        } else if (credType.includes("intraoral")) {
          inspectionType = "dental";
        } else if (credType.includes("radiographic")) {
          inspectionType = "general";
        } else if (
          credType.includes("fluoroscope") ||
          credType.includes("c-arm") ||
          credType.includes("o-arm") ||
          credType.includes("fluoro")
        ) {
          inspectionType = "fluoroscope";
        } else if (credType.includes("accelerator")) {
          inspectionType = "accelerator";
        } else {
          inspectionType = "dental";
        }

        // Handle Combination - R&F: create ONE machine per row (Excel already has 2 rows per R&F)
        const isCombinationRF =
          credType.includes("combination") &&
          (credType.includes("r&f") || credType.includes("r & f"));

        if (isCombinationRF) {
          const baseLocation = row["License/Credential #"] || facility;
          const entityId = row["Entity ID"]?.toString() || facility;

          // Create a unique key for this R&F machine based on make/model/serial and facility
          const rfKey = `${facility}|${make}|${model}|${serial}`;

          // Check if we've already seen this R&F machine (first row = general, second row = fluoro)
          const isFirstOccurrence = !seenRFMachines.has(rfKey);
          seenRFMachines.add(rfKey);

          // First occurrence = General/Radiographic, Second occurrence = Fluoro
          const machineIsFluoro = !isFirstOccurrence;
          const machineInspectionType: InspectionType = machineIsFluoro
            ? "fluoroscope"
            : "general";

          const machine: Machine = {
            id: `mach_${Date.now()}_${index}_${machineIsFluoro ? "F" : "R"}`,
            fullDetails: fullDetails,
            make,
            model,
            serial,
            type: machineIsFluoro ? "Fluoroscopic (R&F)" : "Radiographic (R&F)",
            inspectionType: machineInspectionType,
            location: `${baseLocation} (${machineIsFluoro ? "F" : "R"})`,
            registrantName: facility,
            entityId: entityId,
            data: { tube_no: machineIsFluoro ? "2" : "1", num_tubes: "2" },
            isComplete: false,
          };

          return [machine];
        }

        return [
          {
            id: `mach_${Date.now()}_${index}`,
            fullDetails: fullDetails,
            make,
            model,
            serial,
            type: credTypeRaw,
            inspectionType,
            location: row["License/Credential #"] || facility,
            registrantName: facility,
            entityId: row["Entity ID"]?.toString() || facility,
            data: {},
            isComplete: false,
          },
        ];
      });

    if (newMachines.length === 0) alert("No machines found.");
    else {
      setMachines((prev) => [...prev, ...newMachines]);
      // Save to Firestore
      newMachines.forEach((machine) => saveMachineToFirestore(machine));
    }
  };

  const handleExcelUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      Array.from(files).forEach((file) => {
        parseExcel(file, processImportedData);
      });
    }
  };

  // --- DRAG AND DROP HANDLERS ---
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      Array.from(files).forEach((file) => {
        parseExcel(file, processImportedData);
      });
    }
  };

  const performGeminiScan = async (
    files: FileList | File[],
    targetFields: string[],
    indices: string[],
    scanType: "screen" | "document" | string = "screen",
    stepId?: string
  ) => {
    if (!apiKey) {
      alert("Please go to Settings and enter your Google API Key first.");
      return;
    }

    const controller = new AbortController();
    scanAbortRef.current = controller;
    setIsScanning(stepId || "unknown");
    try {
      const genAI = new GoogleGenerativeAI(apiKey);
      const model = genAI.getGenerativeModel({ model: "gemini-3.8-flash" });

      const imageParts = await Promise.all(
        Array.from(files).map((file) => fileToGenerativePart(file))
      );

      let prompt = "";
      let scanKind = "";

      if (scanType === "document") {
        scanKind = "Physicist scan";
        // --- PHYSICIST REPORT SCAN (NAME & DATE ONLY; used by CT and fluoro) ---
        prompt = `
          Analyze these report images. Return JSON.
          TASK: Find "Physicist Name" and "Date" of inspection.
          IGNORE all measurement data.
          Return keys: "pname", "pdate".
          Use null if missing.
        `;
      } else if (scanType === "scatter") {
        // --- SCATTER SCAN (DOSE ONLY; every inspection type) ---
        scanKind = "Scatter scan";
        prompt = `
          Analyze RaySafe screen showing a SCATTER measurement. Return JSON.
          Find "dose": the scatter DOSE (not the dose rate). Return only the number, no units. If you see "12.4 uR", return "12.4".

          - The dose is in the bottom left box on the screen.
          - It is usually shown in uR, but return the number as displayed whatever the unit.
          - Use null if no dose value is visible.
        `;
      } else if (activeMachine?.inspectionType === "fluoroscope") {
        // --- FLUORO SCREEN SCAN (RATE ONLY) ---
        scanKind = "Fluoro scan";
        prompt = `
          Analyze RaySafe screen. Return JSON.
          Find "kvp", "mR", "time", "hvl". Ignore pulses. Do not convert units. Do not return units. If you see "4.50 R/min", return "4.50".
          
          - For kVp, this figure is in the top left box on the screen. 
          - For mR, we want the DOSE RATE (R/min, mR/min, mGy/min, uGy/s) not the total dose. This figure is in the middle middle box.
          - For time, this figure is in the top right box.
          - For HVL, this figure is in the middle left box.
        `;
      } else {
        // --- STANDARD SCREEN SCAN (DOSE ONLY) ---
        scanKind = "Standard scan";
        prompt = `
        Analyze RaySafe screen. Return JSON.
        Find "kvp", "mR", "time", "hvl". Ignore pulses. Do not convert units. Do not return units. If you see "4.50 R/min", return "4.50"
        
        - For kVp, this figure is in the top left box on the screen. 
        - For mR, we want the TOTAL DOSE (R, mGy, uGy) not the dose rate. This figure is in the top middle box.
        - For time, this figure is in the top right box.
        - For HVL, this figure is in the middle left box.
        `;
      }

      if (controller.signal.aborted) return;
      const result = await model.generateContent([prompt, ...imageParts], {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (stepId) setLastScanKind((prev) => ({ ...prev, [stepId]: scanKind }));
      const text = result.response
        .text()
        .replace(/```json/g, "")
        .replace(/```/g, "")
        .trim();
      const data = JSON.parse(text);
      // The scatter prompt asks for "dose"; scatter steps read it as "mR"
      if (scanType === "scatter" && data.dose !== undefined) data.mR = data.dose;
      setLastScannedText(JSON.stringify(data));

      const updates: Record<string, string> = {};
      targetFields.forEach((field, i) => {
        const key = indices[i];
        const val = data[key];
        if (val !== null && val !== undefined) updates[field] = val.toString();
      });
      if (Object.keys(updates).length > 0) {
        if (activeMachineId)
          setMachines((prev) =>
            prev.map((m) =>
              m.id === activeMachineId
                ? { ...m, data: { ...m.data, ...updates } }
                : m
            )
          );
        if (activeMachineId)
          patchMachineInFirestore(activeMachineId, { data: updates });
      } else {
        alert("Gemini analyzed the image but couldn't find the specific data.");
      }
    } catch (error: any) {
      if (controller.signal.aborted) return; // cancelled by the user
      console.error("Gemini Error:", error);
      alert(`AI Scan Failed: ${error.message}`);
    } finally {
      // Skip if this scan was cancelled (cancelScan already reset the button)
      if (scanAbortRef.current === controller) {
        scanAbortRef.current = null;
        setIsScanning(null);
      }
    }
  };

  const cancelScan = () => {
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    setIsScanning(null);
  };

  const handleScanClick = (
    e: React.ChangeEvent<HTMLInputElement>,
    fields: string[],
    indices: string[],
    scanType?: string,
    stepId?: string
  ) => {
    const files = Array.from(e.target.files || []);
    // Reset the picker so choosing the same photo again (e.g. after a
    // cancelled scan) still starts a new scan
    e.target.value = "";
    if (files.length > 0) {
      performGeminiScan(files, fields, indices, scanType || "screen", stepId);
    }
  };

  const updateField = (key: string, value: string) => {
    if (!activeMachineId) return;
    setMachines((prev) => {
      const updated = prev.map((m) =>
        m.id === activeMachineId
          ? { ...m, data: { ...m.data, [key]: value } }
          : m
      );
      return updated;
    });
    patchMachineInFirestore(activeMachineId, { data: { [key]: value } });
  };

  const updateMachineDetails = (
    key: "make" | "model" | "serial",
    value: string
  ) => {
    if (!activeMachineId) return;
    setMachines((prev) => {
      const updated = prev.map((m) =>
        m.id === activeMachineId ? { ...m, [key]: value } : m
      );
      return updated;
    });
    patchMachineInFirestore(activeMachineId, { [key]: value });
  };

  const updateMachineType = (newType: InspectionType) => {
    if (!activeMachineId) return;
    setMachines((prev) => {
      const updated = prev.map((m) =>
        m.id === activeMachineId ? { ...m, inspectionType: newType } : m
      );
      return updated;
    });
    patchMachineInFirestore(activeMachineId, { inspectionType: newType });
  };

  const updateMachineTypeById = (
    machineId: string,
    newType: InspectionType,
    typeLabel: string
  ) => {
    const machine = machines.find((m) => m.id === machineId);
    if (machine) {
      // Already part of an R&F pair: changing it to Combination R&F again
      // would split it into a second pair, so leave it as it is
      if (newType === "combination_rf" && machine.type.includes("(R&F)")) {
        // nothing to change
      }
      // Handle Combination R&F - create TWO machines (General + Fluoro)
      else if (newType === "combination_rf") {
        const baseLocation = machine.location.replace(/ \([RF]\)$/, ""); // Remove any existing (R) or (F) suffix

        const generalMachine: Machine = {
          ...machine,
          id: `${machine.id}_R`,
          type: "Radiographic (R&F)",
          inspectionType: "general",
          location: `${baseLocation} (R)`,
          data: { ...machine.data, tube_no: "1", num_tubes: "2" },
        };

        const fluoroMachine: Machine = {
          ...machine,
          id: `${machine.id}_F`,
          type: "Fluoroscopic (R&F)",
          inspectionType: "fluoroscope",
          location: `${baseLocation} (F)`,
          data: { ...machine.data, tube_no: "2", num_tubes: "2" },
        };

        // Remove original machine, add both new machines
        setMachines((prev) => [
          ...prev.filter((m) => m.id !== machineId),
          generalMachine,
          fluoroMachine,
        ]);
        deleteMachineFromFirestore(machineId);
        saveMachineToFirestore(generalMachine);
        saveMachineToFirestore(fluoroMachine);
      } else {
        // Check if this machine is part of an R&F pair
        const isRFMachine = machine.location.match(/ \([RF]\)$/);

        if (isRFMachine) {
          // Get the base location without the (R) or (F) suffix
          const baseLocation = machine.location.replace(/ \([RF]\)$/, "");
          const currentSuffix = machine.location.endsWith("(R)")
            ? "(R)"
            : "(F)";
          const pairedSuffix = currentSuffix === "(R)" ? "(F)" : "(R)";
          const pairedLocation = `${baseLocation} ${pairedSuffix}`;

          // Find and delete the paired R&F machine
          const pairedMachine = machines.find(
            (m) => m.location === pairedLocation
          );
          if (pairedMachine) {
            deleteMachineFromFirestore(pairedMachine.id);
          }

          // Update current machine: remove suffix, change type, clear R&F data
          const { tube_no, num_tubes, ...restData } = machine.data;
          const updatedMachine = {
            ...machine,
            inspectionType: newType,
            type: typeLabel,
            location: baseLocation,
            data: restData,
          };

          // Remove paired machine and update current machine
          setMachines((prev) =>
            prev
              .filter((m) => m.location !== pairedLocation)
              .map((m) => (m.id === machineId ? updatedMachine : m))
          );
          patchMachineInFirestore(machineId, {
            inspectionType: newType,
            type: typeLabel,
            location: baseLocation,
            data: { tube_no: deleteField(), num_tubes: deleteField() },
          });
        } else {
          const updatedMachine = {
            ...machine,
            inspectionType: newType,
            type: typeLabel,
          };
          setMachines((prev) =>
            prev.map((m) => (m.id === machineId ? updatedMachine : m))
          );
          patchMachineInFirestore(machineId, {
            inspectionType: newType,
            type: typeLabel,
          });
        }
      }
    }
    // Reset the menu flow
    setShowTypeSelector(false);
    setSelectedMachineForTypeChange(null);
  };

  const createXXMachine = () => {
    if (!activeFacilityId) return;

    // Get facility machines to find existing XX machines and base credential
    const facilityMachines = machines.filter(
      (m) => m.entityId === activeFacilityId
    );
    if (facilityMachines.length === 0) return;

    // Count existing XX machines for this facility
    const existingXXCount = facilityMachines.filter((m) =>
      m.location.includes("-XX")
    ).length;
    const xxNumber = existingXXCount + 1;

    // Get base info from first machine in facility
    const baseMachine = facilityMachines[0];
    // Remove any existing XX suffix, then remove the last segment (machine number) and add XX number
    const cleanCredential = baseMachine.location.replace(/-XX\d+$/, "");
    const credentialParts = cleanCredential.split("-");
    credentialParts.pop(); // Remove the last segment (machine number like "01")
    const xxCredential = `${credentialParts.join("-")}-XX${xxNumber}`;

    // Check if this is a Combination R&F type - create TWO machines
    if (xxMachineData.inspectionType === "combination_rf") {
      const generalMachine: Machine = {
        id: `mach_xx_${Date.now()}_R`,
        fullDetails: `${xxMachineData.make} - ${xxMachineData.model} - ${xxMachineData.serial}`,
        make: xxMachineData.make,
        model: xxMachineData.model,
        serial: xxMachineData.serial,
        type: "Radiographic (R&F)",
        inspectionType: "general",
        location: `${xxCredential} (R)`,
        registrantName: baseMachine.registrantName,
        entityId: activeFacilityId,
        data: { tube_no: "1", num_tubes: "2" },
        isComplete: false,
      };

      const fluoroMachine: Machine = {
        id: `mach_xx_${Date.now()}_F`,
        fullDetails: `${xxMachineData.make} - ${xxMachineData.model} - ${xxMachineData.serial}`,
        make: xxMachineData.make,
        model: xxMachineData.model,
        serial: xxMachineData.serial,
        type: "Fluoroscopic (R&F)",
        inspectionType: "fluoroscope",
        location: `${xxCredential} (F)`,
        registrantName: baseMachine.registrantName,
        entityId: activeFacilityId,
        data: { tube_no: "2", num_tubes: "2" },
        isComplete: false,
      };

      setMachines((prev) => [...prev, generalMachine, fluoroMachine]);
      saveMachineToFirestore(generalMachine);
      saveMachineToFirestore(fluoroMachine);
    } else {
      const newMachine: Machine = {
        id: `mach_xx_${Date.now()}`,
        fullDetails: `${xxMachineData.make} - ${xxMachineData.model} - ${xxMachineData.serial}`,
        make: xxMachineData.make,
        model: xxMachineData.model,
        serial: xxMachineData.serial,
        type: xxMachineData.typeLabel,
        inspectionType: xxMachineData.inspectionType,
        location: xxCredential,
        registrantName: baseMachine.registrantName,
        entityId: activeFacilityId,
        data: {},
        isComplete: false,
      };

      setMachines((prev) => [...prev, newMachine]);
      saveMachineToFirestore(newMachine);
    }

    // Reset the modal
    setShowXXMachineModal(false);
    setXXMachineData({
      make: "",
      model: "",
      serial: "",
      inspectionType: "dental",
      typeLabel: "Intraoral",
    });
  };

  const deleteXXMachine = (machineId: string) => {
    const machine = machines.find((m) => m.id === machineId);
    if (!machine || !machine.location.includes("-XX")) return;
    setMachines((prev) => prev.filter((m) => m.id !== machineId));
    deleteMachineFromFirestore(machineId);
  };

  // The other half of an R&F pair: same facility, same location with the
  // opposite (R)/(F) suffix. Covers imported and XX R&F machines alike.
  const findRFPartner = (machine: Machine, list: Machine[]) => {
    if (!machine.type.includes("(R&F)")) return undefined;
    const match = machine.location.match(/^(.*) \(([RF])\)$/);
    if (!match) return undefined;
    const partnerLocation = `${match[1]} (${match[2] === "R" ? "F" : "R"})`;
    return list.find(
      (m) =>
        m.id !== machine.id &&
        m.entityId === machine.entityId &&
        m.location === partnerLocation &&
        m.type.includes("(R&F)")
    );
  };

  // --- MULTI-TUBE GROUPS ---
  // A machine split into several tubes is a group of machines that share a
  // facility, make, model, serial and base location, labelled (1), (2), ...
  const TUBE_SUFFIX = / \((\d)\)$/;
  const getBaseLocation = (machine: Machine) =>
    machine.location.replace(TUBE_SUFFIX, "");

  // Every machine in this machine's tube group (including itself), in tube
  // order. Ordered by the (n) label, then tube_no, so renumbering never
  // shuffles which tube is which.
  const getTubeGroup = (machine: Machine, list: Machine[]) => {
    const tubeNumber = (m: Machine) =>
      parseInt(m.location.match(TUBE_SUFFIX)?.[1] || "", 10) ||
      parseInt(m.data.tube_no || "", 10) ||
      1;
    const baseLocation = getBaseLocation(machine);
    return list
      .filter(
        (m) =>
          m.entityId === machine.entityId &&
          m.make === machine.make &&
          m.model === machine.model &&
          m.serial === machine.serial &&
          getBaseLocation(m) === baseLocation
      )
      .sort((a, b) => tubeNumber(a) - tubeNumber(b));
  };

  type TubeUpdate = { location: string; tube_no: string; num_tubes: string };
  type TubePlan = {
    deleteIds: string[];
    updates: Record<string, TubeUpdate>;
    newMachines: Machine[];
  };

  // Labels for machines kept in a group of `count`, in order. A group of 1
  // loses its (1) label and goes back to being a single machine.
  const renumberTubes = (
    kept: Machine[],
    baseLocation: string,
    count: number
  ): Record<string, TubeUpdate> => {
    const updates: Record<string, TubeUpdate> = {};
    kept.forEach((m, idx) => {
      const update: TubeUpdate = {
        location: count > 1 ? `${baseLocation} (${idx + 1})` : baseLocation,
        tube_no: String(idx + 1),
        num_tubes: String(count),
      };
      // Skip machines that already match, to avoid needless writes
      if (
        m.location !== update.location ||
        m.data.tube_no !== update.tube_no ||
        m.data.num_tubes !== update.num_tubes
      )
        updates[m.id] = update;
    });
    return updates;
  };

  // Apply a plan to the app's state and to Firestore. The state change merges
  // by id onto the latest machines, so it is safe after other queued updates.
  const applyTubePlan = (plan: TubePlan) => {
    const { deleteIds, updates, newMachines } = plan;
    if (
      !deleteIds.length &&
      !Object.keys(updates).length &&
      !newMachines.length
    )
      return;
    setMachines((prev) => [
      ...prev
        .filter((m) => !deleteIds.includes(m.id))
        .map((m) =>
          updates[m.id]
            ? {
                ...m,
                location: updates[m.id].location,
                data: {
                  ...m.data,
                  tube_no: updates[m.id].tube_no,
                  num_tubes: updates[m.id].num_tubes,
                },
              }
            : m
        ),
      ...newMachines,
    ]);
    deleteIds.forEach((id) => deleteMachineFromFirestore(id));
    Object.entries(updates).forEach(([id, u]) =>
      patchMachineInFirestore(id, {
        location: u.location,
        data: { tube_no: u.tube_no, num_tubes: u.num_tubes },
      })
    );
    newMachines.forEach((m) => saveMachineToFirestore(m));
  };

  const deleteMachine = (machineId: string) => {
    const target = machines.find((m) => m.id === machineId);
    if (!target) return;

    // An R&F machine is always deleted together with its partner
    const rfPartner = findRFPartner(target, machines);
    if (rfPartner) {
      setMachines((prev) =>
        prev.filter((m) => m.id !== machineId && m.id !== rfPartner.id)
      );
      deleteMachineFromFirestore(machineId);
      deleteMachineFromFirestore(rfPartner.id);
      return;
    }

    // Not part of a multi-tube group: just delete it
    if (!TUBE_SUFFIX.test(target.location)) {
      applyTubePlan({ deleteIds: [machineId], updates: {}, newMachines: [] });
      return;
    }

    // Part of a multi-tube group: delete it and renumber the tubes left
    const kept = getTubeGroup(target, machines).filter(
      (m) => m.id !== machineId
    );
    applyTubePlan({
      deleteIds: [machineId],
      updates: renumberTubes(kept, getBaseLocation(target), kept.length),
      newMachines: [],
    });
  };

  // --- '# OF TUBES' VALIDATION ---
  // How many machines are in this machine's tube group. 1 if unsplit.
  const getTubeGroupSize = (machine: Machine) =>
    TUBE_SUFFIX.test(machine.location)
      ? getTubeGroup(machine, machines).length
      : 1;

  // The value a bad '# of Tubes' on the active machine should go back to, or
  // null if there is nothing to fix
  const getTubeCountFix = (): string | null => {
    const machine = machines.find((m) => m.id === activeMachineId);
    if (!machine) return null;
    if (!MULTI_TUBE_TYPES.includes(machine.inspectionType)) return null;
    if (isRFMachine(machine)) return null;
    if (!isBadTubeCount(machine.data["num_tubes"])) return null;
    return (
      lastValidTubeCount.current[machine.id] ||
      String(getTubeGroupSize(machine))
    );
  };

  const handleTubeCountChange = (value: string) => {
    if (activeMachineId && isValidTubeCount(value))
      lastValidTubeCount.current[activeMachineId] = value;
    updateField("num_tubes", value);
  };

  const handleTubeCountBlur = (value: string) => {
    if (isBadTubeCount(value)) alert(TUBE_COUNT_ERROR);
  };

  // Put a bad '# of Tubes' back to the last valid value before leaving.
  // Returns the value it was set to, or null if it was fine.
  const fixBadTubeCount = (): string | null => {
    const fix = getTubeCountFix();
    if (fix) updateField("num_tubes", fix);
    return fix;
  };

  // --- MULTI-TUBE SYNC ---
  // Run when leaving an inspection (Back, Complete Inspection, No Data).
  // Makes the machine's tube group match its '# of Tubes':
  //  - more tubes: adds machines and labels the group (1) to (n)
  //  - fewer tubes: after a confirm, deletes the highest-numbered tubes other
  //    than the one being edited, and renumbers the rest
  //  - same: just makes sure the labels and counts are right
  // numTubesOverride is a value just set by fixBadTubeCount, which this
  // render's `machines` doesn't have yet.
  const syncTubeGroup = (machineId: string, numTubesOverride?: string) => {
    const machine = machines.find((m) => m.id === machineId);
    if (!machine) return;
    if (!MULTI_TUBE_TYPES.includes(machine.inspectionType)) return;
    // R&F machines always have 2 tubes (R and F) by design
    if (isRFMachine(machine)) return;

    const raw = numTubesOverride ?? machine.data["num_tubes"] ?? "";
    // Empty means "not set": leave the group as it is
    if (!isValidTubeCount(raw)) return;
    const numTubes = Number(raw);

    const group = TUBE_SUFFIX.test(machine.location)
      ? getTubeGroup(machine, machines)
      : [machine];
    const baseLocation = getBaseLocation(machine);
    const currentCount = group.length;

    // A single machine staying single: nothing to do
    if (numTubes === 1 && currentCount === 1) return;

    if (numTubes >= currentCount) {
      // Keep every tube in order, then add new ones after the last
      const newMachines: Machine[] = [];
      for (let i = currentCount + 1; i <= numTubes; i++) {
        newMachines.push({
          id: `${machine.id}_tube${i}_${Date.now()}`,
          fullDetails: machine.fullDetails,
          make: machine.make,
          model: machine.model,
          serial: machine.serial,
          type: machine.type,
          inspectionType: machine.inspectionType,
          location: `${baseLocation} (${i})`,
          registrantName: machine.registrantName,
          entityId: machine.entityId,
          data: { tube_no: String(i), num_tubes: String(numTubes) },
          isComplete: false,
        });
      }
      applyTubePlan({
        deleteIds: [],
        updates: renumberTubes(group, baseLocation, numTubes),
        newMachines,
      });
      return;
    }

    // Fewer tubes: remove the highest-numbered ones, never the edited one
    const others = group.filter((m) => m.id !== machine.id);
    const toDelete = others.slice(others.length - (currentCount - numTubes));
    const hasData = (m: Machine) =>
      m.isComplete ||
      Object.entries(m.data).some(
        ([k, v]) => k !== "tube_no" && k !== "num_tubes" && !!v
      );
    const ok = window.confirm(
      `Changing '# of Tubes' to ${numTubes} will delete ${
        toDelete.length === 1 ? "this machine" : "these machines"
      }:\n${toDelete
        .map(
          (m) =>
            `  • ${m.location}${hasData(m) ? " (has inspection data)" : ""}`
        )
        .join("\n")}\n\nContinue?`
    );
    if (!ok) {
      // Keep the group and put this machine's count back to match it
      lastValidTubeCount.current[machine.id] = String(currentCount);
      updateField("num_tubes", String(currentCount));
      return;
    }
    const kept = group.filter((m) => !toDelete.includes(m));
    applyTubePlan({
      deleteIds: toDelete.map((m) => m.id),
      updates: renumberTubes(kept, baseLocation, numTubes),
      newMachines: [],
    });
  };

  const handleNoData = (reason: "operational" | "facility") => {
    if (!activeMachineId) return;
    const machineId = activeMachineId;
    const message =
      reason === "operational"
        ? "MACHINE NOT OPERATIONAL"
        : "MACHINE NOT IN FACILITY";

    const tubeFix = getTubeCountFix();
    const updatedMachine = machines.find((m) => m.id === machineId);
    if (updatedMachine) {
      const completedAt = getCompletedAt(updatedMachine);
      const updated = {
        ...updatedMachine,
        isComplete: true,
        completedAt,
        data: {
          ...updatedMachine.data,
          ...(tubeFix ? { num_tubes: tubeFix } : {}),
          noDataReason: message,
        },
      };
      setMachines((prev) =>
        prev.map((m) => (m.id === machineId ? updated : m))
      );
      patchMachineInFirestore(updated.id, {
        isComplete: true,
        completedAt,
        data: {
          ...(tubeFix ? { num_tubes: tubeFix } : {}),
          noDataReason: message,
        },
      });
    }

    // Split or shrink the tube group (after the update above, which it
    // merges onto)
    syncTubeGroup(machineId, tubeFix ?? undefined);

    setShowNoDataModal(false);
    setActiveMachineId(null);
    setView("machine-list");
  };

  const markAsComplete = () => {
    if (!activeMachineId) return;
    const machineId = activeMachineId;
    const tubeFix = fixBadTubeCount();
    const completedAt = getCompletedAt(
      machines.find((m) => m.id === machineId)
    );

    // Use functional update to ensure we read from the latest state
    // This is important because updateField may have queued state changes
    setMachines((prev) => {
      const machine = prev.find((m) => m.id === machineId);
      if (!machine) return prev;

      const { noDataReason, ...cleanData } = machine.data;
      const updatedMachine = {
        ...machine,
        isComplete: true,
        completedAt,
        data: cleanData,
      };
      return prev.map((m) => (m.id === machineId ? updatedMachine : m));
    });

    patchMachineInFirestore(machineId, {
      isComplete: true,
      completedAt,
      data: { noDataReason: deleteField() },
    });

    syncTubeGroup(machineId, tubeFix ?? undefined);

    setActiveMachineId(null);
    setView("machine-list");
  };

  const handleBackFromInspection = () => {
    if (activeMachineId) {
      const tubeFix = fixBadTubeCount();
      syncTubeGroup(activeMachineId, tubeFix ?? undefined);
    }
    setActiveMachineId(null);
    setView("machine-list");
  };

  // --- DATA PREPARATION HELPER ---
  // reportDate: the date printed on the page. Defaults to today; history
  // downloads pass the date the machine was completed.
  const getMachineData = (machine: Machine, reportDate: Date = new Date()) => {
    // Remove (R) or (F) suffix from location for R&F combo machines
    // Also remove tube number suffixes like (1), (2), (3), (4)
    const cleanLocation = machine.location
      .replace(/ \([RF]\)$/, "")
      .replace(/ \(\d\)$/, "");

    let finalData: any = {
      inspector: getInitials(userProfile),
      inspector_initials: getInitials(userProfile),
      inspector_name: userProfile
        ? `${userProfile.firstName} ${userProfile.lastName}`
        : "",
      make: machine.make,
      model: machine.model,
      serial: machine.serial,
      "registration number": cleanLocation,
      "registrant name": machine.registrantName,
      date: reportDate.toLocaleDateString(),
      details: machine.fullDetails,
      credential: cleanLocation,
      type: (machine.type || "").toUpperCase(),
      ...machine.data,
    };

    if (!finalData["tube_no"]) finalData["tube_no"] = "1";
    if (
      MULTI_TUBE_TYPES.includes(machine.inspectionType) &&
      !finalData["num_tubes"]
    )
      finalData["num_tubes"] = "1";
    // --- NO DATA LOGIC ---
    if (machine.data.noDataReason) {
      const blankFields = (keys: string[]) =>
        keys.forEach((k) => (finalData[k] = ""));
      if (machine.inspectionType === "dental") {
        blankFields([
          "kvp",
          "mR1",
          "time1",
          "hvl",
          "mR2",
          "time2",
          "mR3",
          "time3",
          "mR4",
          "time4",
          "6 foot",
          "operator location",
          "preset_kvp",
          "preset_mas",
          "preset_time",
          "preset kvp",
          "preset mas",
          "preset time",
        ]);
        finalData["preset kvp"] = machine.data.noDataReason;
      } else if (machine.inspectionType === "general") {
        blankFields([
          "g1_kvp",
          "g1_mr",
          "g1_time",
          "g2a_kvp",
          "g2a_mr",
          "g2a_time",
          "g2b_kvp",
          "g2b_mr",
          "g2b_time",
          "g2c_kvp",
          "g2c_mr",
          "g2c_time",
          "g2d_kvp",
          "g2d_mr",
          "g2d_time",
          "g3_kvp",
          "g3_mr",
          "g3_time",
          "g4_kvp",
          "g4_hvl",
          "g5_scatter",
          "g6_scatter",
          "g1_preset_kvp",
          "g1_preset_mas",
          "g1_preset_time",
          "g2_preset_kvp",
          "g2_preset_mas",
          "g2_preset_time",
          "g3_preset_kvp",
          "g3_preset_mas",
          "g3_preset_time",
          "g4_preset_mas",
          "preset_kvp1",
          "mas1",
          "preset_time1",
          "preset_kvp2",
          "mas2",
          "preset_time2",
          "preset_kvp3",
          "mas3",
          "preset_time3",
          "mas4",
          "g1_calc",
          "g2_avg",
          "g2_calc",
          "g3_calc",
          "note",
        ]);
        finalData["note"] = machine.data.noDataReason;
      } else if (
        machine.inspectionType === "analytical" ||
        machine.inspectionType === "bone_density" ||
        machine.inspectionType === "industrial" // Added here
      ) {
        blankFields(["scatter_6ft", "scatter_operator"]);
        finalData["scatter_6ft"] = machine.data.noDataReason;
      } else if (machine.inspectionType === "fluoroscope") {
        // Only blank inspection data fields, preserve physicist data (pkvp, pma, pr/min, phvl, pname, pdate, etc.)
        blankFields([
          "ma",
          "kvp",
          "r/min",
          "hvl",
          "ma_boost",
          "kvp_boost",
          "r/min_boost",
        ]);
        finalData["kvp"] = machine.data.noDataReason;
      } else if (machine.inspectionType === "ct") {
        // Only blank inspection data fields, preserve physicist data (pname, pdate)
        blankFields(["time", "kvp", "ma", "mas", "operator_scatter"]);
        finalData["time"] = machine.data.noDataReason;
      } else if (machine.inspectionType === "cabinet") {
        blankFields(["entrance", "exit", "operator_scatter"]);
        finalData["entrance"] = machine.data.noDataReason;
      } else if (
        machine.inspectionType === "cbct" ||
        machine.inspectionType === "panoramic"
      ) {
        // CBCT and Panoramic use dental template but only have scatter fields
        blankFields(["6 foot", "operator location"]);
        finalData["6 foot"] = machine.data.noDataReason;
      } else if (machine.inspectionType === "accelerator") {
        blankFields(["door_scatter", "console_scatter"]);
        finalData["door_scatter"] = machine.data.noDataReason;
      } else if (machine.inspectionType === "non_mqsa") {
        // Blank all non-MQSA fields
        blankFields([
          "phantom_kvp1",
          "phantom_mas1",
          "phantom_R1",
          "phantom_time1",
          "phantom_kvp2",
          "phantom_mas2",
          "phantom_R2",
          "phantom_time2",
          "phantom_kvp3",
          "phantom_mas3",
          "phantom_R3",
          "phantom_time3",
          "phantom_kvp4",
          "phantom_mas4",
          "phantom_R4",
          "phantom_time4",
          "manual_preset_kvp1",
          "manual_preset_mas",
          "manual_kvp1",
          "manual_hvl1",
          "manual_preset_kvp2",
          "manual_kvp2",
          "manual_hvl2",
          "manual_preset_kvp3",
          "manual_kvp3",
          "manual_hvl3",
          "manual_preset_kvp4",
          "manual_kvp4",
          "manual_hvl4",
          "stereo_preset_kvp1",
          "stereo_preset_mas",
          "stereo_kvp1",
          "stereo_hvl1",
          "stereo_preset_kvp2",
          "stereo_kvp2",
          "stereo_hvl2",
          "six_foot_input",
          "six_foot_output",
          "operator",
        ]);
        finalData["phantom_kvp1"] = machine.data.noDataReason;
      }
    } else {
      // --- STANDARD LOGIC ---
      if (machine.inspectionType === "dental") {
        finalData["preset kvp"] = machine.data["preset_kvp"];
        finalData["preset mas"] = machine.data["preset_mas"];
        finalData["preset time"] = machine.data["preset_time"];
        if (!finalData["operator location"])
          finalData["operator location"] = "<1";
      }

      // CBCT and Panoramic use dental template, need presets and scatter defaults
      if (
        machine.inspectionType === "cbct" ||
        machine.inspectionType === "panoramic"
      ) {
        finalData["preset kvp"] = machine.data["preset_kvp"];
        finalData["preset mas"] = machine.data["preset_mas"];
        finalData["preset time"] = machine.data["preset_time"];
        if (!finalData["operator location"])
          finalData["operator location"] = "<1";
      }

      if (machine.inspectionType === "general") {
        finalData["preset_kvp1"] = machine.data["g1_preset_kvp"] || "70";
        finalData["mas1"] = machine.data["g1_preset_mas"] || "10";
        finalData["preset_time1"] = machine.data["g1_preset_time"] || "";
        finalData["preset_kvp2"] = machine.data["g2_preset_kvp"] || "70";
        finalData["mas2"] = machine.data["g2_preset_mas"] || "16";
        finalData["preset_time2"] = machine.data["g2_preset_time"] || "";
        finalData["preset_kvp3"] = machine.data["g3_preset_kvp"] || "70";
        finalData["mas3"] = machine.data["g3_preset_mas"] || "20";
        finalData["preset_time3"] = machine.data["g3_preset_time"] || "";
        finalData["mas4"] = machine.data["g4_preset_mas"] || "40";

        if (!finalData["g6_scatter"]) finalData["g6_scatter"] = "<1";
        const g1_mr = parseFloat(machine.data["g1_mr"] || "0");
        const mas1 = parseFloat(finalData["mas1"]);
        finalData["g1_calc"] =
          g1_mr > 0 && mas1 > 0 ? (g1_mr / mas1).toFixed(2) : "";

        const mas2 = parseFloat(finalData["mas2"]);
        const r1 = parseFloat(machine.data["g2a_mr"] || "0");
        const r2 = parseFloat(machine.data["g2b_mr"] || "0");
        const r3 = parseFloat(machine.data["g2c_mr"] || "0");
        const r4 = parseFloat(machine.data["g2d_mr"] || "0");
        let count = 0,
          sum = 0;
        if (r1 > 0) {
          sum += r1;
          count++;
        }
        if (r2 > 0) {
          sum += r2;
          count++;
        }
        if (r3 > 0) {
          sum += r3;
          count++;
        }
        if (r4 > 0) {
          sum += r4;
          count++;
        }

        if (count > 0) {
          const avg = sum / count;
          finalData["g2_avg"] = avg.toFixed(2);
          if (mas2 > 0) finalData["g2_calc"] = (avg / mas2).toFixed(2);
        }

        const g3_mr = parseFloat(machine.data["g3_mr"] || "0");
        const mas3 = parseFloat(finalData["mas3"]);
        finalData["g3_calc"] =
          g3_mr > 0 && mas3 > 0 ? (g3_mr / mas3).toFixed(2) : "";
      }

      if (
        machine.inspectionType === "analytical" ||
        machine.inspectionType === "bone_density" ||
        machine.inspectionType === "industrial" // Added here
      ) {
        if (!finalData["scatter_6ft"]) finalData["scatter_6ft"] = "<1";
        if (!finalData["scatter_operator"])
          finalData["scatter_operator"] = "<1";
      }

      if (machine.inspectionType === "fluoroscope") {
        // Map inputs from steps
        finalData["ma"] = machine.data["f1_preset_mas"];

        // HVL logic: combine Value + KVP
        const hvlVal = machine.data["hvl"] || "";
        const hvlKvp = machine.data["f1_preset_kvp"] || "120"; // CHANGED TO USE F1 PRESET OR 120
        if (hvlVal) {
          finalData["hvl"] = `${hvlVal} @ ${hvlKvp}`;
        } else {
          finalData["hvl"] = "";
        }

        // PHYSICIST HVL LOGIC
        const physHvl = machine.data["phvl"] || "";
        const physHvlKvp = machine.data["phvl_kvp"] || "";
        if (physHvl) {
          finalData["phvl"] = `${physHvl} @ ${physHvlKvp}`;
        }

        // HLC / BOOST MAPPING
        if (machine.data["has_hlc"] === "true") {
          finalData["ma_boost"] = machine.data["f1_boost_preset_mas"];
          finalData["kvp_boost"] = machine.data["kvp_boost"];
          finalData["r/min_boost"] = machine.data["r/min_boost"];
          finalData["pkvp_boost"] = machine.data["pkvp_boost"];
          finalData["pma_boost"] = machine.data["pma_boost"];
          finalData["pr/min_boost"] = machine.data["pr/min_boost"];
        } else {
          // Clear boost data if HLC unchecked
          const boostFields = [
            "ma_boost",
            "kvp_boost",
            "r/min_boost",
            "pkvp_boost",
            "pma_boost",
            "pr/min_boost",
          ];
          boostFields.forEach((f) => (finalData[f] = ""));
        }
      }

      if (machine.inspectionType === "ct") {
        // Only one of mA or mAs is usually filled.
        // Blank out the other.
        if (!machine.data["mas"]) finalData["mas"] = "";
        if (!machine.data["ma"]) finalData["ma"] = "";
        // Default scatter to <1 if empty
        if (!finalData["operator_scatter"])
          finalData["operator_scatter"] = "<1";
      }

      if (machine.inspectionType === "cabinet") {
        if (!finalData["entrance"]) finalData["entrance"] = "<1";
        if (!finalData["exit"]) finalData["exit"] = "<1";
        if (!finalData["operator_scatter"])
          finalData["operator_scatter"] = "<1";
      }

      if (machine.inspectionType === "accelerator") {
        if (!finalData["door_scatter"]) finalData["door_scatter"] = "<1";
        if (!finalData["console_scatter"]) finalData["console_scatter"] = "<1";
        // Map manual entry fields to template tags
        finalData["num_tubes"] = machine.data["num_tubes"] || "1";
        finalData["max"] = machine.data["max_energy"] || "";
        finalData["required"] = machine.data["license_required"] || "";
        finalData["license"] = machine.data["license_number"] || "";
        finalData["rso"] = machine.data["rso_name"] || "";
        finalData["onboard"] = machine.data["onboard_imaging"] || "";
        finalData["door"] = machine.data["door_scatter"] || "<1";
        finalData["console"] = machine.data["console_scatter"] || "<1";
      }

      // Non-MQSA handling
      if (machine.inspectionType === "non_mqsa") {
        const nmqsaType = machine.data["nmqsa_type"];

        // Standard fields
        const standardPhantomFields = [
          "phantom_kvp1",
          "phantom_mas1",
          "phantom_R1",
          "phantom_time1",
          "phantom_kvp2",
          "phantom_mas2",
          "phantom_R2",
          "phantom_time2",
          "phantom_kvp3",
          "phantom_mas3",
          "phantom_R3",
          "phantom_time3",
          "phantom_kvp4",
          "phantom_mas4",
          "phantom_R4",
          "phantom_time4",
        ];
        const standardManualFields = [
          "manual_preset_kvp1",
          "manual_preset_mas",
          "manual_kvp1",
          "manual_hvl1",
          "manual_preset_kvp2",
          "manual_kvp2",
          "manual_hvl2",
          "manual_preset_kvp3",
          "manual_kvp3",
          "manual_hvl3",
          "manual_preset_kvp4",
          "manual_kvp4",
          "manual_hvl4",
        ];
        const standardFields = [
          ...standardPhantomFields,
          ...standardManualFields,
        ];

        // Stereotactic fields
        const stereoFields = [
          "stereo_preset_kvp1",
          "stereo_preset_mas",
          "stereo_kvp1",
          "stereo_hvl1",
          "stereo_preset_kvp2",
          "stereo_kvp2",
          "stereo_hvl2",
        ];

        // Cabinet fields
        const cabinetFields = ["six_foot_input", "six_foot_output", "operator"];

        if (nmqsaType === "standard") {
          // Blank stereo and cabinet fields
          stereoFields.forEach((f) => (finalData[f] = ""));
          cabinetFields.forEach((f) => (finalData[f] = ""));

          // Map Preset values to Template tags
          finalData["manual_preset_kvp1"] =
            machine.data["nmqsa_m1_preset_kvp"] || "25";
          finalData["manual_preset_mas"] =
            machine.data["nmqsa_m1_preset_mas"] || "";
          finalData["manual_preset_kvp2"] =
            machine.data["nmqsa_m2_preset_kvp"] || "27";
          finalData["manual_preset_kvp3"] =
            machine.data["nmqsa_m3_preset_kvp"] || "29";
          finalData["manual_preset_kvp4"] =
            machine.data["nmqsa_m4_preset_kvp"] || "31";
        } else if (nmqsaType === "stereotactic") {
          // Blank standard and cabinet fields
          standardFields.forEach((f) => (finalData[f] = ""));
          cabinetFields.forEach((f) => (finalData[f] = ""));

          // Map Preset values to Template tags
          finalData["stereo_preset_kvp1"] =
            machine.data["nmqsa_s1_preset_kvp"] || "28";
          finalData["stereo_preset_mas"] =
            machine.data["nmqsa_s1_preset_mas"] || "";
          finalData["stereo_preset_kvp2"] =
            machine.data["nmqsa_s2_preset_kvp"] || "31";
        } else if (nmqsaType === "cabinet") {
          // Blank standard and stereo fields
          standardFields.forEach((f) => (finalData[f] = ""));
          stereoFields.forEach((f) => (finalData[f] = ""));
          // Default cabinet scatter to <1
          if (!finalData["six_foot_input"]) finalData["six_foot_input"] = "<1";
          if (!finalData["six_foot_output"])
            finalData["six_foot_output"] = "<1";
          if (!finalData["operator"]) finalData["operator"] = "<1";
        } else if (nmqsaType === "cabinet") {
          // Blank standard and stereo fields
          standardFields.forEach((f) => (finalData[f] = ""));
          stereoFields.forEach((f) => (finalData[f] = ""));
          // Default cabinet scatter to <1
          if (!finalData["six_foot_input"]) finalData["six_foot_input"] = "<1";
          if (!finalData["six_foot_output"])
            finalData["six_foot_output"] = "<1";
          if (!finalData["operator"]) finalData["operator"] = "<1";
        } else {
          // No subtype selected - blank all
          standardFields.forEach((f) => (finalData[f] = ""));
          stereoFields.forEach((f) => (finalData[f] = ""));
          cabinetFields.forEach((f) => (finalData[f] = ""));
        }
      }
    }
    return finalData;
  };

  // --- ZIP DOWNLOADS (facility list and history) ---
  // CBCT and Panoramic use the dental template
  const getTemplateType = (machine: Machine) =>
    machine.inspectionType === "cbct" || machine.inspectionType === "panoramic"
      ? "dental"
      : machine.inspectionType;

  // Builds and downloads a zip of machine pages. Machines whose template
  // isn't uploaded are left out, and a warning lists which ones.
  const downloadMachinePagesZip = (
    completedMachines: Machine[],
    zipFilename: string,
    getReportDate: (machine: Machine) => Date
  ) => {
    // Template type -> locations of the machines skipped for lack of it
    const skipped: Record<string, string[]> = {};
    const zip = new PizZip();
    let pageCount = 0;
    try {
      completedMachines.forEach((machine) => {
        const templateType = getTemplateType(machine);
        const templateBuffer = templates[templateType];
        if (!templateBuffer) {
          (skipped[templateType] ||= []).push(machine.location);
          return;
        }

        const data = getMachineData(machine, getReportDate(machine));
        const zipDoc = new PizZip(templateBuffer);
        const doc = new Docxtemplater(zipDoc, {
          paragraphLoop: true,
          linebreaks: true,
          nullGetter: () => "",
        });
        doc.render(data);
        const blob = doc.getZip().generate({ type: "arraybuffer" });
        zip.file(`Inspection_${machine.location}.docx`, blob);
        pageCount++;
      });

      if (pageCount > 0) {
        const content = zip.generate({ type: "blob" });
        saveAs(content, zipFilename);
      }
    } catch (e) {
      console.error(e);
      alert("Error generating zip. Check your template tags!");
      return;
    }

    const skippedTypes = Object.keys(skipped);
    if (skippedTypes.length === 0) return;
    const skippedList = skippedTypes
      .map(
        (type) =>
          `  • ${TEMPLATE_LABELS[type] || type} template: ${skipped[type].join(
            ", "
          )}`
      )
      .join("\n");
    alert(
      pageCount > 0
        ? `Some machine pages were skipped because their templates aren't uploaded:\n${skippedList}\n\nUpload the missing templates in Settings > Templates, then download again to include them.`
        : `Nothing was downloaded because the templates for these machine pages aren't uploaded:\n${skippedList}\n\nUpload the missing templates in Settings > Templates, then try again.`
    );
  };

  const safeFileName = (name: string) =>
    name.replace(/[^a-z0-9]/gi, "_").replace(/_{2,}/g, "_");

  // --- DOWNLOAD ZIP HANDLER (SCOPED TO ACTIVE FACILITY) ---
  const handleDownloadZip = (targetEntityId: string) => {
    const facilityMachines = machines.filter(
      (m) => m.entityId === targetEntityId
    );
    if (facilityMachines.length === 0) return;
    // Use the facility name from the first machine for the filename
    const entityName = facilityMachines[0]?.registrantName || "Facility";
    downloadMachinePagesZip(
      facilityMachines.filter((m) => m.isComplete),
      `${safeFileName(entityName)}_Machine_Pages.zip`,
      () => new Date()
    );
  };

  // --- DOWNLOAD HISTORY ZIP ---
  const handleDownloadHistoryZip = (entry: HistoryEntry) => {
    const completedMachines = entry.machines.filter((m) => m.isComplete);
    if (completedMachines.length === 0) {
      alert("No completed machines to download.");
      return;
    }
    downloadMachinePagesZip(
      completedMachines,
      `${safeFileName(entry.facilityName)}_History.zip`,
      // Print the date the machine was completed. Machines archived before
      // that was recorded fall back to the date the facility was archived.
      (machine) => new Date(machine.completedAt || entry.completedAt)
    );
  };

  const generateDoc = (machine: Machine) => {
    // CBCT and Panoramic use the dental template
    const templateType =
      machine.inspectionType === "cbct" ||
      machine.inspectionType === "panoramic"
        ? "dental"
        : machine.inspectionType;
    const selectedTemplate = templates[templateType];
    if (!selectedTemplate) {
      alert(
        `Please upload the ${
          TEMPLATE_LABELS[templateType] || templateType
        } Template in Settings`
      );
      return;
    }
    const finalData = getMachineData(machine);
    createWordDoc(
      selectedTemplate,
      finalData,
      `Inspection_${machine.location}.docx`
    );
  };

  // --- FACILITY HELPERS ---
  const getFacilities = () => {
    const groups: {
      [key: string]: {
        name: string;
        entityId: string;
        count: number;
        complete: number;
      };
    } = {};
    machines.forEach((m) => {
      // Group by entityId to handle facilities with the same name but different entity IDs
      if (!groups[m.entityId]) {
        groups[m.entityId] = {
          name: m.registrantName,
          entityId: m.entityId,
          count: 0,
          complete: 0,
        };
      }
      groups[m.entityId].count++;
      if (m.isComplete) groups[m.entityId].complete++;
    });
    // Sort by entityId numerically (handles IDs starting with 0 like "0108")
    return Object.values(groups).sort((a, b) => {
      const numA = parseInt(a.entityId, 10);
      const numB = parseInt(b.entityId, 10);
      // If both are valid numbers, sort numerically
      if (!isNaN(numA) && !isNaN(numB)) {
        return numA - numB;
      }
      // Fall back to string comparison for non-numeric IDs
      return a.entityId.localeCompare(b.entityId);
    });
  };

  const deleteFacility = async (
    entityId: string,
    facilityName: string,
    e: React.MouseEvent
  ) => {
    e.stopPropagation();
    if (
      window.confirm(`Delete facility "${facilityName}" and all its machines?`)
    ) {
      // Archive to history (best-effort; don't block the delete on it)
      archiveFacilityToHistory(entityId, facilityName)
        .then(pruneHistory)
        .catch((err) =>
          console.error("Failed to archive facility to history:", err)
        );

      // Get machines to delete from Firestore
      const machinesToDelete = machines.filter((m) => m.entityId === entityId);
      machinesToDelete.forEach((m) => deleteMachineFromFirestore(m.id));
      setMachines((prev) => prev.filter((m) => m.entityId !== entityId));
      if (facilityNotes[entityId]) saveFacilityNote(entityId, "");
    }
  };

  const deleteAllFacilities = async () => {
    if (window.confirm("Are you sure you want to clear ALL facilities?")) {
      // Get unique facilities to archive
      const uniqueFacilities = new Map<string, string>();
      machines.forEach((m) => {
        if (!uniqueFacilities.has(m.entityId)) {
          uniqueFacilities.set(m.entityId, m.registrantName);
        }
      });

      // Archive each facility to history (best-effort; don't block the delete on it)
      const archives: Promise<void>[] = [];
      uniqueFacilities.forEach((facilityName, entityId) => {
        archives.push(archiveFacilityToHistory(entityId, facilityName));
      });
      Promise.all(archives)
        .then(pruneHistory)
        .catch((err) =>
          console.error("Failed to archive facilities to history:", err)
        );

      // Delete all machines from Firestore
      machines.forEach((m) => deleteMachineFromFirestore(m.id));
      setMachines([]);
      Object.keys(facilityNotes).forEach((id) => saveFacilityNote(id, ""));
    }
  };

  const activeMachine = machines.find((m) => m.id === activeMachineId);
  // DETERMINE STEPS BASED ON TYPE
  let currentSteps = DENTAL_STEPS;
  if (activeMachine?.inspectionType === "general") currentSteps = GENERAL_STEPS;
  if (activeMachine?.inspectionType === "analytical")
    currentSteps = ANALYTICAL_STEPS;
  if (activeMachine?.inspectionType === "bone_density")
    currentSteps = BONE_DENSITY_STEPS;
  if (activeMachine?.inspectionType === "industrial")
    currentSteps = INDUSTRIAL_STEPS;
  if (activeMachine?.inspectionType === "cbct") currentSteps = CBCT_STEPS;
  if (activeMachine?.inspectionType === "panoramic")
    currentSteps = PANORAMIC_STEPS;
  if (activeMachine?.inspectionType === "fluoroscope") {
    const hasHLC = activeMachine.data["has_hlc"] === "true";

    // BUILD FLUORO STEPS DYNAMICALLY
    const fluoroSteps = [
      FLUORO_STEPS[0], // 1. Max Exposure (Standard)
    ];

    if (hasHLC) {
      fluoroSteps.push(FLUORO_BOOST_MEASURE_STEP); // 2. Max Exposure (Boost)
    }

    // Removed old step 2 (HVL) as it's merged

    // PHYSICIST DATA (Merged Step)
    const reportStep = {
      ...FLUORO_STEPS[1], // Was index 2, now index 1 in the constant definition list
      label: `${hasHLC ? "2" : "2"}. Physicist Report Data`,
      fields: [...FLUORO_STEPS[1].fields],
      indices: [...FLUORO_STEPS[1].indices],
    };

    fluoroSteps.push(reportStep);
    currentSteps = fluoroSteps;
  }
  if (activeMachine?.inspectionType === "ct") currentSteps = CT_STEPS;
  if (activeMachine?.inspectionType === "cabinet") currentSteps = CABINET_STEPS;
  if (activeMachine?.inspectionType === "accelerator")
    currentSteps = ACCELERATOR_STEPS;
  if (activeMachine?.inspectionType === "non_mqsa") {
    const nmqsaType = activeMachine.data.nmqsa_type;
    if (nmqsaType === "standard") {
      currentSteps = [
        ...NON_MQSA_STANDARD_PHANTOM_STEPS,
        ...NON_MQSA_STANDARD_MANUAL_STEPS,
      ];
    } else if (nmqsaType === "stereotactic") {
      currentSteps = NON_MQSA_STEREO_STEPS;
    } else if (nmqsaType === "cabinet") {
      currentSteps = NON_MQSA_CABINET_STEPS;
    } else {
      currentSteps = []; // No steps until subtype is selected
    }
  }
  const activeFacilityMachines = machines
    .filter((m) => m.entityId === activeFacilityId)
    .sort((a, b) => a.location.localeCompare(b.location));
  useEffect(() => {
    if (view === "mobile-form" && activeMachine && apiKey) {
      if (
        !activeMachine.make &&
        !activeMachine.model &&
        !activeMachine.serial
      ) {
        parseDetailsWithGemini(activeMachine);
      }
    }
  }, [view, activeMachineId]);

  // When an inspection opens, remember its '# of Tubes' as the last valid
  // value (or its tube group's size, if the saved value is bad or empty)
  useEffect(() => {
    if (view !== "mobile-form" || !activeMachine) return;
    const saved = activeMachine.data["num_tubes"] || "";
    lastValidTubeCount.current[activeMachine.id] = isValidTubeCount(saved)
      ? saved
      : String(getTubeGroupSize(activeMachine));
  }, [view, activeMachineId]);

  // --- UI ROUTER ---

  // Auth Loading State
  if (authLoading) {
    return (
      <div className="min-h-screen bg-blue-100 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="h-8 w-8 animate-spin text-blue-600 mx-auto mb-4" />
          <p className="text-slate-500">Loading...</p>
        </div>
      </div>
    );
  }

  // --- AUTH SCREENS (welcome / login / signup / complete profile) ---
  const authInputClass =
    "w-full pl-10 pr-3 py-3 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-slate-800 bg-white";
  const authLabelClass =
    "text-xs font-bold text-slate-500 uppercase block mb-1";

  const renderAuthInput = (
    label: string,
    icon: React.ReactNode,
    props: React.InputHTMLAttributes<HTMLInputElement>
  ) => (
    <div>
      <label className={authLabelClass}>{label}</label>
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
          {icon}
        </span>
        <input {...props} className={authInputClass} />
      </div>
    </div>
  );

  const renderAuthError = () =>
    authError && (
      <div className="bg-red-50 border border-red-200 text-red-600 p-3 rounded-lg mb-4 text-sm flex items-start gap-2">
        <AlertCircle size={16} className="mt-0.5 shrink-0" />
        <span>{authError}</span>
      </div>
    );

  // Green or red message box for the Profile tab's forms
  const renderFormMessage = (
    message: { kind: "success" | "error"; text: string } | null
  ) =>
    message && (
      <div
        className={`p-3 rounded-lg text-sm flex items-start gap-2 border ${
          message.kind === "success"
            ? "bg-emerald-50 border-emerald-200 text-emerald-700"
            : "bg-red-50 border-red-200 text-red-600"
        }`}
      >
        {message.kind === "success" ? (
          <CheckCircle size={16} className="mt-0.5 shrink-0" />
        ) : (
          <AlertCircle size={16} className="mt-0.5 shrink-0" />
        )}
        <span>{message.text}</span>
      </div>
    );

  const renderAuthShell = (content: React.ReactNode) => (
    <div className="min-h-screen bg-gradient-to-br from-blue-600 via-blue-700 to-blue-900 flex items-center justify-center p-4 relative overflow-hidden font-sans">
      {/* Decorative background rings */}
      <div className="absolute -top-32 -right-32 w-96 h-96 rounded-full border-[40px] border-white/5 pointer-events-none" />
      <div className="absolute -bottom-40 -left-40 w-[28rem] h-[28rem] rounded-full border-[48px] border-white/5 pointer-events-none" />
      <div className="absolute top-1/3 left-10 w-24 h-24 rounded-full bg-white/5 blur-2xl pointer-events-none" />
      <div className="relative w-full max-w-md">{content}</div>
    </div>
  );

  const renderSubmitButton = (label: string, icon: React.ReactNode) => (
    <button
      type="submit"
      disabled={authSubmitting}
      className="w-full py-3 bg-blue-600 text-white font-bold rounded-lg hover:bg-blue-700 active:scale-95 transition-all flex items-center justify-center gap-2 disabled:opacity-60 disabled:active:scale-100"
    >
      {authSubmitting ? <Loader2 size={18} className="animate-spin" /> : icon}
      {label}
    </button>
  );

  // Welcome / Login / Signup
  if (!currentUser) {
    if (authScreen === "welcome") {
      return renderAuthShell(
        <div className="text-center text-white">
          <div className="inline-flex bg-white/15 backdrop-blur p-5 rounded-3xl shadow-2xl ring-1 ring-white/20 mb-6">
            <ScanLine className="text-white h-14 w-14" />
          </div>
          <h1 className="text-6xl font-extrabold tracking-tight mb-3">RLiS</h1>
          <p className="text-2xl font-semibold text-blue-50 mb-2">Welcome</p>
          <p className="text-blue-100 text-sm max-w-xs mx-auto mb-10 leading-relaxed">
            Your X-ray inspection workspace. Import facilities, run
            inspections on site, and generate reports in one place.
          </p>

          <div className="bg-white rounded-2xl shadow-2xl p-6 space-y-3 text-left">
            <button
              onClick={() => switchAuthScreen("login")}
              className="w-full py-3.5 bg-blue-600 text-white font-bold rounded-lg hover:bg-blue-700 active:scale-95 transition-all flex items-center justify-center gap-2"
            >
              <LogIn size={18} />
              Log In
            </button>
            <button
              onClick={() => switchAuthScreen("signup")}
              className="w-full py-3.5 border border-slate-200 text-slate-700 font-bold rounded-lg hover:bg-slate-50 active:scale-95 transition-all flex items-center justify-center gap-2"
            >
              <UserPlus size={18} />
              Sign Up
            </button>
          </div>
        </div>
      );
    }

    // Forgot password
    if (authScreen === "reset") {
      return renderAuthShell(
        <div className="bg-white rounded-2xl shadow-2xl w-full p-8">
          <button
            onClick={() => switchAuthScreen("login")}
            className="p-2 -ml-2 -mt-2 mb-2 text-slate-500 hover:bg-slate-50 rounded-full active:scale-95 transition-transform"
            title="Back"
          >
            <ArrowLeft size={20} />
          </button>

          <div className="flex items-center justify-center gap-3 mb-6">
            <div className="bg-blue-600 p-3 rounded-xl">
              <ScanLine className="text-white h-7 w-7" />
            </div>
            <h1 className="text-3xl font-bold text-slate-800">RLiS</h1>
          </div>

          <h2 className="text-xl font-bold text-slate-700 mb-1 text-center">
            Reset Your Password
          </h2>

          {resetEmailSent ? (
            <>
              <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 p-3 rounded-lg my-6 text-sm flex items-start gap-2">
                <CheckCircle size={16} className="mt-0.5 shrink-0" />
                <span>
                  If an account exists for {authEmail.trim()}, we've sent it a
                  link to reset your password. Check your inbox (and spam
                  folder), then come back and log in.
                </span>
              </div>
              <button
                onClick={() => switchAuthScreen("login")}
                className="w-full py-3 bg-blue-600 text-white font-bold rounded-lg hover:bg-blue-700 active:scale-95 transition-all flex items-center justify-center gap-2"
              >
                <LogIn size={18} />
                Back to Log In
              </button>
            </>
          ) : (
            <>
              <p className="text-sm text-slate-400 text-center mb-6">
                Enter your email and we'll send you a link to set a new
                password
              </p>

              {renderAuthError()}

              <form
                onSubmit={handlePasswordReset}
                className="space-y-4"
                noValidate
              >
                {renderAuthInput("Email", <Mail size={16} />, {
                  type: "email",
                  value: authEmail,
                  onChange: (e) => setAuthEmail(e.target.value),
                  placeholder: "you@example.com",
                  autoComplete: "email",
                })}
                {renderSubmitButton("Send Reset Link", <Mail size={18} />)}
              </form>
            </>
          )}
        </div>
      );
    }

    const isLogin = authScreen === "login";
    return renderAuthShell(
      <div className="bg-white rounded-2xl shadow-2xl w-full p-8">
        <button
          onClick={() => switchAuthScreen("welcome")}
          className="p-2 -ml-2 -mt-2 mb-2 text-slate-500 hover:bg-slate-50 rounded-full active:scale-95 transition-transform"
          title="Back"
        >
          <ArrowLeft size={20} />
        </button>

        <div className="flex items-center justify-center gap-3 mb-6">
          <div className="bg-blue-600 p-3 rounded-xl">
            <ScanLine className="text-white h-7 w-7" />
          </div>
          <h1 className="text-3xl font-bold text-slate-800">RLiS</h1>
        </div>

        <h2 className="text-xl font-bold text-slate-700 mb-1 text-center">
          {isLogin ? "Welcome Back" : "Create Your Account"}
        </h2>
        <p className="text-sm text-slate-400 text-center mb-6">
          {isLogin
            ? "Log in with your email and password"
            : "Your name will appear as the inspector on your reports"}
        </p>

        {renderAuthError()}

        <form onSubmit={handleEmailAuth} className="space-y-4" noValidate>
          {!isLogin && (
            <>
              <div className="grid grid-cols-2 gap-3">
                {renderAuthInput("First Name", <User size={16} />, {
                  type: "text",
                  value: authFirstName,
                  onChange: (e) => setAuthFirstName(e.target.value),
                  placeholder: "First",
                  autoComplete: "given-name",
                })}
                {renderAuthInput("Last Name", <User size={16} />, {
                  type: "text",
                  value: authLastName,
                  onChange: (e) => setAuthLastName(e.target.value),
                  placeholder: "Last",
                  autoComplete: "family-name",
                })}
              </div>
              {renderAuthInput("Institution", <Building2 size={16} />, {
                type: "text",
                value: authInstitution,
                onChange: (e) => setAuthInstitution(e.target.value),
                placeholder: "Your institution",
                autoComplete: "organization",
              })}
            </>
          )}
          {renderAuthInput("Email", <Mail size={16} />, {
            type: "email",
            value: authEmail,
            onChange: (e) => setAuthEmail(e.target.value),
            placeholder: "you@example.com",
            autoComplete: "email",
          })}
          {renderAuthInput("Password", <Lock size={16} />, {
            type: "password",
            value: authPassword,
            onChange: (e) => setAuthPassword(e.target.value),
            placeholder: isLogin ? "Enter password" : "At least 6 characters",
            autoComplete: isLogin ? "current-password" : "new-password",
          })}
          {isLogin && (
            <div className="text-right -mt-2">
              <button
                type="button"
                onClick={() => switchAuthScreen("reset")}
                className="text-xs text-blue-600 font-bold hover:underline"
              >
                Forgot password?
              </button>
            </div>
          )}
          {renderSubmitButton(
            isLogin ? "Log In" : "Create Account",
            isLogin ? <LogIn size={18} /> : <ArrowRight size={18} />
          )}
        </form>

        <p className="text-center text-sm text-slate-500 mt-6">
          {isLogin ? (
            <>
              Don't have an account?{" "}
              <button
                onClick={() => switchAuthScreen("signup")}
                className="text-blue-600 font-bold hover:underline"
              >
                Sign up
              </button>
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button
                onClick={() => switchAuthScreen("login")}
                className="text-blue-600 font-bold hover:underline"
              >
                Log in
              </button>
            </>
          )}
        </p>
      </div>
    );
  }

  // Profile still loading after login
  if (profileLoading) {
    return (
      <div className="min-h-screen bg-blue-100 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="h-8 w-8 animate-spin text-blue-600 mx-auto mb-4" />
          <p className="text-slate-500">Loading...</p>
        </div>
      </div>
    );
  }

  // Signed in but no name on file (e.g. accounts created before sign-up asked for it)
  if (!userProfile) {
    return renderAuthShell(
      <div className="bg-white rounded-2xl shadow-2xl w-full p-8">
        <div className="flex items-center justify-center gap-3 mb-6">
          <div className="bg-blue-600 p-3 rounded-xl">
            <ScanLine className="text-white h-7 w-7" />
          </div>
          <h1 className="text-3xl font-bold text-slate-800">RLiS</h1>
        </div>
        <h2 className="text-xl font-bold text-slate-700 mb-1 text-center">
          Complete Your Profile
        </h2>
        <p className="text-sm text-slate-400 text-center mb-6">
          Your name will appear as the inspector on your reports
        </p>

        {renderAuthError()}

        <form onSubmit={handleCompleteProfile} className="space-y-4" noValidate>
          <div className="grid grid-cols-2 gap-3">
            {renderAuthInput("First Name", <User size={16} />, {
              type: "text",
              value: authFirstName,
              onChange: (e) => setAuthFirstName(e.target.value),
              placeholder: "First",
              autoComplete: "given-name",
            })}
            {renderAuthInput("Last Name", <User size={16} />, {
              type: "text",
              value: authLastName,
              onChange: (e) => setAuthLastName(e.target.value),
              placeholder: "Last",
              autoComplete: "family-name",
            })}
          </div>
          {renderAuthInput("Institution", <Building2 size={16} />, {
            type: "text",
            value: authInstitution,
            onChange: (e) => setAuthInstitution(e.target.value),
            placeholder: "Your institution",
            autoComplete: "organization",
          })}
          {renderSubmitButton("Continue", <ArrowRight size={18} />)}
        </form>

        <p className="text-center text-xs text-slate-400 mt-6">
          Signed in as {currentUser.email} ·{" "}
          <button
            onClick={handleLogout}
            className="text-blue-600 font-bold hover:underline"
          >
            Sign out
          </button>
        </p>
      </div>
    );
  }

  if (view === "settings")
    return (
      <div className="min-h-screen bg-blue-100 p-6 font-sans">
        <button
          onClick={() => setView("facility-list")}
          className="mb-6 flex gap-2 font-bold text-slate-600 active:scale-95 transition-transform"
        >
          <ArrowLeft /> Back
        </button>
        <h1 className="text-2xl font-bold mb-4 text-slate-800">Settings</h1>

        {/* Tab Navigation */}
        <div className="flex flex-wrap gap-2 mb-6">
          <button
            onClick={() => setSettingsTab("profile")}
            className={`px-4 py-2 rounded-lg font-bold text-sm transition-colors ${
              settingsTab === "profile"
                ? "bg-blue-600 text-white"
                : "bg-white text-slate-600 border border-slate-200 hover:bg-slate-50"
            }`}
          >
            <div className="flex items-center gap-2">
              <User size={16} />
              Profile
            </div>
          </button>
          <button
            onClick={() => setSettingsTab("apiKey")}
            className={`px-4 py-2 rounded-lg font-bold text-sm transition-colors ${
              settingsTab === "apiKey"
                ? "bg-blue-600 text-white"
                : "bg-white text-slate-600 border border-slate-200 hover:bg-slate-50"
            }`}
          >
            <div className="flex items-center gap-2">
              <Key size={16} />
              API Key
            </div>
          </button>
          <button
            onClick={() => setSettingsTab("templates")}
            className={`px-4 py-2 rounded-lg font-bold text-sm transition-colors ${
              settingsTab === "templates"
                ? "bg-blue-600 text-white"
                : "bg-white text-slate-600 border border-slate-200 hover:bg-slate-50"
            }`}
          >
            <div className="flex items-center gap-2">
              <FileText size={16} />
              Templates
            </div>
          </button>
          <button
            onClick={() => setSettingsTab("history")}
            className={`px-4 py-2 rounded-lg font-bold text-sm transition-colors ${
              settingsTab === "history"
                ? "bg-blue-600 text-white"
                : "bg-white text-slate-600 border border-slate-200 hover:bg-slate-50"
            }`}
          >
            <div className="flex items-center gap-2">
              <Clock size={16} />
              History
            </div>
          </button>
        </div>

        <div className="space-y-6">
          {/* Profile Tab Content */}
          {settingsTab === "profile" && (
            <>
              {/* NAME & INSTITUTION */}
              <form
                onSubmit={handleProfileSave}
                noValidate
                className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm space-y-4"
              >
                <div className="flex items-center gap-2">
                  <User className="text-blue-500" size={20} />
                  <h3 className="font-bold text-slate-700">Your Details</h3>
                </div>
                <p className="text-[11px] text-slate-400 -mt-2">
                  Your name and initials appear as the inspector on your
                  reports.
                </p>
                {renderFormMessage(profileMessage)}
                <div className="grid grid-cols-2 gap-3">
                  {renderAuthInput("First Name", <User size={16} />, {
                    type: "text",
                    value: profileForm.firstName,
                    onChange: (e) =>
                      setProfileForm((p) => ({ ...p, firstName: e.target.value })),
                    autoComplete: "given-name",
                  })}
                  {renderAuthInput("Last Name", <User size={16} />, {
                    type: "text",
                    value: profileForm.lastName,
                    onChange: (e) =>
                      setProfileForm((p) => ({ ...p, lastName: e.target.value })),
                    autoComplete: "family-name",
                  })}
                </div>
                {renderAuthInput("Institution", <Building2 size={16} />, {
                  type: "text",
                  value: profileForm.institution,
                  onChange: (e) =>
                    setProfileForm((p) => ({
                      ...p,
                      institution: e.target.value,
                    })),
                  autoComplete: "organization",
                })}
                {renderAuthInput("Email", <Mail size={16} />, {
                  type: "email",
                  value: currentUser.email || "",
                  readOnly: true,
                  disabled: true,
                  autoComplete: "username",
                })}

                {/* PASSWORD: masked until "Change password" is clicked, then
                    it becomes the current password and the new ones appear */}
                {changingPassword ? (
                  <>
                    {renderAuthInput("Current Password", <Lock size={16} />, {
                      type: "password",
                      value: currentPassword,
                      onChange: (e) => setCurrentPassword(e.target.value),
                      placeholder: "Enter current password",
                      autoComplete: "current-password",
                      autoFocus: true,
                    })}
                    <div className="flex justify-between -mt-2">
                      <button
                        type="button"
                        onClick={handleProfileResetEmail}
                        className="text-xs text-blue-600 font-bold hover:underline"
                      >
                        Forgot your current password?
                      </button>
                      <button
                        type="button"
                        onClick={cancelPasswordChange}
                        className="text-xs text-slate-500 font-bold hover:underline"
                      >
                        Cancel
                      </button>
                    </div>
                    {renderAuthInput("New Password", <Lock size={16} />, {
                      type: "password",
                      value: newPassword,
                      onChange: (e) => setNewPassword(e.target.value),
                      placeholder: "At least 6 characters",
                      autoComplete: "new-password",
                    })}
                    {renderAuthInput("Confirm New Password", <Lock size={16} />, {
                      type: "password",
                      value: confirmPassword,
                      onChange: (e) => setConfirmPassword(e.target.value),
                      placeholder: "Type it again",
                      autoComplete: "new-password",
                    })}
                  </>
                ) : (
                  <>
                    {renderAuthInput("Password", <Lock size={16} />, {
                      type: "text",
                      value: "********",
                      readOnly: true,
                      disabled: true,
                      tabIndex: -1,
                    })}
                    <div className="-mt-2">
                      <button
                        type="button"
                        onClick={openPasswordChange}
                        className="text-xs text-blue-600 font-bold hover:underline"
                      >
                        Change password
                      </button>
                    </div>
                  </>
                )}

                {/* Only shows once something has been edited */}
                {profileDirty && (
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={profileSaving}
                      className="px-5 py-1.5 bg-blue-600 text-white text-sm font-bold rounded-full shadow-sm hover:bg-blue-700 active:scale-95 transition-all flex items-center gap-1.5 disabled:opacity-60 disabled:active:scale-100"
                    >
                      {profileSaving ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <CheckCircle size={14} />
                      )}
                      Save
                    </button>
                  </div>
                )}
              </form>
            </>
          )}

          {/* API Key Tab Content */}
          {settingsTab === "apiKey" && (
            <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
              <div className="flex items-center gap-2 mb-3">
                <Key className="text-blue-500" size={20} />
                <h3 className="font-bold text-slate-700">Gemini API Key</h3>
              </div>

              <input
                type="text"
                value={apiKey}
                onChange={handleApiKeyChange}
                placeholder="Paste your AIza... key here"
                className="w-full p-3 border rounded bg-slate-50 text-slate-600 font-mono text-sm focus:ring-2 focus:ring-blue-500 outline-none"
              />

              <p className="text-[11px] text-slate-400 mt-2">
                Key is saved to your account.
              </p>
            </div>
          )}

          {/* Templates Tab Content */}
          {settingsTab === "templates" && (
            <>
              {/* TEMPLATE UPLOAD BAR */}
              <label
                onDragOver={handleTemplateDragOver}
                onDragLeave={handleTemplateDragLeave}
                onDrop={handleTemplateDrop}
                className={`flex items-center gap-3 px-4 py-3 rounded-xl border border-dashed cursor-pointer transition-colors ${
                  isTemplateDragging
                    ? "bg-blue-50 border-blue-400"
                    : "bg-white border-slate-300 hover:border-blue-400 hover:bg-slate-50"
                }`}
              >
                <UploadCloud size={20} className="text-blue-600 shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-slate-800">
                    {isTemplateDragging ? "Drop to upload" : "Upload templates"}
                  </p>
                  <p className="text-xs text-slate-400">
                    Drop .docx files or tap to browse. Matched by file name.
                  </p>
                </div>
                <span className="text-xs font-medium text-slate-400 shrink-0">
                  {TEMPLATE_TYPES.filter((t) => templates[t]).length}/
                  {TEMPLATE_TYPES.length} loaded
                </span>
                <input
                  type="file"
                  accept=".doc,.docx"
                  multiple
                  onChange={handleBulkTemplateUpload}
                  className="hidden"
                />
              </label>

              {/* TEMPLATE LIST */}
              <div className="bg-white rounded-xl border border-slate-200 divide-y divide-slate-100 overflow-hidden">
                {(
                  [
                    ["dental", "Dental", Smile],
                    ["general", "General", Zap],
                    ["analytical", "Analytical", Microscope],
                    ["bone_density", "Bone Density", Bone],
                    ["fluoroscope", "Fluoroscope", Activity],
                    ["ct", "CT", Scan],
                    ["industrial", "Industrial", Radio],
                    ["cabinet", "Cabinet / Baggage", Briefcase],
                    ["accelerator", "Accelerator", AlertCircle],
                    ["non_mqsa", "Non-MQSA", Shield],
                  ] as const
                ).map(([type, label, Icon]) => {
                  const loaded = !!templates[type];
                  return (
                    <div
                      key={type}
                      className="flex items-center gap-3 px-4 py-2.5"
                    >
                      <Icon
                        size={16}
                        className={`shrink-0 ${
                          loaded ? "text-slate-600" : "text-slate-300"
                        }`}
                      />
                      <div className="flex-1 min-w-0">
                        <p
                          className={`text-sm font-medium ${
                            loaded ? "text-slate-800" : "text-slate-400"
                          }`}
                        >
                          {label}
                        </p>
                        <p className="text-[11px] text-slate-400 truncate">
                          {loaded ? templateNames[type] : "Not uploaded"}
                        </p>
                      </div>
                      {loaded && (
                        <>
                          <CheckCircle
                            size={14}
                            className="text-emerald-500 shrink-0"
                          />
                          <button
                            onClick={(e) => removeTemplate(type, label, e)}
                            className="p-1.5 text-slate-300 hover:text-red-500 hover:bg-red-50 rounded-md transition-colors shrink-0"
                            title="Remove template"
                          >
                            <Trash2 size={14} />
                          </button>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {/* History Tab Content */}
          {settingsTab === "history" && (
            <div className="space-y-4">
              {inspectionHistory.length === 0 ? (
                <div className="bg-white p-8 rounded-xl border border-slate-200 text-center">
                  <div className="h-12 w-12 bg-slate-100 rounded-full flex items-center justify-center mx-auto mb-3">
                    <Clock className="text-slate-400" size={24} />
                  </div>
                  <p className="text-slate-500 font-medium">
                    No inspection history yet
                  </p>
                  <p className="text-slate-400 text-sm mt-1">
                    Completed facilities will appear here
                  </p>
                </div>
              ) : (
                <>
                  <div className="space-y-3">
                    {inspectionHistory
                      .slice(
                        (historyPage - 1) * HISTORY_PAGE_SIZE,
                        historyPage * HISTORY_PAGE_SIZE
                      )
                      .map((entry) => (
                        <HistoryEntryCard
                          key={entry.id}
                          entry={entry}
                          onDownload={handleDownloadHistoryZip}
                        />
                      ))}
                  </div>

                  {/* PAGINATION */}
                  <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
                    <p className="text-center text-sm font-bold text-slate-700 mb-3">
                      Page {historyPage} of {historyPageCount}
                    </p>
                    <div className="flex items-center justify-center gap-2">
                      <button
                        onClick={() => {
                          setHistoryPage((p) => Math.max(1, p - 1));
                          window.scrollTo(0, 0);
                        }}
                        disabled={historyPage === 1}
                        className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 active:scale-95 transition-all disabled:opacity-40 disabled:active:scale-100"
                        title="Previous page"
                      >
                        <ArrowLeft size={16} />
                      </button>
                      <div className="flex flex-wrap justify-center gap-1">
                        {Array.from({ length: historyPageCount }, (_, i) => i + 1).map(
                          (pageNum) => (
                            <button
                              key={pageNum}
                              onClick={() => {
                                setHistoryPage(pageNum);
                                window.scrollTo(0, 0);
                              }}
                              className={`w-8 h-8 rounded-lg text-sm font-bold transition-all active:scale-95 ${
                                pageNum === historyPage
                                  ? "bg-blue-600 text-white"
                                  : "text-slate-600 hover:bg-slate-100"
                              }`}
                            >
                              {pageNum}
                            </button>
                          )
                        )}
                      </div>
                      <button
                        onClick={() => {
                          setHistoryPage((p) => Math.min(historyPageCount, p + 1));
                          window.scrollTo(0, 0);
                        }}
                        disabled={historyPage === historyPageCount}
                        className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 active:scale-95 transition-all disabled:opacity-40 disabled:active:scale-100"
                        title="Next page"
                      >
                        <ArrowRight size={16} />
                      </button>
                    </div>
                    <p className="text-center text-[11px] text-slate-400 mt-3">
                      Showing your {inspectionHistory.length} most recent of up to{" "}
                      {HISTORY_MAX_ENTRIES}. Older entries are deleted automatically.
                    </p>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );
  // --- MOBILE FORM VIEW (INSPECTION) ---
  if (view === "mobile-form" && activeMachine)
    return (
      <div className="min-h-screen bg-blue-100 font-sans relative">
        <header className="bg-white p-4 border-b sticky top-0 z-20 shadow-sm">
          <div className="flex gap-3 items-center mb-1">
            <button
              onClick={handleBackFromInspection}
              className="p-2 -ml-2 text-slate-600 hover:bg-slate-50 rounded-full active:scale-95 transition-transform"
            >
              <ArrowLeft size={24} />
            </button>
            <div className="font-bold text-lg text-slate-800">
              {activeMachine.location}
            </div>
          </div>
          <div className="text-xs text-slate-500 ml-11 flex flex-col gap-2">
            <div className="flex gap-2 items-center">
              <span
                className={`uppercase font-bold px-2 py-0.5 rounded text-xs ${
                  activeMachine.inspectionType === "general"
                    ? "bg-purple-100 text-purple-700"
                    : activeMachine.inspectionType === "analytical"
                    ? "bg-orange-100 text-orange-700"
                    : activeMachine.inspectionType === "industrial"
                    ? "bg-yellow-100 text-yellow-700"
                    : activeMachine.inspectionType === "fluoroscope"
                    ? "bg-indigo-100 text-indigo-700"
                    : activeMachine.inspectionType === "ct"
                    ? "bg-teal-100 text-teal-700"
                    : activeMachine.inspectionType === "cabinet"
                    ? "bg-emerald-100 text-emerald-700"
                    : activeMachine.inspectionType === "bone_density"
                    ? "bg-stone-100 text-stone-700"
                    : activeMachine.inspectionType === "cbct"
                    ? "bg-cyan-100 text-cyan-700"
                    : activeMachine.inspectionType === "panoramic"
                    ? "bg-sky-100 text-sky-700"
                    : activeMachine.inspectionType === "accelerator"
                    ? "bg-red-100 text-red-700"
                    : activeMachine.inspectionType === "non_mqsa"
                    ? "bg-pink-100 text-pink-700"
                    : "bg-blue-100 text-blue-700"
                }`}
              >
                {activeMachine.inspectionType === "non_mqsa"
                  ? "non-MQSA"
                  : activeMachine.inspectionType.replace("_", " ")}
              </span>
            </div>
            <div className="text-[10px] font-mono text-slate-500">
              {activeMachine.make} - {activeMachine.model} -{" "}
              {activeMachine.serial}
            </div>
          </div>
        </header>

        {/* NO DATA OVERRIDE BANNER */}
        {activeMachine.data.noDataReason && (
          <div className="mx-4 mt-4 p-3 bg-amber-50 border border-amber-200 rounded-lg flex items-start gap-3">
            <AlertCircle
              className="text-amber-500 flex-shrink-0 mt-0.5"
              size={18}
            />
            <div>
              <p className="text-sm font-bold text-amber-800">
                Marked as:{" "}
                {activeMachine.data.noDataReason === "MACHINE NOT OPERATIONAL"
                  ? "Not Operational"
                  : "Not In Facility"}
              </p>
              <p className="text-xs text-amber-600 mt-1">
                To clear this designation, enter inspection data and tap "Update
                Inspection"
              </p>
            </div>
          </div>
        )}

        <div className="p-4 space-y-6">
          {/* MACHINE SETTINGS */}
          <div className="bg-white p-4 rounded border border-slate-200 shadow-sm">
            <h3 className="font-bold text-slate-800 text-sm mb-3">
              Machine Settings
            </h3>
            <div className="grid grid-cols-2 gap-4">
              {/* Tube # - not shown for non_mqsa */}
              {activeMachine.inspectionType !== "non_mqsa" && (
                <div>
                  <label className="text-[10px] font-bold text-slate-500 uppercase">
                    Tube #
                  </label>
                  <input
                    className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                    placeholder="1"
                    value={activeMachine.data["tube_no"] || ""}
                    onChange={(e) => updateField("tube_no", e.target.value)}
                  />
                </div>
              )}

              {/* CONDITIONAL SETTINGS BASED ON TYPE */}
              {(activeMachine.inspectionType === "dental" ||
                activeMachine.inspectionType === "cbct" ||
                activeMachine.inspectionType === "panoramic") && (
                <>
                  <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase">
                      Preset kVp
                    </label>
                    <input
                      className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                      value={activeMachine.data["preset_kvp"] || ""}
                      onChange={(e) =>
                        updateField("preset_kvp", e.target.value)
                      }
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase">
                      Preset mAs
                    </label>
                    <input
                      className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                      value={activeMachine.data["preset_mas"] || ""}
                      onChange={(e) =>
                        updateField("preset_mas", e.target.value)
                      }
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase">
                      Preset Time
                    </label>
                    <input
                      className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                      value={activeMachine.data["preset_time"] || ""}
                      onChange={(e) =>
                        updateField("preset_time", e.target.value)
                      }
                    />
                  </div>
                </>
              )}
              {/* Hidden for R&F machines: they always have 2 tubes */}
              {MULTI_TUBE_TYPES.includes(activeMachine.inspectionType) &&
                !isRFMachine(activeMachine) && (
                <div>
                  <label className="text-[10px] font-bold text-slate-500 uppercase">
                    # of Tubes
                  </label>
                  <input
                    className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                    placeholder="1"
                    value={activeMachine.data["num_tubes"] || ""}
                    onChange={(e) => handleTubeCountChange(e.target.value)}
                    onBlur={(e) => handleTubeCountBlur(e.target.value)}
                  />
                </div>
              )}

              {activeMachine.inspectionType === "fluoroscope" && (
                <div className="col-span-2 flex items-center gap-2 mt-2 bg-indigo-50 p-2 rounded border border-indigo-100">
                  <input
                    type="checkbox"
                    className="h-4 w-4 text-indigo-600 rounded"
                    checked={activeMachine.data["has_hlc"] === "true"}
                    onChange={(e) =>
                      updateField(
                        "has_hlc",
                        e.target.checked ? "true" : "false"
                      )
                    }
                  />
                  <span className="text-xs font-bold text-indigo-800">
                    Has High Level Control (HLC)?
                  </span>
                </div>
              )}

              {/* ACCELERATOR MANUAL ENTRY FIELDS */}
              {/* (# of Tubes is the shared field above) */}
              {activeMachine.inspectionType === "accelerator" && (
                <>
                  <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase">
                      Max Energy
                    </label>
                    <input
                      className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                      placeholder="18 MV"
                      value={activeMachine.data["max_energy"] || ""}
                      onChange={(e) =>
                        updateField("max_energy", e.target.value)
                      }
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase">
                      License Required
                    </label>
                    <input
                      className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                      placeholder="Yes/No"
                      value={activeMachine.data["license_required"] || ""}
                      onChange={(e) =>
                        updateField("license_required", e.target.value)
                      }
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase">
                      License Number
                    </label>
                    <input
                      className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                      placeholder="License #"
                      value={activeMachine.data["license_number"] || ""}
                      onChange={(e) =>
                        updateField("license_number", e.target.value)
                      }
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase">
                      On-Board Imaging
                    </label>
                    <input
                      className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                      placeholder="Type"
                      value={activeMachine.data["onboard_imaging"] || ""}
                      onChange={(e) =>
                        updateField("onboard_imaging", e.target.value)
                      }
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-slate-500 uppercase">
                      RSO Name
                    </label>
                    <input
                      className="w-full p-2.5 border rounded text-sm font-bold text-slate-700"
                      placeholder="RSO Name"
                      value={activeMachine.data["rso_name"] || ""}
                      onChange={(e) => updateField("rso_name", e.target.value)}
                    />
                  </div>
                </>
              )}

              {/* NON-MQSA SETTINGS */}
              {activeMachine.inspectionType === "non_mqsa" && (
                <>
                  <div className="col-span-2">
                    <label className="text-[10px] font-bold text-slate-500 uppercase mb-2 block">
                      Machine Type
                    </label>
                    <div className="flex flex-col gap-2">
                      <label className="flex items-center gap-2 p-2 rounded border border-pink-200 bg-pink-50 cursor-pointer">
                        <input
                          type="radio"
                          name="nmqsa_type"
                          className="h-4 w-4 text-pink-600"
                          checked={
                            activeMachine.data["nmqsa_type"] === "standard"
                          }
                          onChange={() => updateField("nmqsa_type", "standard")}
                        />
                        <span className="text-sm font-bold text-pink-800">
                          Standard
                        </span>
                      </label>
                      <label className="flex items-center gap-2 p-2 rounded border border-pink-200 bg-pink-50 cursor-pointer">
                        <input
                          type="radio"
                          name="nmqsa_type"
                          className="h-4 w-4 text-pink-600"
                          checked={
                            activeMachine.data["nmqsa_type"] === "stereotactic"
                          }
                          onChange={() =>
                            updateField("nmqsa_type", "stereotactic")
                          }
                        />
                        <span className="text-sm font-bold text-pink-800">
                          Stereotactic
                        </span>
                      </label>
                      <label className="flex items-center gap-2 p-2 rounded border border-pink-200 bg-pink-50 cursor-pointer">
                        <input
                          type="radio"
                          name="nmqsa_type"
                          className="h-4 w-4 text-pink-600"
                          checked={
                            activeMachine.data["nmqsa_type"] === "cabinet"
                          }
                          onChange={() => updateField("nmqsa_type", "cabinet")}
                        />
                        <span className="text-sm font-bold text-pink-800">
                          Cabinet
                        </span>
                      </label>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* AI DEBUG AREA */}
          {/* Hide AI Debug for Manual-Only Types */}
          {activeMachine.inspectionType !== "analytical" &&
            activeMachine.inspectionType !== "bone_density" &&
            activeMachine.inspectionType !== "cabinet" &&
            lastScannedText && (
              <div className="bg-slate-100 p-3 rounded-lg border border-slate-200 text-[10px] font-mono text-slate-500 mb-2 overflow-hidden">
                <div className="font-bold mb-1 text-slate-700">
                  AI Response:
                </div>
                <div className="mt-1 truncate opacity-50">
                  {lastScannedText}
                </div>
              </div>
            )}

          {/* STEPS */}
          {currentSteps.map((step: any) => (
            <div
              key={step.id}
              className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm hover:shadow-md transition-shadow"
            >
              <div className="flex justify-between items-center mb-4">
                <div className="font-bold text-sm text-blue-900">
                  {step.label}
                </div>
                {/* Only show camera if not a strictly manual step */}
                {!step.isManualEntry && (
                  <div className="flex flex-col items-end">
                  <label
                    title={isScanning === step.id ? "Tap to cancel the scan" : undefined}
                    onClick={(e) => {
                      // While this step is scanning, the button cancels instead
                      if (isScanning === step.id) {
                        e.preventDefault();
                        cancelScan();
                      }
                    }}
                    className={`px-4 py-2.5 rounded-lg text-xs font-bold cursor-pointer flex gap-2 items-center shadow-sm active:scale-95 transition-all ${
                      isScanning === step.id
                        ? "bg-slate-100 text-slate-400 hover:bg-slate-200"
                        : "bg-blue-600 text-white hover:bg-blue-700"
                    }`}
                  >
                    {isScanning === step.id ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : step.scanType === "document" ? (
                      <Files size={14} />
                    ) : (
                      <Camera size={14} />
                    )}{" "}
                    {isScanning === step.id ? "Scanning" : "Scan"}
                    <input
                      type="file"
                      accept="image/*"
                      multiple={step.scanType === "document"}
                      capture={
                        step.scanType === "document" ? undefined : "environment"
                      }
                      className="hidden"
                      onChange={(e) =>
                        handleScanClick(
                          e,
                          step.fields,
                          step.indices,
                          step.scanType !== "document" && isScatterStep(step)
                            ? "scatter"
                            : step.scanType,
                          step.id
                        )
                      }
                      disabled={isScanning !== null}
                    />
                  </label>
                  {/* Testing aid: which prompt the last scan used */}
                  {isScanning !== step.id && lastScanKind[step.id] && (
                    <div className="text-[10px] text-slate-400 mt-1">
                      {lastScanKind[step.id]}
                    </div>
                  )}
                  </div>
                )}
              </div>

              {/* Step-Specific Settings (Gen Rad / Fluoro) */}
              {step.showSettings && (
                <div className="mb-4 bg-slate-50 p-2 rounded flex gap-2">
                  {/* SPECIALIZED INPUTS FOR FLUORO STEP 1 & BOOST */}
                  {step.id === "f1" || step.id === "f1_boost" ? (
                    <>
                      <div className="flex-1">
                        <label className="text-[8px] uppercase font-bold text-slate-400">
                          Set kVp
                        </label>
                        <input
                          className="w-full bg-white border rounded px-1 text-xs"
                          placeholder={step.defaultPresets.kvp}
                          value={
                            activeMachine.data[
                              `${step.settingsGroup}_preset_kvp`
                            ] || ""
                          }
                          onChange={(e) =>
                            updateField(
                              `${step.settingsGroup}_preset_kvp`,
                              e.target.value
                            )
                          }
                        />
                      </div>
                      <div className="flex-1">
                        <label className="text-[8px] uppercase font-bold text-slate-400">
                          Set mA
                        </label>
                        <input
                          className="w-full bg-white border rounded px-1 text-xs"
                          placeholder={step.defaultPresets.mas}
                          value={
                            activeMachine.data[
                              `${step.settingsGroup}_preset_mas`
                            ] || ""
                          }
                          onChange={(e) =>
                            updateField(
                              `${step.settingsGroup}_preset_mas`,
                              e.target.value
                            )
                          }
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      {/* STANDARD INPUTS FOR GENERAL RAD & NON-MQSA */}
                      <div className="flex-1">
                        <label className="text-[8px] uppercase font-bold text-slate-400">
                          Set kVp
                        </label>
                        <input
                          className="w-full bg-white border rounded px-1 text-xs"
                          placeholder={
                            step.defaultPresets.kvp || step.defaultPresets.mas
                          }
                          value={
                            activeMachine.data[
                              `${step.settingsGroup}_preset_kvp`
                            ] || ""
                          }
                          onChange={(e) =>
                            updateField(
                              `${step.settingsGroup}_preset_kvp`,
                              e.target.value
                            )
                          }
                        />
                      </div>

                      {/* Show mAs field for General Rad OR specific Non-MQSA steps */}
                      {(activeMachine.inspectionType === "general" ||
                        step.id === "nmqsa_manual1" ||
                        step.id === "nmqsa_stereo1") && (
                        <div className="flex-1">
                          <label className="text-[8px] uppercase font-bold text-slate-400">
                            Set mAs
                          </label>
                          <input
                            className="w-full bg-white border rounded px-1 text-xs"
                            placeholder={step.defaultPresets.mas}
                            value={
                              activeMachine.data[
                                `${step.settingsGroup}_preset_mas`
                              ] || ""
                            }
                            onChange={(e) =>
                              updateField(
                                `${step.settingsGroup}_preset_mas`,
                                e.target.value
                              )
                            }
                          />
                        </div>
                      )}

                      {/* Show Time field ONLY for General Rad */}
                      {activeMachine.inspectionType === "general" &&
                        step.defaultPresets.time !== null && (
                          <div className="flex-1">
                            <label className="text-[8px] uppercase font-bold text-slate-400">
                              Set Time
                            </label>
                            <input
                              className="w-full bg-white border rounded px-1 text-xs"
                              placeholder="-"
                              value={
                                activeMachine.data[
                                  `${step.settingsGroup}_preset_time`
                                ] || ""
                              }
                              onChange={(e) =>
                                updateField(
                                  `${step.settingsGroup}_preset_time`,
                                  e.target.value
                                )
                              }
                            />
                          </div>
                        )}
                    </>
                  )}
                </div>
              )}

              {/* Non-MQSA Preset Settings */}
              {step.presetKvpField && (
                <div className="mb-4 bg-slate-50 p-2 rounded flex gap-2">
                  <div className="flex-1">
                    <label className="text-[8px] uppercase font-bold text-slate-400">
                      Set kVp
                    </label>
                    <input
                      className="w-full bg-white border rounded px-1 text-xs"
                      placeholder={step.defaultKvp || "-"}
                      value={
                        activeMachine.data[step.presetKvpField] ||
                        step.defaultKvp ||
                        ""
                      }
                      onChange={(e) =>
                        updateField(step.presetKvpField, e.target.value)
                      }
                    />
                  </div>
                  {step.presetMasField && (
                    <div className="flex-1">
                      <label className="text-[8px] uppercase font-bold text-slate-400">
                        Set mAs
                      </label>
                      <input
                        className="w-full bg-white border rounded px-1 text-xs"
                        placeholder="-"
                        value={activeMachine.data[step.presetMasField] || ""}
                        onChange={(e) =>
                          updateField(step.presetMasField, e.target.value)
                        }
                      />
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                {step.fields.map((k: string) => (
                  <div key={k}>
                    <label className="text-[9px] font-bold text-slate-400 uppercase mb-1 block">
                      {getFieldLabel(k)}
                    </label>
                    <div className="relative">
                      <input
                        value={
                          activeMachine.data[k] || step.defaults?.[k] || ""
                        }
                        onChange={(e) => updateField(k, e.target.value)}
                        className="w-full font-mono text-lg border-b-2 border-slate-100 focus:border-blue-500 outline-none bg-transparent transition-colors py-1"
                        placeholder={
                          SCATTER_LT1_FIELDS[
                            activeMachine.inspectionType
                          ]?.includes(k)
                            ? "<1"
                            : "-"
                        }
                      />
                      {/* PENCIL SYMBOL REMOVED HERE */}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        {/* --- FOOTER --- */}
        <div className="w-full p-4 bg-white border-t shadow-[0_-4px_20px_rgba(0,0,0,0.05)] mt-6 flex justify-center gap-3">
          <button
            onClick={() => setShowNoDataModal(true)}
            className="px-6 py-3 bg-red-50 hover:bg-red-100 text-red-600 font-bold rounded-full shadow-sm active:scale-95 transition-transform flex items-center gap-2 text-sm border border-red-200"
          >
            <XCircle size={18} />
            No Data
          </button>

          <button
            onClick={markAsComplete}
            className="px-6 py-3 bg-green-600 hover:bg-green-700 text-white font-bold rounded-full shadow-lg active:scale-95 transition-transform flex items-center gap-2 text-sm"
          >
            <CheckCircle size={18} />
            {activeMachine.isComplete
              ? "Update Inspection"
              : "Complete Inspection"}
          </button>
        </div>

        {/* --- NO DATA MODAL --- */}
        {showNoDataModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm animate-in fade-in duration-200">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
              <div className="p-6 text-center border-b border-slate-100">
                <h3 className="text-lg font-bold text-slate-800">
                  Reason for No Data
                </h3>
              </div>
              <div className="p-4 flex flex-col gap-3">
                <button
                  onClick={() => handleNoData("operational")}
                  className="p-4 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl font-bold text-slate-700 text-left active:scale-95 transition-transform"
                >
                  Machine Not Operational
                </button>
                <button
                  onClick={() => handleNoData("facility")}
                  className="p-4 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl font-bold text-slate-700 text-left active:scale-95 transition-transform"
                >
                  Machine Not In Facility
                </button>
              </div>
              <div className="p-4 pt-0">
                <button
                  onClick={() => setShowNoDataModal(false)}
                  className="w-full py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  // --- MACHINE LIST VIEW (Specific Facility) ---
  if (view === "machine-list")
    return (
      <div className="min-h-screen bg-blue-100 p-4 font-sans relative">
        <header className="flex justify-between items-center mb-8">
          <div className="flex gap-2 items-center">
            <button
              onClick={() => setView("facility-list")}
              className="p-2 -ml-2 text-slate-600 hover:bg-slate-50 rounded-full active:scale-95 transition-transform"
            >
              <ArrowLeft size={24} />
            </button>
            <div className="flex flex-col">
              <h1 className="text-sm font-bold text-slate-400 uppercase tracking-wider">
                Facility
              </h1>
              <div className="text-lg font-bold text-slate-800 leading-tight flex items-center gap-1.5">
                {activeFacilityMachines[0]?.registrantName || activeFacilityId}
                {activeFacilityId && facilityNotes[activeFacilityId] && (
                  <FileText size={14} className="text-amber-500 flex-shrink-0" />
                )}
              </div>
            </div>
          </div>
          <button
            onClick={() => setShowMachineMenu(true)}
            className="p-2 bg-white border border-slate-200 rounded-full hover:bg-slate-50 active:scale-95 transition-all shadow-sm"
          >
            <MoreVertical className="text-slate-600 h-5 w-5" />
          </button>
        </header>

        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden mb-8">
          <div className="p-4 bg-slate-50 border-b border-slate-100 flex justify-between items-center">
            <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">
              Machines ({activeFacilityMachines.length})
            </span>
          </div>
          {activeFacilityMachines.length === 0 ? (
            <div className="p-8 text-center text-slate-400 text-sm">
              No machines found for this facility.
            </div>
          ) : (
            <div>
              {activeFacilityMachines.map((m) => (
                <div
                  key={m.id}
                  onClick={() => {
                    if (!m.isComplete) {
                      setActiveMachineId(m.id);
                      setView("mobile-form", true);
                    }
                  }}
                  className={`p-4 border-b border-slate-50 flex justify-between items-center last:border-0 transition-colors ${
                    m.isComplete
                      ? m.data.noDataReason ||
                        checkCompliance(m).length > 0
                        ? "bg-amber-50"
                        : "bg-emerald-50"
                      : "hover:bg-slate-50 cursor-pointer"
                  }`}
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <div className="font-bold text-sm text-slate-800 truncate">
                        {m.location}
                      </div>
                      {m.data.note && (
                        <FileText
                          size={12}
                          className="text-amber-500 flex-shrink-0"
                        />
                      )}
                    </div>
                    <div className="flex gap-2 items-center mt-1 flex-wrap">
                      <span
                        className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded ${
                          m.inspectionType === "general"
                            ? "bg-purple-100 text-purple-700"
                            : m.inspectionType === "analytical"
                            ? "bg-orange-100 text-orange-700"
                            : m.inspectionType === "industrial"
                            ? "bg-yellow-100 text-yellow-700"
                            : m.inspectionType === "fluoroscope"
                            ? "bg-indigo-100 text-indigo-700"
                            : m.inspectionType === "ct"
                            ? "bg-teal-100 text-teal-700"
                            : m.inspectionType === "cabinet"
                            ? "bg-emerald-100 text-emerald-700"
                            : m.inspectionType === "bone_density"
                            ? "bg-stone-100 text-stone-700"
                            : m.inspectionType === "cbct"
                            ? "bg-cyan-100 text-cyan-700"
                            : m.inspectionType === "panoramic"
                            ? "bg-sky-100 text-sky-700"
                            : m.inspectionType === "accelerator"
                            ? "bg-red-100 text-red-700"
                            : m.inspectionType === "non_mqsa"
                            ? "bg-pink-100 text-pink-700"
                            : "bg-blue-100 text-blue-700"
                        }`}
                      >
                        {m.inspectionType === "non_mqsa"
                          ? "non-MQSA"
                          : m.inspectionType.replace("_", " ")}
                      </span>
                      <span className="text-xs text-slate-500 truncate">
                        {m.fullDetails}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0 ml-2">
                    {m.data.noDataReason && (
                      <span className="text-[9px] font-bold uppercase px-2 py-1 rounded bg-amber-100 text-amber-700">
                        {m.data.noDataReason === "MACHINE NOT OPERATIONAL"
                          ? "NOT OPERATIONAL"
                          : "NOT IN FACILITY"}
                      </span>
                    )}
                    {m.isComplete &&
                      checkCompliance(m).map((f) => (
                        <span
                          key={f.badge}
                          title={f.detail}
                          className="text-[9px] font-bold uppercase px-2 py-1 rounded bg-amber-100 text-amber-700"
                        >
                          {f.badge}
                        </span>
                      ))}
                    {m.isComplete && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          generateDoc(m);
                        }}
                        className="bg-emerald-100 p-2 rounded-full text-emerald-600 hover:bg-emerald-200 transition-colors"
                        title="Download Report"
                      >
                        <Download size={18} />
                      </button>
                    )}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setMachineMenuId(m.id);
                      }}
                      className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors"
                    >
                      <MoreVertical size={18} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* --- HEADER MENU MODAL --- */}
        {showMachineMenu && (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
              <div className="p-4 border-b border-slate-100">
                <h3 className="text-lg font-bold text-slate-800 text-center">
                  Options
                </h3>
              </div>
              <div className="p-2 space-y-1">
                <button
                  onClick={() => {
                    setShowMachineMenu(false);
                    setShowXXMachineModal(true);
                  }}
                  className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3"
                >
                  <Zap size={18} className="text-blue-500" />
                  Add XX Machine
                </button>
                <button
                  onClick={() => {
                    setFacilityNotesText(activeFacilityId ? facilityNotes[activeFacilityId] || "" : "");
                    setShowMachineMenu(false);
                    setShowFacilityNotesModal(true);
                  }}
                  className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3"
                >
                  <FileText size={18} className="text-amber-500" />
                  Facility Notes
                  {activeFacilityId && facilityNotes[activeFacilityId] && (
                    <span className="text-xs text-amber-500 ml-auto">
                      Has notes
                    </span>
                  )}
                </button>
                {autoCompletedMachineIds.length > 0 &&
                autoCompletedMachineIds.some((id) =>
                  activeFacilityMachines.some((m) => m.id === id)
                ) ? (
                  <button
                    onClick={() => {
                      // Undo: set auto-completed machines back to incomplete
                      setMachines((prev) =>
                        prev.map((m) =>
                          autoCompletedMachineIds.includes(m.id)
                            ? (() => {
                                const { completedAt, ...rest } = m;
                                return { ...rest, isComplete: false };
                              })()
                            : m
                        )
                      );
                      autoCompletedMachineIds.forEach((id) =>
                        patchMachineInFirestore(id, {
                          isComplete: false,
                          completedAt: deleteField(),
                        })
                      );
                      setAutoCompletedMachineIds([]);
                      setShowMachineMenu(false);
                    }}
                    className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3"
                  >
                    <XCircle size={18} className="text-orange-500" />
                    Undo Complete All
                  </button>
                ) : (
                  activeFacilityMachines.some((m) => !m.isComplete) && (
                    <button
                      onClick={() => {
                        // Find all incomplete machines in this facility
                        const incompleteMachineIds = activeFacilityMachines
                          .filter((m) => !m.isComplete)
                          .map((m) => m.id);
                        // Store them for undo
                        setAutoCompletedMachineIds(incompleteMachineIds);
                        // Mark them all as complete with empty data
                        const completedAt = new Date().toISOString();
                        setMachines((prev) =>
                          prev.map((m) =>
                            incompleteMachineIds.includes(m.id)
                              ? { ...m, isComplete: true, completedAt }
                              : m
                          )
                        );
                        incompleteMachineIds.forEach((id) =>
                          patchMachineInFirestore(id, {
                            isComplete: true,
                            completedAt,
                          })
                        );
                        setShowMachineMenu(false);
                      }}
                      className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3"
                    >
                      <CheckCircle size={18} className="text-emerald-500" />
                      Complete All
                    </button>
                  )
                )}
              </div>
              <div className="p-4 pt-2">
                <button
                  onClick={() => setShowMachineMenu(false)}
                  className="w-full py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        {/* --- PER-MACHINE MENU MODAL --- */}
        {machineMenuId && (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
              <div className="p-4 border-b border-slate-100">
                <h3 className="text-lg font-bold text-slate-800 text-center">
                  Machine Options
                </h3>
              </div>
              <div className="p-2 space-y-1">
                {machines.find((m) => m.id === machineMenuId)?.isComplete && (
                  <button
                    onClick={() => {
                      setActiveMachineId(machineMenuId);
                      setMachineMenuId(null);
                      setView("mobile-form", true);
                    }}
                    className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3"
                  >
                    <Edit3 size={18} className="text-blue-500" />
                    Edit Inspection
                  </button>
                )}
                <button
                  onClick={() => {
                    const machine = machines.find(
                      (m) => m.id === machineMenuId
                    );
                    setNotesText(machine?.data.note || "");
                    setShowNotesModal(true);
                  }}
                  className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3"
                >
                  <FileText size={18} className="text-amber-500" />
                  Notes
                  {machines.find((m) => m.id === machineMenuId)?.data.note && (
                    <span className="text-xs text-amber-500 ml-auto">
                      Has notes
                    </span>
                  )}
                </button>
                <button
                  onClick={() => {
                    setSelectedMachineForTypeChange(machineMenuId);
                    setMachineMenuId(null);
                    setShowTypeSelector(true);
                  }}
                  className="w-full p-4 text-left hover:bg-slate-50 rounded-xl font-medium text-slate-700 transition-colors flex items-center gap-3"
                >
                  <Settings size={18} className="text-slate-500" />
                  Change Machine Type
                </button>
                <button
                  onClick={() => {
                    const machine = machines.find(
                      (m) => m.id === machineMenuId
                    );
                    const partner =
                      machine && findRFPartner(machine, machines);
                    if (
                      confirm(
                        partner
                          ? `This machine is part of an R&F pair. Deleting it will also delete ${partner.location}. Are you sure?`
                          : "Are you sure you want to delete this machine?"
                      )
                    ) {
                      deleteMachine(machineMenuId);
                      setMachineMenuId(null);
                    }
                  }}
                  className="w-full p-4 text-left hover:bg-red-50 rounded-xl font-medium text-red-600 transition-colors flex items-center gap-3"
                >
                  <Trash2 size={18} />
                  Delete Machine
                </button>
              </div>
              <div className="p-4 pt-2">
                <button
                  onClick={() => setMachineMenuId(null)}
                  className="w-full py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        {/* --- NOTES MODAL --- */}
        {showNotesModal && machineMenuId && (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
              <div className="p-4 border-b border-slate-100">
                <h3 className="text-lg font-bold text-slate-800 text-center">
                  Notes
                </h3>
              </div>
              <div className="p-4">
                <textarea
                  value={notesText}
                  onChange={(e) => setNotesText(e.target.value)}
                  placeholder="Add notes about this machine..."
                  className="w-full p-3 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none resize-none"
                  rows={5}
                  autoFocus
                />
              </div>
              <div className="p-4 pt-0 flex gap-2">
                <button
                  onClick={() => {
                    setShowNotesModal(false);
                    setNotesText("");
                  }}
                  className="flex-1 py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg border border-slate-200"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    const machine = machines.find(
                      (m) => m.id === machineMenuId
                    );
                    if (machine) {
                      const updated = {
                        ...machine,
                        data: { ...machine.data, note: notesText },
                      };
                      setMachines((prev) =>
                        prev.map((m) => (m.id === machineMenuId ? updated : m))
                      );
                      patchMachineInFirestore(machine.id, {
                        data: { note: notesText },
                      });
                    }
                    setShowNotesModal(false);
                    setMachineMenuId(null);
                    setNotesText("");
                  }}
                  className="flex-1 py-3 bg-blue-600 text-white font-bold text-sm rounded-lg hover:bg-blue-700"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        )}

        {/* --- FACILITY NOTES MODAL --- */}
        {showFacilityNotesModal && activeFacilityId && (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
              <div className="p-4 border-b border-slate-100">
                <h3 className="text-lg font-bold text-slate-800 text-center">
                  Facility Notes
                </h3>
              </div>
              <div className="p-4">
                <textarea
                  value={facilityNotesText}
                  onChange={(e) => setFacilityNotesText(e.target.value)}
                  placeholder="Add notes about this facility..."
                  className="w-full p-3 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none resize-none"
                  rows={5}
                  autoFocus
                />
              </div>
              <div className="p-4 pt-0 flex gap-2">
                <button
                  onClick={() => {
                    setShowFacilityNotesModal(false);
                    setFacilityNotesText("");
                  }}
                  className="flex-1 py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg border border-slate-200"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    // An empty note removes it
                    saveFacilityNote(
                      activeFacilityId,
                      facilityNotesText.trim()
                    );
                    setShowFacilityNotesModal(false);
                    setFacilityNotesText("");
                  }}
                  className="flex-1 py-3 bg-blue-600 text-white font-bold text-sm rounded-lg hover:bg-blue-700"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        )}

        {/* --- MACHINE SELECTOR MODAL --- */}
        {showMachineSelector && (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden max-h-[80vh] flex flex-col">
              <div className="p-4 border-b border-slate-100">
                <h3 className="text-lg font-bold text-slate-800 text-center">
                  Select Machine
                </h3>
              </div>
              <div className="p-2 overflow-y-auto flex-1">
                {activeFacilityMachines.map((m) => (
                  <button
                    key={m.id}
                    onClick={() => {
                      setSelectedMachineForTypeChange(m.id);
                      setShowMachineSelector(false);
                      setShowTypeSelector(true);
                    }}
                    className="w-full p-3 text-left hover:bg-slate-50 rounded-xl transition-colors flex items-center justify-between"
                  >
                    <div>
                      <div className="font-bold text-sm text-slate-800">
                        {m.location}
                      </div>
                      <span
                        className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded inline-block mt-1 ${
                          m.inspectionType === "general"
                            ? "bg-purple-100 text-purple-700"
                            : m.inspectionType === "analytical"
                            ? "bg-orange-100 text-orange-700"
                            : m.inspectionType === "industrial"
                            ? "bg-yellow-100 text-yellow-700"
                            : m.inspectionType === "fluoroscope"
                            ? "bg-indigo-100 text-indigo-700"
                            : m.inspectionType === "ct"
                            ? "bg-teal-100 text-teal-700"
                            : m.inspectionType === "cabinet"
                            ? "bg-emerald-100 text-emerald-700"
                            : m.inspectionType === "bone_density"
                            ? "bg-stone-100 text-stone-700"
                            : m.inspectionType === "cbct"
                            ? "bg-cyan-100 text-cyan-700"
                            : m.inspectionType === "panoramic"
                            ? "bg-sky-100 text-sky-700"
                            : m.inspectionType === "accelerator"
                            ? "bg-red-100 text-red-700"
                            : m.inspectionType === "non_mqsa"
                            ? "bg-pink-100 text-pink-700"
                            : "bg-blue-100 text-blue-700"
                        }`}
                      >
                        {m.inspectionType === "non_mqsa"
                          ? "non-MQSA"
                          : m.inspectionType.replace("_", " ")}
                      </span>
                    </div>
                    <ChevronRight className="text-slate-300 h-4 w-4" />
                  </button>
                ))}
              </div>
              <div className="p-4 pt-2 border-t border-slate-100">
                <button
                  onClick={() => setShowMachineSelector(false)}
                  className="w-full py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        {/* --- TYPE SELECTOR MODAL --- */}
        {showTypeSelector && selectedMachineForTypeChange && (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
              <div className="p-4 border-b border-slate-100">
                <h3 className="text-lg font-bold text-slate-800 text-center">
                  Change Machine Type
                </h3>
              </div>
              <div className="p-4">
                <label className="text-xs font-bold text-slate-500 uppercase block mb-1">
                  Machine Type
                </label>
                <select
                  value={`${typeChangeSelection.inspectionType}|${typeChangeSelection.typeLabel}`}
                  onChange={(e) => {
                    const [inspType, typeLabel] = e.target.value.split("|");
                    setTypeChangeSelection({
                      inspectionType: inspType as InspectionType,
                      typeLabel: typeLabel,
                    });
                  }}
                  className="w-full p-3 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white"
                >
                  <optgroup label="Dental">
                    <option value="dental|Intraoral">Intraoral</option>
                    <option value="dental|Intraoral Mobile">
                      Intraoral Mobile
                    </option>
                    <option value="dental|Intraoral Hand Held">
                      Intraoral Hand Held
                    </option>
                  </optgroup>
                  <optgroup label="Panoramic">
                    <option value="panoramic|Panoramic">Panoramic</option>
                    <option value="panoramic|Panoramic CT">Panoramic CT</option>
                    <option value="cbct|CBCT">CBCT</option>
                  </optgroup>
                  <optgroup label="Radiographic">
                    <option value="general|Radiographic">Radiographic</option>
                    <option value="general|Radiographic Mobile">
                      Radiographic Mobile
                    </option>
                    <option value="general|U-Arm">U-Arm</option>
                  </optgroup>
                  <optgroup label="Fluoroscope">
                    <option value="fluoroscope|C-Arm">C-Arm</option>
                    <option value="fluoroscope|Mobile C-Arm">
                      Mobile C-Arm
                    </option>
                    <option value="fluoroscope|Fluoroscopic">
                      Fluoroscopic
                    </option>
                    <option value="fluoroscope|O-Arm">O-Arm</option>
                  </optgroup>
                  <optgroup label="CT">
                    <option value="ct|CT">CT</option>
                    <option value="ct|CT/PET">CT/PET</option>
                  </optgroup>
                  <optgroup label="Analytical">
                    <option value="analytical|Electron Microscope">
                      Electron Microscope
                    </option>
                    <option value="analytical|X-Ray Diffraction">
                      X-Ray Diffraction
                    </option>
                    <option value="analytical|X-Ray Fluorescence">
                      X-Ray Fluorescence
                    </option>
                  </optgroup>
                  <optgroup label="Other">
                    <option value="bone_density|Bone Density">
                      Bone Density
                    </option>
                    <option value="cabinet|Cabinet">Cabinet</option>
                    <option value="industrial|Industrial Radiography">
                      Industrial Radiography
                    </option>
                    <option value="combination_rf|Combination - R&F">
                      Combination - R&F
                    </option>
                    <option value="accelerator|Accelerator">Accelerator</option>
                    <option value="non_mqsa|Non-MQSA">Non-MQSA</option>
                  </optgroup>
                </select>
              </div>
              <div className="p-4 pt-0 flex gap-2">
                <button
                  onClick={() => {
                    setShowTypeSelector(false);
                    setSelectedMachineForTypeChange(null);
                    setTypeChangeSelection({
                      inspectionType: "dental",
                      typeLabel: "Intraoral",
                    });
                  }}
                  className="flex-1 py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg border border-slate-200"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    updateMachineTypeById(
                      selectedMachineForTypeChange,
                      typeChangeSelection.inspectionType,
                      typeChangeSelection.typeLabel
                    );
                    setTypeChangeSelection({
                      inspectionType: "dental",
                      typeLabel: "Intraoral",
                    });
                  }}
                  className="flex-1 py-3 bg-blue-600 text-white font-bold text-sm rounded-lg hover:bg-blue-700 active:scale-95 transition-all"
                >
                  Change Type
                </button>
              </div>
            </div>
          </div>
        )}

        {/* --- XX MACHINE CREATION MODAL --- */}
        {showXXMachineModal && (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
              <div className="p-4 border-b border-slate-100">
                <h3 className="text-lg font-bold text-slate-800 text-center">
                  Add XX Machine
                </h3>
                <p className="text-xs text-slate-400 text-center mt-1">
                  Extra machine not on Excel sheet
                </p>
              </div>
              <div className="p-4 space-y-4">
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase block mb-1">
                    Make
                  </label>
                  <input
                    type="text"
                    value={xxMachineData.make}
                    onChange={(e) =>
                      setXXMachineData((prev) => ({
                        ...prev,
                        make: e.target.value,
                      }))
                    }
                    placeholder="e.g. Gendex"
                    className="w-full p-3 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase block mb-1">
                    Model
                  </label>
                  <input
                    type="text"
                    value={xxMachineData.model}
                    onChange={(e) =>
                      setXXMachineData((prev) => ({
                        ...prev,
                        model: e.target.value,
                      }))
                    }
                    placeholder="e.g. 765DC"
                    className="w-full p-3 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase block mb-1">
                    Serial
                  </label>
                  <input
                    type="text"
                    value={xxMachineData.serial}
                    onChange={(e) =>
                      setXXMachineData((prev) => ({
                        ...prev,
                        serial: e.target.value,
                      }))
                    }
                    placeholder="e.g. 12345"
                    className="w-full p-3 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-500 uppercase block mb-1">
                    Machine Type
                  </label>
                  <select
                    value={`${xxMachineData.inspectionType}|${xxMachineData.typeLabel}`}
                    onChange={(e) => {
                      const [inspType, typeLabel] = e.target.value.split("|");
                      setXXMachineData((prev) => ({
                        ...prev,
                        inspectionType: inspType as InspectionType,
                        typeLabel: typeLabel,
                      }));
                    }}
                    className="w-full p-3 border border-slate-200 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white"
                  >
                    <optgroup label="Dental">
                      <option value="dental|Intraoral">Intraoral</option>
                      <option value="dental|Intraoral Mobile">
                        Intraoral Mobile
                      </option>
                      <option value="dental|Intraoral Hand Held">
                        Intraoral Hand Held
                      </option>
                    </optgroup>
                    <optgroup label="Panoramic">
                      <option value="panoramic|Panoramic">Panoramic</option>
                      <option value="panoramic|Panoramic CT">
                        Panoramic CT
                      </option>
                      <option value="cbct|CBCT">CBCT</option>
                    </optgroup>
                    <optgroup label="Radiographic">
                      <option value="general|Radiographic">Radiographic</option>
                      <option value="general|Radiographic Mobile">
                        Radiographic Mobile
                      </option>
                      <option value="general|U-Arm">U-Arm</option>
                    </optgroup>
                    <optgroup label="Fluoroscope">
                      <option value="fluoroscope|C-Arm">C-Arm</option>
                      <option value="fluoroscope|Mobile C-Arm">
                        Mobile C-Arm
                      </option>
                      <option value="fluoroscope|Fluoroscopic">
                        Fluoroscopic
                      </option>
                      <option value="fluoroscope|O-Arm">O-Arm</option>
                    </optgroup>
                    <optgroup label="CT">
                      <option value="ct|CT">CT</option>
                      <option value="ct|CT/PET">CT/PET</option>
                    </optgroup>
                    <optgroup label="Analytical">
                      <option value="analytical|Electron Microscope">
                        Electron Microscope
                      </option>
                      <option value="analytical|X-Ray Diffraction">
                        X-Ray Diffraction
                      </option>
                      <option value="analytical|X-Ray Fluorescence">
                        X-Ray Fluorescence
                      </option>
                    </optgroup>
                    <optgroup label="Other">
                      <option value="bone_density|Bone Density">
                        Bone Density
                      </option>
                      <option value="cabinet|Cabinet">Cabinet</option>
                      <option value="industrial|Industrial Radiography">
                        Industrial Radiography
                      </option>
                      <option value="combination_rf|Combination - R&F">
                        Combination - R&F
                      </option>
                      <option value="accelerator|Accelerator">
                        Accelerator
                      </option>
                      <option value="non_mqsa|Non-MQSA">Non-MQSA</option>
                    </optgroup>
                  </select>
                </div>
              </div>
              <div className="p-4 pt-0 flex gap-2">
                <button
                  onClick={() => {
                    setShowXXMachineModal(false);
                    setXXMachineData({
                      make: "",
                      model: "",
                      serial: "",
                      inspectionType: "dental",
                      typeLabel: "Intraoral",
                    });
                  }}
                  className="flex-1 py-3 text-slate-400 font-bold text-sm hover:bg-slate-50 rounded-lg border border-slate-200"
                >
                  Cancel
                </button>
                <button
                  onClick={createXXMachine}
                  disabled={
                    !xxMachineData.make ||
                    !xxMachineData.model ||
                    !xxMachineData.serial
                  }
                  className="flex-1 py-3 bg-blue-600 text-white font-bold text-sm rounded-lg hover:bg-blue-700 active:scale-95 transition-all disabled:bg-slate-200 disabled:text-slate-400"
                >
                  Add Machine
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  // --- DASHBOARD VIEW (FACILITY LIST) ---
  const facilities = getFacilities();

  return (
    <div className="min-h-screen bg-blue-100 p-4 font-sans relative">
      <header className="flex justify-between items-center mb-8">
        <div className="flex gap-2 items-center">
          <div className="bg-blue-600 p-2 rounded-lg">
            <ScanLine className="text-white h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-slate-800">RLiS</h1>
            {currentUser && (
              <p className="text-[10px] text-slate-400 truncate max-w-[180px]">
                {userProfile
                  ? `${userProfile.firstName} ${userProfile.lastName}`
                  : currentUser.email}
              </p>
            )}
          </div>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => setView("settings")}
            className="p-2 bg-white border border-slate-200 rounded-full hover:bg-slate-50 active:scale-95 transition-all shadow-sm"
          >
            <Settings className="text-slate-600 h-5 w-5" />
          </button>
          <button
            onClick={() => setShowLogoutModal(true)}
            className="p-2 bg-white border border-slate-200 rounded-full hover:bg-red-50 active:scale-95 transition-all shadow-sm"
            title="Sign Out"
          >
            <LogOut className="text-slate-600 h-5 w-5" />
          </button>
        </div>
      </header>

      {/* LOGOUT CONFIRMATION MODAL */}
      {showLogoutModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
            <div className="p-6 text-center">
              <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <LogOut className="text-red-600 h-8 w-8" />
              </div>
              <h3 className="text-xl font-bold text-slate-800 mb-2">
                Sign Out?
              </h3>
              <p className="text-slate-500 text-sm">
                Are you sure you want to sign out of RLiS?
              </p>
            </div>
            <div className="p-4 pt-0 flex gap-3">
              <button
                onClick={() => setShowLogoutModal(false)}
                className="flex-1 py-3 text-slate-600 font-bold text-sm hover:bg-slate-50 rounded-lg border border-slate-200"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  setShowLogoutModal(false);
                  handleLogout();
                }}
                className="flex-1 py-3 bg-red-600 text-white font-bold text-sm rounded-lg hover:bg-red-700 active:scale-95 transition-all"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      )}

      {/* STATS & UPLOAD AREA */}
      <div className="bg-white p-8 rounded-2xl shadow-sm border border-slate-200 mb-6 text-center">
        <div className="text-5xl font-bold text-blue-600 mb-2 tracking-tight">
          {facilities.length}
        </div>
        <div className="text-xs text-slate-400 uppercase font-bold tracking-wider mb-6">
          Facilities Loaded
        </div>

        {/* UPDATED EXCEL UPLOAD LABEL */}
        <div className="grid grid-cols-2 gap-3">
          <label
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`col-span-2 py-6 rounded-xl font-bold text-sm cursor-pointer border transition-all active:scale-95
              ${
                isDragging
                  ? "bg-blue-50 border-blue-500 ring-2 ring-blue-200"
                  : "bg-slate-50 text-slate-600 hover:bg-slate-100 border-slate-200"
              }`}
          >
            <div className="flex justify-center mb-2">
              <FileSpreadsheet size={24} className="text-emerald-600" />
            </div>
            {isDragging ? "Drop Excel Sheets Here" : "Upload Excel Sheets"}
            <input
              type="file"
              accept=".xlsx"
              multiple
              onChange={handleExcelUpload}
              className="hidden"
            />
          </label>
        </div>
      </div>

      {/* FACILITY LIST CONTAINER */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden mb-8">
        <div className="p-4 bg-slate-50 border-b border-slate-100 flex justify-between items-center">
          <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">
            Facility List
          </span>

          {/* DELETE ALL BUTTON (Shows if > 2 facilities) */}
          {facilities.length >= 2 && (
            <button
              onClick={deleteAllFacilities}
              className="text-red-500 hover:text-red-700 text-xs font-bold px-2 py-1 rounded hover:bg-red-50 transition-colors"
            >
              Delete All
            </button>
          )}
        </div>

        {facilities.length === 0 ? (
          <div className="p-8 text-center text-slate-400 text-sm">
            No facilities loaded.
            <br />
            Import an ALiS Excel file to begin.
          </div>
        ) : (
          /* SCROLL REMOVED (max-h-96 removed) */
          <div>
            {facilities.map((fac) => {
              const isCompleted = fac.count > 0 && fac.complete === fac.count;
              return (
                <div
                  key={fac.entityId}
                  onClick={() => {
                    setActiveFacilityId(fac.entityId);
                    setView("machine-list");
                  }}
                  className={`p-4 border-b border-slate-50 flex justify-between items-center last:border-0 transition-colors cursor-pointer ${
                    isCompleted
                      ? "bg-emerald-50 hover:bg-emerald-100"
                      : "hover:bg-slate-50"
                  }`}
                >
                  <div>
                    <div className="flex gap-2 items-center mb-1">
                      <Building2 size={16} className="text-blue-500" />
                      <div className="font-bold text-sm text-slate-800">
                        {fac.name}
                      </div>
                      {facilityNotes[fac.entityId] && (
                        <FileText
                          size={12}
                          className="text-amber-500 flex-shrink-0"
                        />
                      )}
                    </div>
                    <div className="flex gap-2 items-center">
                      <div className="flex items-center gap-1 text-slate-400 text-xs">
                        <MapPin size={12} /> {fac.entityId}
                      </div>
                      <span className="text-xs text-slate-300">•</span>
                      <span className="text-xs text-slate-500">
                        {fac.complete}/{fac.count} Machines
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    {isCompleted && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDownloadZip(fac.entityId);
                        }}
                        className="bg-blue-600 hover:bg-blue-700 text-white px-3 py-2 rounded-lg font-bold text-xs active:scale-95 transition-all flex items-center gap-1.5"
                      >
                        <Archive size={14} /> Download
                      </button>
                    )}
                    <button
                      onClick={(e) => deleteFacility(fac.entityId, fac.name, e)}
                      className="text-red-300 hover:text-red-500 hover:bg-red-50 p-2 rounded-lg transition-colors"
                    >
                      <Trash2 size={18} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
