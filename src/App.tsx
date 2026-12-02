/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useMemo } from 'react';
import { 
  Printer, 
  FileDown, 
  Send, 
  Mic, 
  MicOff, 
  FileText, 
  UserPlus, 
  Trash2, 
  Save, 
  Users, 
  Check, 
  RotateCcw, 
  Eye, 
  Calendar, 
  ShieldCheck,
  AlertCircle,
  Search,
  X,
  BookmarkCheck,
  Settings,
  Upload,
  PenTool,
  Clock,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  LogOut,
  Pencil,
  Database,
  Download,
  Lock,
  Sparkles,
  Loader2,
  List,
  Plus,
  BookOpen,
  Copy,
  ArrowLeft,
  Camera,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import jsPDF from 'jspdf';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';

declare const process: {
  env: {
    OPENROUTER_API_KEY?: string;
  };
};
import type { User as SupabaseUser } from '@supabase/supabase-js';
import {
  supabase,
  UserRole,
  SupabasePatientRow,
  SupabaseReportRow,
  SupabaseVademecumRow,
  SupabasePatientPhotoRow,
  splitFullName,
  joinFullName,
} from './supabase';
import AuthScreen from './AuthScreen';
import {
  StoredPinRecord,
  createPinRecord,
  decryptPinRecord,
  verifyPinAgainstRecord,
} from './securityCrypto';

// --- INTERFACES ---
interface DoctorSignature {
  dataUrl: string;
  width: number;
  height: number;
  fileName: string;
  updatedAt: string;
}
interface SavedReport {
  id: string;
  visitDate: string;
  text: string;
  clinicalNotes?: string;
  savedAt: string;
}

interface Patient {
  id: string;
  fullName: string;
  fiscalCode: string;
  birthDate?: string;
  email?: string;
  phone?: string;
  notes?: string;
  savedReports?: SavedReport[];
}

interface LocalBackupEntry {
  id: string;
  createdAt: string;
  patientCount: number;
  reportCount: number;
  csvContent: string;
}

interface ReportTemplate {
  id: string;
  title: string;
  content: string;
  isDefault?: boolean;
}

interface PatientPhotoItem extends SupabasePatientPhotoRow {
  signedUrl: string | null;
}

const PATIENT_PHOTOS_BUCKET = 'patient-photos';

const normalizePatientPhotoStoragePath = (rawPath: string): string => {
  const trimmed = rawPath.trim().replace(/^\/+/, '');
  if (trimmed.toLowerCase().startsWith(`${PATIENT_PHOTOS_BUCKET}/`)) {
    return trimmed.slice(PATIENT_PHOTOS_BUCKET.length + 1);
  }
  return trimmed;
};

const extractPhotoTimestampFromPath = (filePath: string): number => {
  const match = filePath.match(/(\d{10,})\.[a-z0-9]+$/i);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

const compressClinicalImageToJpeg = async (
  file: File,
  maxDimension = 1600,
  quality = 0.82
): Promise<Blob> => {
  const renderToJpegBlob = async (
    source: CanvasImageSource,
    srcWidth: number,
    srcHeight: number
  ): Promise<Blob> => {
    const longestSide = Math.max(srcWidth, srcHeight);
    const scale = longestSide > maxDimension ? maxDimension / longestSide : 1;
    const targetW = Math.max(1, Math.round(srcWidth * scale));
    const targetH = Math.max(1, Math.round(srcHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Contesto grafico 2D non disponibile.');
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(source, 0, 0, targetW, targetH);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('Impossibile convertire immagine in JPEG.'));
          }
        },
        'image/jpeg',
        quality
      );
    });
  };

  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      try {
        return await renderToJpegBlob(bitmap, bitmap.width, bitmap.height);
      } finally {
        bitmap.close();
      }
    } catch {
      // Fallback via HTMLImageElement
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Formato immagine non leggibile (${file.name}).`));
      el.src = objectUrl;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) {
      throw new Error(`Dimensioni immagine non valide (${file.name}).`);
    }
    return await renderToJpegBlob(img, w, h);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
};

const DEFAULT_REPORT_TEMPLATES: ReportTemplate[] = [
  {
    id: 'default-visita-generale',
    title: 'Visita Dermatologica Generale',
    isDefault: true,
    content:
      'Anamnesi:\n\n\nEsame Obiettivo Dermatologico:\n\n\nDiagnosi / Conclusioni:\n\n\nTerapia e Consigli:\n',
  },
  {
    id: 'default-controllo-nei',
    title: 'Controllo Nei (Epiluminescenza)',
    isDefault: true,
    content:
      'Fototipo / Fattori di rischio:\n\n\nEsame Dermoscopico (Epiluminescenza):\n\n\nLesioni rilevate / Mappatura:\n\n\nIndicazioni e Follow-up:\n',
  },
];

const BACKUP_INTERVAL_MS = 15 * 24 * 60 * 60 * 1000; // Ogni 15 giorni

const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000; // 30 minuti di inattività

const escapeCsvField = (value: string): string => {
  const str = String(value ?? '');
  if (/[";\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

const buildClinicalCsvBackup = (patientsList: Patient[]) => {
  const totalReports = patientsList.reduce(
    (sum, p) => sum + (p.savedReports ? p.savedReports.length : 0),
    0
  );

  const csvHeader = [
    'ID Paziente',
    'Nome e Cognome',
    'Codice Fiscale',
    'Data di Nascita',
    'Email',
    'Telefono',
    'Note Cliniche Paziente',
    'ID Referto',
    'Data Visita',
    'Testo Referto',
    'Note Cliniche Visita',
    'Data Salvataggio Referto',
  ]
    .map(escapeCsvField)
    .join(';');

  const csvRows: string[] = [csvHeader];
  patientsList.forEach((p) => {
    const reports = p.savedReports || [];
    if (reports.length === 0) {
      csvRows.push(
        [
          p.id,
          p.fullName,
          p.fiscalCode,
          p.birthDate || '',
          p.email || '',
          p.phone || '',
          p.notes || '',
          '',
          '',
          '',
          '',
          '',
        ]
          .map(escapeCsvField)
          .join(';')
      );
    } else {
      reports.forEach((r) => {
        csvRows.push(
          [
            p.id,
            p.fullName,
            p.fiscalCode,
            p.birthDate || '',
            p.email || '',
            p.phone || '',
            p.notes || '',
            r.id,
            r.visitDate,
            r.text,
            r.clinicalNotes || '',
            r.savedAt,
          ]
            .map(escapeCsvField)
            .join(';')
        );
      });
    }
  });

  return {
    patientCount: patientsList.length,
    reportCount: totalReports,
    csvContent: `\uFEFF${csvRows.join('\r\n')}`,
  };
};

const downloadBlobFile = (blob: Blob, filename: string) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const getBackupDateStamp = (createdAt: string): string => {
  const match = (createdAt || '').match(/^\d{4}-\d{2}-\d{2}/);
  if (match) return match[0];
  const parsed = new Date(createdAt);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
};

const getBackupItalianDateStamp = (createdAt: string): string => {
  const iso = getBackupDateStamp(createdAt);
  const [y, m, d] = iso.split('-');
  return y && m && d ? `${d}-${m}-${y}` : iso;
};

const createEncryptedBackupZipBlob = async (
  csvContent: string,
  innerCsvFilename: string,
  password: string
): Promise<Blob> => {
  const zipFileWriter = new BlobWriter('application/zip');
  const zipWriter = new ZipWriter(zipFileWriter, {
    password,
    zipCrypto: true,
    useWebWorkers: false,
  });
  await zipWriter.add(innerCsvFilename, new TextReader(csvContent));
  return await zipWriter.close();
};

const PATIENT_META_STORAGE_KEY = 'marvelli_patient_meta_v1';

interface PatientExtraMeta {
  birthDate?: string;
  notes?: string;
}

const loadAllPatientMeta = (): Record<string, PatientExtraMeta> => {
  try {
    const raw = localStorage.getItem(PATIENT_META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const savePatientMeta = (patientId: string, birthDate: string, notes: string) => {
  try {
    const current = loadAllPatientMeta();
    if (!birthDate && !notes) {
      delete current[patientId];
    } else {
      current[patientId] = { birthDate, notes };
    }
    localStorage.setItem(PATIENT_META_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // ignore
  }
};

const removePatientMeta = (patientId: string) => {
  try {
    const current = loadAllPatientMeta();
    delete current[patientId];
    localStorage.setItem(PATIENT_META_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // ignore
  }
};

const parseReportMeta = (row: SupabaseReportRow): { visitDate: string; clinicalNotes: string } => {
  const fallbackDate =
    typeof row.created_at === 'string' && row.created_at.length >= 10
      ? row.created_at.slice(0, 10)
      : new Date().toISOString().split('T')[0];
  if (row.template_used && row.template_used.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(row.template_used) as {
        visitDate?: string;
        clinicalNotes?: string;
      };
      return {
        visitDate:
          typeof parsed.visitDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.visitDate)
            ? parsed.visitDate
            : fallbackDate,
        clinicalNotes: typeof parsed.clinicalNotes === 'string' ? parsed.clinicalNotes : '',
      };
    } catch {
      // fall through
    }
  }
  return {
    visitDate: fallbackDate,
    clinicalNotes: '',
  };
};

// Converte eventuale formato ISO YYYY-MM-DD (o timestamp) in formato italiano GG/MM/AAAA
const toItalianSlashDate = (val?: string): string => {
  if (!val) return '';
  const trimmed = val.trim();
  const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    return `${d}/${m}/${y}`;
  }
  return trimmed;
};

// Converte eventuale formato italiano GG/MM/AAAA in formato ISO YYYY-MM-DD
const toIsoDateString = (val?: string): string => {
  const todayIso = new Date().toISOString().split('T')[0];
  if (!val) return todayIso;
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(trimmed)) {
    const [d, m, y] = trimmed.split('/');
    const parsed = new Date(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(d, 10));
    if (
      !isNaN(parsed.getTime()) &&
      parsed.getFullYear() === parseInt(y, 10) &&
      parsed.getMonth() === parseInt(m, 10) - 1 &&
      parsed.getDate() === parseInt(d, 10)
    ) {
  return `${y}-${m}-${d}`;
    }
  }
  return todayIso;
};

const mapSupabasePatientRow = (
  row: Record<string, unknown>,
  extraMeta?: PatientExtraMeta
): Patient => {
  const firstName = typeof row.first_name === 'string' ? row.first_name : '';
  const lastName = typeof row.last_name === 'string' ? row.last_name : '';
  const fallbackFull = typeof row.full_name === 'string' ? row.full_name : '';
  const fullName = joinFullName(firstName, lastName) || fallbackFull.trim();
  const rawTax =
    typeof row.tax_code === 'string'
      ? row.tax_code
      : typeof row.fiscal_code === 'string'
        ? row.fiscal_code
        : '';
  const birthRaw =
    typeof row.birth_date === 'string' && row.birth_date.trim()
      ? row.birth_date.trim()
      : typeof row.date_of_birth === 'string' && row.date_of_birth.trim()
        ? row.date_of_birth.trim()
        : typeof row.birthDate === 'string' && row.birthDate.trim()
          ? row.birthDate.trim()
          : extraMeta?.birthDate || '';
  const notesRaw =
    typeof row.notes === 'string' && row.notes
      ? row.notes
      : extraMeta?.notes || '';
  return {
    id: String(row.id || ''),
    fullName,
    fiscalCode: rawTax.toUpperCase(),
    birthDate: toItalianSlashDate(birthRaw),
    email: typeof row.email === 'string' ? row.email : '',
    phone: typeof row.phone === 'string' ? row.phone : '',
    notes: notesRaw,
  };
};

// Formatta data visita per i nodi compatti della timeline visiva
const formatTimelineDateParts = (val?: string): { day: string; monthYear: string; slash: string } => {
  if (!val) return { day: '--', monthYear: 'Data n.d.', slash: '--/--/----' };
  const slash = toItalianSlashDate(val);
  try {
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      const [y, m, d] = val.split('-').map((n) => parseInt(n, 10));
      const dt = new Date(y, m - 1, d);
      if (!isNaN(dt.getTime())) {
        const monthShort = dt.toLocaleDateString('it-IT', { month: 'short' }).replace('.', '');
        const capMonth = monthShort.charAt(0).toUpperCase() + monthShort.slice(1);
        return {
          day: String(d).padStart(2, '0'),
          monthYear: `${capMonth} ${y}`,
          slash,
        };
      }
    }
  } catch {
    // fallback
  }
  return { day: slash.slice(0, 2) || '--', monthYear: slash, slash };
};

export default function App() {
  // --- STATO AUTENTICAZIONE E RUOLO SUPABASE ---
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [authUser, setAuthUser] = useState<SupabaseUser | null>(null);
  const [roleReady, setRoleReady] = useState<boolean>(false);
  const [userRole, setUserRole] = useState<UserRole>('segreteria');
  const [roleError, setRoleError] = useState<string | null>(null);
  const [roleRetryTick, setRoleRetryTick] = useState<number>(0);
  const isMedico = userRole === 'medico';

  // --- STATO APPLICATIVO (sincronizzato con Supabase) ---
  const [patientDocs, setPatientDocs] = useState<Patient[]>([]);
  const [reportsByPatient, setReportsByPatient] = useState<Record<string, SavedReport[]>>({});
  const patients = useMemo<Patient[]>(
    () =>
      patientDocs.map((p) => ({
        ...p,
        savedReports: reportsByPatient[p.id] || [],
      })),
    [patientDocs, reportsByPatient]
  );

  const [selectedPatientId, setSelectedPatientId] = useState<string>('');

  // Dati Anagrafici Correnti
  const [patientName, setPatientName] = useState<string>('');
  const [patientFiscalCode, setPatientFiscalCode] = useState<string>('');
  const [patientBirthDate, setPatientBirthDate] = useState<string>('');
  const [patientEmail, setPatientEmail] = useState<string>('');
  const [patientPhone, setPatientPhone] = useState<string>('');
  const [patientClinicalNotes, setPatientClinicalNotes] = useState<string>('');

  // Data Visita (default: oggi nel formato europeo GG/MM/AAAA)
  const [visitDate, setVisitDate] = useState<string>(() => {
    const todayIso = new Date().toISOString().split('T')[0];
    return toItalianSlashDate(todayIso);
  });

  // Contenuto del Referto e ID referto salvato attivo (vuoto di default)
  const [reportText, setReportText] = useState<string>('');
  const [activeReportId, setActiveReportId] = useState<string>('');
  const [timelineSelectedId, setTimelineSelectedId] = useState<string>('');
  const [isRewritingReport, setIsRewritingReport] = useState<boolean>(false);
  const [rewriteError, setRewriteError] = useState<string | null>(null);

  // Modelli (Template) Referto Dermatologico
  const [customReportTemplates, setCustomReportTemplates] = useState<ReportTemplate[]>([]);
  const [isTemplatesMenuOpen, setIsTemplatesMenuOpen] = useState<boolean>(false);
  const templatesMenuRef = useRef<HTMLDivElement | null>(null);
  const [pendingTemplateApply, setPendingTemplateApply] = useState<ReportTemplate | null>(null);
  const [showTemplatesManagerModal, setShowTemplatesManagerModal] = useState<boolean>(false);
  const [editingTemplateId, setEditingTemplateId] = useState<string>('');
  const [templateTitleInput, setTemplateTitleInput] = useState<string>('');
  const [templateContentInput, setTemplateContentInput] = useState<string>('');
  const [templateFormError, setTemplateFormError] = useState<string | null>(null);

  // Email Segreteria (confermata dall'utente)
  const secretaryEmail = 'Federicofort90@gmail.com';

  // Stato Dettatura Vocale
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [speechSupported, setSpeechSupported] = useState<boolean>(true);
  const [speechError, setSpeechError] = useState<string | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recognitionRef = useRef<any>(null);

  // Ricerca Rubrica Pazienti
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isSearchOpen, setIsSearchOpen] = useState<boolean>(false);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);

  // Modali (Impostazioni / Storico Visite / Pazienti)
  const [showSettingsModal, setShowSettingsModal] = useState<boolean>(false);
  const [showHistoryModal, setShowHistoryModal] = useState<boolean>(false);
  const [showPatientsModal, setShowPatientsModal] = useState<boolean>(false);
  const [directorySearch, setDirectorySearch] = useState<string>('');
  const [directoryPatientId, setDirectoryPatientId] = useState<string>('');
  const [directoryReportId, setDirectoryReportId] = useState<string>('');
  const [isDirectoryReportOpen, setIsDirectoryReportOpen] = useState<boolean>(false);
  const [isEditingDirectoryPatient, setIsEditingDirectoryPatient] = useState<boolean>(false);
  const [dirEditName, setDirEditName] = useState<string>('');
  const [dirEditFiscalCode, setDirEditFiscalCode] = useState<string>('');
  const [dirEditBirthDate, setDirEditBirthDate] = useState<string>('');
  const [dirEditEmail, setDirEditEmail] = useState<string>('');
  const [dirEditPhone, setDirEditPhone] = useState<string>('');
  const [dirEditNotes, setDirEditNotes] = useState<string>('');
  const [confirmDirectoryDeleteId, setConfirmDirectoryDeleteId] = useState<string>('');
  const [confirmDirReportDeleteId, setConfirmDirReportDeleteId] = useState<string>('');
  const signatureInputRef = useRef<HTMLInputElement | null>(null);

  // Archivio Fotografico Pazienti (Supabase Storage private bucket 'patient-photos' + tabella 'patient_photos')
  const [photosByPatient, setPhotosByPatient] = useState<Record<string, PatientPhotoItem[]>>({});
  const [photosLoadingPatientId, setPhotosLoadingPatientId] = useState<string>('');
  const [photosError, setPhotosError] = useState<string | null>(null);
  const [photosAccessDenied, setPhotosAccessDenied] = useState<boolean>(false);
  const [showPhotoUploadModal, setShowPhotoUploadModal] = useState<boolean>(false);
  const [photoUploadFiles, setPhotoUploadFiles] = useState<File[]>([]);
  const [photoUploadDate, setPhotoUploadDate] = useState<string>(() =>
    toItalianSlashDate(new Date().toISOString().split('T')[0])
  );
  const [photoUploadBodySite, setPhotoUploadBodySite] = useState<string>('');
  const [photoUploadNotes, setPhotoUploadNotes] = useState<string>('');
  const [photoUploadSaving, setPhotoUploadSaving] = useState<boolean>(false);
  const [photoUploadProgress, setPhotoUploadProgress] = useState<string>('');
  const [photoUploadError, setPhotoUploadError] = useState<string | null>(null);
  const photoFileInputRef = useRef<HTMLInputElement | null>(null);
  const [lightboxPhotoId, setLightboxPhotoId] = useState<string>('');
  const [lightboxZoomed, setLightboxZoomed] = useState<boolean>(false);
  const [confirmPhotoDeleteId, setConfirmPhotoDeleteId] = useState<string>('');
  const [deletingPhotoId, setDeletingPhotoId] = useState<string>('');

  const directoryList = useMemo<Patient[]>(() => {
    const dq = directorySearch.trim().toLowerCase();
    return patients.filter((p) => {
      if (!dq) return true;
      return (
        p.fullName.toLowerCase().includes(dq) ||
        p.fiscalCode.toLowerCase().includes(dq)
      );
    });
  }, [patients, directorySearch]);

  const activeDirPatient = useMemo<Patient | null>(
    () => patients.find((p) => p.id === directoryPatientId) || directoryList[0] || null,
    [patients, directoryPatientId, directoryList]
  );

  // Firma autografa del medico sincronizzata su Firestore
  const [doctorSignature, setDoctorSignature] = useState<DoctorSignature | null>(null);

  // Backup locale periodico dei dati clinici (CSV cifrato in ZIP protetto da password)
  const [localBackups, setLocalBackups] = useState<LocalBackupEntry[]>([]);
  const [pendingZipBackupEntry, setPendingZipBackupEntry] = useState<LocalBackupEntry | null>(null);
  const [backupZipPassword, setBackupZipPassword] = useState<string>('');
  const [backupZipConfirmPassword, setBackupZipConfirmPassword] = useState<string>('');
  const [backupZipError, setBackupZipError] = useState<string | null>(null);
  const [backupZipLoading, setBackupZipLoading] = useState<boolean>(false);
  const patientsRef = useRef<Patient[]>(patients);
  patientsRef.current = patients;

  // Account: Modifica Email e Password in Impostazioni
  const [showEmailDropdown, setShowEmailDropdown] = useState<boolean>(false);
  const [showPasswordDropdown, setShowPasswordDropdown] = useState<boolean>(false);
  const [showSignatureDropdown, setShowSignatureDropdown] = useState<boolean>(false);
  const [showBackupDropdown, setShowBackupDropdown] = useState<boolean>(false);
  const [showPinDropdown, setShowPinDropdown] = useState<boolean>(false);
  const [newAccountEmail, setNewAccountEmail] = useState<string>('');
  const [emailConfirmPassword, setEmailConfirmPassword] = useState<string>('');
  const [emailChangeLoading, setEmailChangeLoading] = useState<boolean>(false);
  const [emailChangeStatus, setEmailChangeStatus] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const [oldAccountPassword, setOldAccountPassword] = useState<string>('');
  const [newAccountPassword, setNewAccountPassword] = useState<string>('');
  const [confirmNewAccountPassword, setConfirmNewAccountPassword] = useState<string>('');
  const [passwordChangeLoading, setPasswordChangeLoading] = useState<boolean>(false);
  const [passwordChangeStatus, setPasswordChangeStatus] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Sicurezza: Blocco Schermo con PIN (30 minuti, default 1122)
  const [pinRecord, setPinRecord] = useState<StoredPinRecord | null>(null);
  const [isScreenLocked, setIsScreenLocked] = useState<boolean>(false);
  const [pinInput, setPinInput] = useState<string>('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [newPinSettingInput, setNewPinSettingInput] = useState<string>('');
  const [isChangingPin, setIsChangingPin] = useState<boolean>(false);
  const [pinChangePassword, setPinChangePassword] = useState<string>('');
  const [pinChangeLoading, setPinChangeLoading] = useState<boolean>(false);
  const [pinChangeError, setPinChangeError] = useState<string | null>(null);
  const [showRevealPinForm, setShowRevealPinForm] = useState<boolean>(false);
  const [pinRevealPassword, setPinRevealPassword] = useState<string>('');
  const [pinRevealLoading, setPinRevealLoading] = useState<boolean>(false);
  const [pinRevealError, setPinRevealError] = useState<string | null>(null);
  const [revealedPin, setRevealedPin] = useState<string | null>(null);
  const lastActivityAtRef = useRef<number>(Date.now());

  // Feedback Operazioni
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [showPreviewModal, setShowPreviewModal] = useState<boolean>(false);
  const [printBlockedHint, setPrintBlockedHint] = useState<boolean>(false);
  const [confirmAction, setConfirmAction] = useState<'delete' | 'clear' | null>(null);
  const logoDataUrlRef = useRef<string | null>(null);

  // Vista attiva e Vademecum (Prontuario Terapeutico su Supabase vademecum_entries)
  const [activeView, setActiveView] = useState<'referti' | 'vademecum'>('referti');
  const [vademecumEntries, setVademecumEntries] = useState<SupabaseVademecumRow[]>([]);
  const [vademecumLoading, setVademecumLoading] = useState<boolean>(false);
  const [vademecumError, setVademecumError] = useState<string | null>(null);
  const [vademecumConditionSearch, setVademecumConditionSearch] = useState<string>('');
  const [vademecumTherapySearch, setVademecumTherapySearch] = useState<string>('');
  const [selectedVademecumId, setSelectedVademecumId] = useState<string>('');
  const [copiedVademecumId, setCopiedVademecumId] = useState<string>('');
  const [showVademecumModal, setShowVademecumModal] = useState<boolean>(false);
  const [editingVademecumId, setEditingVademecumId] = useState<string>('');
  const [vademecumConditionInput, setVademecumConditionInput] = useState<string>('');
  const [vademecumTherapyInput, setVademecumTherapyInput] = useState<string>('');
  const [vademecumNotesInput, setVademecumNotesInput] = useState<string>('');
  const [vademecumSaving, setVademecumSaving] = useState<boolean>(false);
  const [vademecumFormError, setVademecumFormError] = useState<string | null>(null);
  const [confirmVademecumDeleteId, setConfirmVademecumDeleteId] = useState<string>('');

  // 1. Ascolta lo stato di autenticazione Supabase (senza chiamate DB dentro onAuthStateChange)
  useEffect(() => {
    let active = true;

    const resetSessionState = () => {
      setPatientDocs([]);
      setReportsByPatient({});
      setDoctorSignature(null);
      setSelectedPatientId('');
      setActiveReportId('');
      setTimelineSelectedId('');
      setPatientName('');
      setPatientFiscalCode('');
      setPatientBirthDate('');
      setPatientEmail('');
      setPatientPhone('');
      setPatientClinicalNotes('');
      setCustomReportTemplates([]);
      setIsTemplatesMenuOpen(false);
      setPendingTemplateApply(null);
      setShowTemplatesManagerModal(false);
      setActiveView('referti');
      setVademecumEntries([]);
      setVademecumError(null);
      setVademecumConditionSearch('');
      setVademecumTherapySearch('');
      setSelectedVademecumId('');
      setCopiedVademecumId('');
      setShowVademecumModal(false);
      setConfirmVademecumDeleteId('');
      setShowSettingsModal(false);
      setShowHistoryModal(false);
      setShowPatientsModal(false);
      setDirectorySearch('');
      setDirectoryPatientId('');
      setDirectoryReportId('');
      setIsDirectoryReportOpen(false);
      setIsEditingDirectoryPatient(false);
      setConfirmDirectoryDeleteId('');
      setConfirmDirReportDeleteId('');
      setPhotosByPatient({});
      setPhotosLoadingPatientId('');
      setPhotosError(null);
      setPhotosAccessDenied(false);
      setShowPhotoUploadModal(false);
      setPhotoUploadFiles([]);
      setPhotoUploadBodySite('');
      setPhotoUploadNotes('');
      setPhotoUploadError(null);
      setPhotoUploadProgress('');
      setLightboxPhotoId('');
      setLightboxZoomed(false);
      setConfirmPhotoDeleteId('');
      setDeletingPhotoId('');
      setLocalBackups([]);
      setNewAccountEmail('');
      setEmailConfirmPassword('');
      setEmailChangeStatus(null);
      setOldAccountPassword('');
      setNewAccountPassword('');
      setConfirmNewAccountPassword('');
      setPasswordChangeStatus(null);
      setPinRecord(null);
      setIsScreenLocked(false);
      setPinInput('');
      setPinError(null);
      setNewPinSettingInput('');
      setIsChangingPin(false);
      setPinChangePassword('');
      setPinChangeLoading(false);
      setPinChangeError(null);
      setShowRevealPinForm(false);
      setPinRevealPassword('');
      setPinRevealLoading(false);
      setPinRevealError(null);
      setRevealedPin(null);
      setUserRole('segreteria');
      setRoleError(null);
      setRoleReady(true);
      setIsRewritingReport(false);
      setRewriteError(null);
    };

    supabase.auth.getSession().then(({ data }) => {
      if (!active) return;
      const sessionUser = data.session?.user ?? null;
      setAuthUser(sessionUser);
      if (!sessionUser) {
        resetSessionState();
      }
      setAuthReady(true);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!active) return;
      const nextUser = session?.user ?? null;
      setAuthUser((prev) => {
        if (!nextUser) return null;
        if (prev?.id === nextUser.id && prev?.email === nextUser.email) {
          return prev;
        }
        return nextUser;
      });
      if (!nextUser) {
        resetSessionState();
      }
      setAuthReady(true);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  // 2. Legge il ruolo dell'utente autenticato da public.profiles (where id = user.id)
  useEffect(() => {
    if (!authReady) return;
    if (!authUser) {
      setRoleError(null);
      setUserRole('segreteria');
      setRoleReady(true);
      return;
    }

    let cancelled = false;
    setRoleReady(false);
    setRoleError(null);

    const parseRoleValue = (val: unknown): UserRole | null => {
      const normalized = String(val ?? '').trim().toLowerCase();
      if (normalized === 'medico' || normalized === 'assistente' || normalized === 'segreteria') {
        return normalized;
      }
      return null;
    };

    const fetchUserRole = async () => {
      let lastErr: unknown = null;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) {
          await new Promise((res) => window.setTimeout(res, 250 * attempt));
        }
        if (cancelled) return;

        try {
          const { data: profileData, error: profileErr } = await supabase
            .from('profiles')
            .select('id, email, full_name, role')
            .eq('id', authUser.id)
            .maybeSingle();

          if (profileErr) {
            lastErr = profileErr;
            continue;
          }

          const parsed = parseRoleValue(profileData?.role);
          if (parsed) {
            if (!cancelled) {
              setUserRole(parsed);
              setRoleError(null);
              setRoleReady(true);
            }
            return;
          }

          if (authUser.email) {
            const { data: byEmailData, error: byEmailErr } = await supabase
              .from('profiles')
              .select('id, email, full_name, role')
              .ilike('email', authUser.email)
              .maybeSingle();

            if (!byEmailErr) {
              const parsedByEmail = parseRoleValue(byEmailData?.role);
              if (parsedByEmail) {
                if (!cancelled) {
                  setUserRole(parsedByEmail);
                  setRoleError(null);
                  setRoleReady(true);
                }
                return;
              }
            }
          }

          if (!cancelled) {
            setUserRole('segreteria');
            setRoleError(null);
            setRoleReady(true);
          }
          return;
        } catch (err) {
          lastErr = err;
        }
      }

      if (!cancelled) {
        setRoleError(
          lastErr
            ? 'Impossibile leggere il profilo utente da Supabase. Riprova.'
            : null
        );
        setUserRole('segreteria');
        setRoleReady(true);
      }
    };

    fetchUserRole();

    return () => {
      cancelled = true;
    };
  }, [authReady, authUser?.id, roleRetryTick]);

  // Carica impostazioni, cronologia backup, firma (per medico) e PIN di blocco (default 1122)
  useEffect(() => {
    if (!authReady || !authUser || !roleReady || roleError) return;
    const uid = authUser.id;
    let cancelled = false;

    const loadUserLocalState = async () => {
      try {
        if (isMedico) {
          const savedList = localStorage.getItem(`marvelli_clinical_backups_${uid}`);
          if (savedList) {
            const parsed = JSON.parse(savedList);
            if (Array.isArray(parsed)) {
              setLocalBackups(parsed);
            }
          }

          const savedSigRaw =
            localStorage.getItem(`marvelli_doctor_signature_${uid}`) ||
            localStorage.getItem('marvelli_doctor_signature_v1');
          if (savedSigRaw) {
            const parsedSig = JSON.parse(savedSigRaw) as DoctorSignature;
            if (parsedSig?.dataUrl && !cancelled) {
              setDoctorSignature(parsedSig);
            }
          } else if (!cancelled) {
            setDoctorSignature(null);
          }

          const savedTemplatesRaw = localStorage.getItem(`marvelli_report_templates_${uid}`);
          if (savedTemplatesRaw) {
            const parsedTemplates = JSON.parse(savedTemplatesRaw);
            if (Array.isArray(parsedTemplates) && !cancelled) {
              setCustomReportTemplates(
                parsedTemplates
                  .filter(
                    (t): t is ReportTemplate =>
                      Boolean(t && typeof t.id === 'string' && typeof t.title === 'string' && typeof t.content === 'string')
                  )
                  .map((t) => ({ id: t.id, title: t.title, content: t.content }))
              );
            }
          } else if (!cancelled) {
            setCustomReportTemplates([]);
          }
        } else if (!cancelled) {
          setDoctorSignature(null);
          setLocalBackups([]);
          setCustomReportTemplates([]);
        }

        let loadedPin: StoredPinRecord | null = null;
        const savedPinRaw = localStorage.getItem(`marvelli_pin_record_${uid}`);
        if (savedPinRaw) {
          const parsedPin = JSON.parse(savedPinRaw) as StoredPinRecord;
          if (parsedPin?.salt && parsedPin?.hash) {
            loadedPin = parsedPin;
          }
        }

        // Se non esiste ancora un PIN salvato, imposta automaticamente il PIN di default 1122
        if (!loadedPin) {
          loadedPin = await createPinRecord('1122', true, uid);
          try {
            localStorage.setItem(`marvelli_pin_record_${uid}`, JSON.stringify(loadedPin));
          } catch {
            // ignore
          }
        } else if (loadedPin.isDefault && !loadedPin.encPin) {
          loadedPin = await createPinRecord('1122', true, uid);
          try {
            localStorage.setItem(`marvelli_pin_record_${uid}`, JSON.stringify(loadedPin));
          } catch {
            // ignore
          }
        }

        if (!cancelled) {
          setPinRecord(loadedPin);
          const lockedFlag = localStorage.getItem(`marvelli_screen_locked_${uid}`);
          setIsScreenLocked(lockedFlag === 'true');
          lastActivityAtRef.current = Date.now();
        }
      } catch {
        // ignora errori di lettura localStorage
      }
    };

    loadUserLocalState();
    return () => {
      cancelled = true;
    };
  }, [authReady, authUser?.id, roleReady, roleError, isMedico]);

  // Monitora l'inattività (30 minuti) e blocca automaticamente lo schermo se il PIN è attivo
  useEffect(() => {
    if (!authReady || !authUser || !pinRecord || isScreenLocked) {
      return;
    }
    const uid = authUser.id;
    lastActivityAtRef.current = Date.now();

    const triggerLock = () => {
      if (recognitionRef.current && isRecording) {
        try {
          recognitionRef.current.stop();
        } catch {
          // ignore
        }
        setIsRecording(false);
      }
      setPinInput('');
      setPinError(null);
      setIsChangingPin(false);
      setNewPinSettingInput('');
      setPinChangePassword('');
      setPinChangeError(null);
      setShowRevealPinForm(false);
      setPinRevealPassword('');
      setPinRevealError(null);
      setRevealedPin(null);
      setIsScreenLocked(true);
      try {
        localStorage.setItem(`marvelli_screen_locked_${uid}`, 'true');
      } catch {
        // ignore
      }
    };

    let timerId = window.setTimeout(triggerLock, INACTIVITY_TIMEOUT_MS);

    const resetInactivityTimer = () => {
      lastActivityAtRef.current = Date.now();
      window.clearTimeout(timerId);
      timerId = window.setTimeout(triggerLock, INACTIVITY_TIMEOUT_MS);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        if (Date.now() - lastActivityAtRef.current >= INACTIVITY_TIMEOUT_MS) {
          triggerLock();
        }
      }
    };

    const activityEvents: Array<keyof WindowEventMap> = [
      'mousemove',
      'mousedown',
      'keydown',
      'touchstart',
      'scroll',
      'click',
    ];
    activityEvents.forEach((evt) =>
      window.addEventListener(evt, resetInactivityTimer, { passive: true })
    );
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.clearTimeout(timerId);
      activityEvents.forEach((evt) => window.removeEventListener(evt, resetInactivityTimer));
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [authReady, authUser?.id, pinRecord, isScreenLocked, isRecording]);

  const persistLocalBackupEntry = (uid: string, list: Patient[]): LocalBackupEntry => {
    const payload = buildClinicalCsvBackup(list);
    const entry: LocalBackupEntry = {
      id: `bkp-${Date.now()}`,
      createdAt: new Date().toISOString(),
      ...payload,
    };

    setLocalBackups((prev) => {
      const next = [entry, ...prev].slice(0, 10);
      try {
        localStorage.setItem(`marvelli_clinical_backups_${uid}`, JSON.stringify(next));
      } catch {
        // Se supera la quota localStorage, conserva solo i 3 backup più recenti
        const trimmed = next.slice(0, 3);
        try {
          localStorage.setItem(`marvelli_clinical_backups_${uid}`, JSON.stringify(trimmed));
        } catch {
          // ignore
        }
        return trimmed;
      }
      return next;
    });

    return entry;
  };

  // Esecuzione automatica del backup periodico (CSV) salvato in Impostazioni (solo Medico)
  useEffect(() => {
    if (!authReady || !authUser || !roleReady || !isMedico || patientDocs.length === 0) return;

    const uid = authUser.id;
    const runCheckIfDue = () => {
      try {
        const raw = localStorage.getItem(`marvelli_clinical_backups_${uid}`);
        const existing: LocalBackupEntry[] = raw ? JSON.parse(raw) : [];
        const latestTime = existing[0]?.createdAt ? new Date(existing[0].createdAt).getTime() : 0;
        if (!latestTime || Date.now() - latestTime >= BACKUP_INTERVAL_MS) {
          persistLocalBackupEntry(uid, patientsRef.current);
        }
      } catch {
        // ignore
      }
    };

    const initialTimer = window.setTimeout(runCheckIfDue, 1500);
    const periodicTimer = window.setInterval(runCheckIfDue, 5 * 60 * 1000);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(periodicTimer);
    };
  }, [authReady, authUser?.id, roleReady, isMedico, patientDocs.length]);

  // Carica pazienti e referti dalle tabelle public.patients e public.reports su Supabase
  useEffect(() => {
    if (!authReady || !authUser || !roleReady || roleError) return;

    let isCancelled = false;

    const loadSupabaseClinicalData = async () => {
      try {
        const { data: patientRows, error: patientsErr } = await supabase
          .from('patients')
          .select('*');

        if (!isCancelled) {
          if (patientsErr) {
            setPatientDocs([]);
            if (isMedico || userRole === 'assistente') {
              showNotification(`Errore caricamento pazienti: ${patientsErr.message}`, 6000);
            }
          } else {
            const metaMap = loadAllPatientMeta();
            const mapped: Patient[] = ((patientRows || []) as Record<string, unknown>[]).map((row) => {
              const rowId = String(row.id || '');
              return mapSupabasePatientRow(row, metaMap[rowId]);
            });
            mapped.sort((a, b) => a.fullName.localeCompare(b.fullName, 'it'));
            setPatientDocs(mapped);
          }
        }

        if (!isMedico) {
          if (!isCancelled) {
            setReportsByPatient({});
            setVademecumEntries([]);
            setVademecumError(null);
          }
          return;
        }

        if (!isCancelled) {
          setVademecumLoading(true);
          setVademecumError(null);
        }

        const [
          { data: reportRows, error: reportsErr },
          { data: vademecumRows, error: vademecumErr },
        ] = await Promise.all([
          supabase.from('reports').select('*').order('created_at', { ascending: true }),
          supabase
            .from('vademecum_entries')
            .select('id, condition, therapy, notes')
            .order('condition', { ascending: true }),
        ]);

        if (!isCancelled) {
          if (reportsErr) {
            setReportsByPatient({});
          } else {
            const grouped: Record<string, SavedReport[]> = {};
            ((reportRows || []) as SupabaseReportRow[]).forEach((row) => {
              if (!row.patient_id) return;
              const meta = parseReportMeta(row);
              const entry: SavedReport = {
                id: row.id,
                visitDate: meta.visitDate,
                text: row.content || '',
                clinicalNotes: meta.clinicalNotes,
                savedAt: row.created_at || new Date().toISOString(),
              };
              if (!grouped[row.patient_id]) {
                grouped[row.patient_id] = [];
              }
              grouped[row.patient_id].push(entry);
            });
            setReportsByPatient(grouped);
          }

          if (vademecumErr) {
            setVademecumEntries([]);
            setVademecumError(
              formatSupabaseWriteError(vademecumErr, 'Errore caricamento Vademecum')
            );
          } else {
            const mappedVademecum: SupabaseVademecumRow[] = (
              (vademecumRows || []) as SupabaseVademecumRow[]
            )
              .map((row) => ({
                id: String(row.id || ''),
                condition: String(row.condition || ''),
                therapy: String(row.therapy || ''),
                notes: row.notes != null ? String(row.notes) : null,
              }))
              .sort((a, b) => a.condition.localeCompare(b.condition, 'it'));
            setVademecumEntries(mappedVademecum);
            setVademecumError(null);
          }
          setVademecumLoading(false);
        }
      } catch {
        if (!isCancelled) {
          setVademecumLoading(false);
        }
      }
    };

    loadSupabaseClinicalData();

    return () => {
      isCancelled = true;
    };
  }, [authReady, authUser?.id, roleReady, roleError, isMedico, userRole]);

  // Chiude le tendine di ricerca e modelli cliccando fuori
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(event.target as Node)) {
        setIsSearchOpen(false);
      }
      if (templatesMenuRef.current && !templatesMenuRef.current.contains(event.target as Node)) {
        setIsTemplatesMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Carica Archivio Fotografico (metadati + Signed URLs temporanei) per il paziente selezionato in "Pazienti"
  useEffect(() => {
    if (!showPatientsModal || !authUser || !activeDirPatient?.id) {
      return;
    }

    let cancelled = false;
    const targetPatientId = activeDirPatient.id;

    const loadPhotos = async () => {
      setPhotosLoadingPatientId(targetPatientId);
      setPhotosError(null);
      setPhotosAccessDenied(false);

      const { data, error } = await supabase
        .from('patient_photos')
        .select('id, patient_id, file_path, visit_date, body_site, notes')
        .eq('patient_id', targetPatientId)
        .order('visit_date', { ascending: false });

      if (cancelled) return;

      if (error) {
        const lowerMsg = (error.message || '').toLowerCase();
        const isRlsDenied =
          error.code === '42501' ||
          lowerMsg.includes('permission denied') ||
          lowerMsg.includes('row-level security');
        setPhotosLoadingPatientId('');
        if (isRlsDenied && !isMedico) {
          setPhotosAccessDenied(true);
          return;
        }
        setPhotosError(
          formatSupabaseWriteError(error, 'Impossibile caricare le foto cliniche')
        );
        return;
      }

      const rows = (Array.isArray(data) ? data : []) as SupabasePatientPhotoRow[];
      const sortedRows = [...rows].sort((a, b) => {
        const byDate = (b.visit_date || '').localeCompare(a.visit_date || '');
        if (byDate !== 0) return byDate;
        return (
          extractPhotoTimestampFromPath(b.file_path || '') -
          extractPhotoTimestampFromPath(a.file_path || '')
        );
      });

      if (sortedRows.length === 0) {
        setPhotosByPatient((prev) => ({ ...prev, [targetPatientId]: [] }));
        setPhotosLoadingPatientId('');
        return;
      }

      const normalizedPaths = sortedRows.map((row) =>
        normalizePatientPhotoStoragePath(row.file_path || '')
      );
      const signedMap = new Map<string, string | null>();

      const { data: signedList, error: signedErr } = await supabase.storage
        .from(PATIENT_PHOTOS_BUCKET)
        .createSignedUrls(normalizedPaths, 3600);

      if (cancelled) return;

      if (!signedErr && Array.isArray(signedList)) {
        signedList.forEach((entry, idx) => {
          const pathKey = normalizedPaths[idx];
          signedMap.set(entry.path || pathKey, entry.signedUrl || null);
        });
      } else {
        await Promise.all(
          normalizedPaths.map(async (path) => {
            if (!path) return;
            const { data: singleData } = await supabase.storage
              .from(PATIENT_PHOTOS_BUCKET)
              .createSignedUrl(path, 3600);
            signedMap.set(path, singleData?.signedUrl || null);
          })
        );
      }

      if (cancelled) return;

      const hydrated: PatientPhotoItem[] = sortedRows.map((row) => {
        const normalizedPath = normalizePatientPhotoStoragePath(row.file_path || '');
        return {
          ...row,
          signedUrl: signedMap.get(normalizedPath) || null,
        };
      });

      setPhotosByPatient((prev) => ({
        ...prev,
        [targetPatientId]: hydrated,
      }));
      setPhotosLoadingPatientId('');
    };

    void loadPhotos();

    return () => {
      cancelled = true;
    };
  }, [showPatientsModal, activeDirPatient?.id, authUser?.id, isMedico]);

  // Chiude la Lightbox o naviga tra le foto con Esc / Frecce
  useEffect(() => {
    if (!lightboxPhotoId) return;
    const currentPhotos = activeDirPatient ? photosByPatient[activeDirPatient.id] || [] : [];
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxPhotoId('');
        setLightboxZoomed(false);
        setConfirmPhotoDeleteId('');
      } else if (e.key === 'ArrowRight' && currentPhotos.length > 1) {
        const idx = currentPhotos.findIndex((item) => item.id === lightboxPhotoId);
        if (idx >= 0) {
          const next = currentPhotos[(idx + 1) % currentPhotos.length];
          setLightboxPhotoId(next.id);
          setLightboxZoomed(false);
          setConfirmPhotoDeleteId('');
        }
      } else if (e.key === 'ArrowLeft' && currentPhotos.length > 1) {
        const idx = currentPhotos.findIndex((item) => item.id === lightboxPhotoId);
        if (idx >= 0) {
          const prev = currentPhotos[(idx - 1 + currentPhotos.length) % currentPhotos.length];
          setLightboxPhotoId(prev.id);
          setLightboxZoomed(false);
          setConfirmPhotoDeleteId('');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxPhotoId, activeDirPatient, photosByPatient]);

  // Precarica il logo ufficiale in Data URL per inserirlo nel PDF
  useEffect(() => {
    fetch('/assets/aistudio/Logo-Photoroom_fe59010a.png')
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (!blob) return;
        const reader = new FileReader();
        reader.onloadend = () => {
          if (typeof reader.result === 'string') {
            logoDataUrlRef.current = reader.result;
          }
        };
        reader.readAsDataURL(blob);
      })
      .catch(() => {});
  }, []);

  // Inizializzazione Web Speech API
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const windowWithSpeech = window as any;
    const SpeechRecognition = windowWithSpeech.SpeechRecognition || windowWithSpeech.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      setSpeechSupported(false);
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.lang = 'it-IT';
      recognition.continuous = true;
      recognition.interimResults = false;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      recognition.onresult = (event: any) => {
        let transcript = '';
        for (let i = event.resultIndex; i < event.results.length; ++i) {
          if (event.results[i].isFinal) {
            transcript += event.results[i][0].transcript;
          }
        }

        if (transcript.trim().length > 0) {
          setReportText((prev) => {
            const separator = prev.endsWith('\n') || prev.length === 0 ? '' : ' ';
            return prev + separator + transcript.trim();
          });
          showNotification('Dettatura acquisita');
        }
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      recognition.onerror = (event: any) => {
        console.warn('Speech recognition error:', event.error);
        if (event.error === 'not-allowed') {
          setSpeechError('Accesso al microfono non consentito dal browser.');
        } else if (event.error === 'network') {
          setSpeechError('Errore di connessione durante la trascrizione.');
        }
        setIsRecording(false);
      };

      recognition.onend = () => {
        setIsRecording(false);
      };

      recognitionRef.current = recognition;
    } catch (err) {
      console.error('Errore inizializzazione Speech Recognition:', err);
      setSpeechSupported(false);
    }

    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const showNotification = (msg: string, durationMs = 3500) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((current) => (current === msg ? null : current));
    }, durationMs);
  };

  const formatSupabaseWriteError = (
    err: { code?: string; message?: string; details?: string } | null | undefined,
    fallbackMsg: string
  ): string => {
    const code = err?.code || '';
    const message = err?.message || '';
    const lower = message.toLowerCase();

    if (code === '42501' || lower.includes('row-level security') || lower.includes('permission denied')) {
      if (userRole === 'segreteria') {
        return 'Il profilo Segreteria non ha i permessi per modificare o salvare i pazienti (consentito solo a Medico e Assistente).';
      }
      if (lower.includes('permission denied')) {
        return `Permesso negato dal database (${message}). Verifica i privilegi GRANT su public.patients per authenticated.`;
      }
      return `Operazione bloccata dalle regole RLS (${message}). Verifica il ruolo del profilo su Supabase.`;
    }
    if (code === '23505') {
      return 'Esiste già un record con gli stessi dati univoci (es. Codice Fiscale duplicato).';
    }
    if (code === '23502') {
      return `Campo obbligatorio mancante nel database: ${message}`;
    }
    if (code === 'PGRST204' || code === '42703') {
      return `Colonna non trovata o non aggiornata nella schema cache: ${message}`;
    }
    return message ? `${fallbackMsg}: ${message}` : fallbackMsg;
  };

  // --- GESTIONE FIRMA AUTOGRAFA IN IMPOSTAZIONI (solo Medico) ---
  const handleSignatureFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !authUser || !isMedico) return;

    if (!file.type.startsWith('image/')) {
      showNotification('Seleziona un file immagine valido (PNG, JPG o WebP)');
      return;
    }

    const uid = authUser.id;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      const img = new Image();
      img.onload = () => {
        const maxW = 700;
        const maxH = 350;
        let targetW = img.naturalWidth || img.width || 400;
        let targetH = img.naturalHeight || img.height || 150;

        if (targetW > maxW || targetH > maxH) {
          const scale = Math.min(maxW / targetW, maxH / targetH);
          targetW = Math.max(1, Math.round(targetW * scale));
          targetH = Math.max(1, Math.round(targetH * scale));
        }

        const renderPng = (w: number, h: number): string | null => {
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) return null;
          ctx.drawImage(img, 0, 0, w, h);
          return canvas.toDataURL('image/png');
        };

        let pngDataUrl = renderPng(targetW, targetH);
        if (!pngDataUrl) {
          showNotification('Impossibile elaborare immagine della firma');
          return;
        }

        let attempts = 0;
        while (pngDataUrl.length > 440000 && attempts < 4 && targetW > 120 && targetH > 60) {
          targetW = Math.max(100, Math.round(targetW * 0.72));
          targetH = Math.max(50, Math.round(targetH * 0.72));
          const resized = renderPng(targetW, targetH);
          if (!resized) break;
          pngDataUrl = resized;
          attempts += 1;
        }

        if (pngDataUrl.length > 450000) {
          showNotification('Immagine troppo grande: usa un file con sfondo più pulito o dimensioni minori');
          return;
        }

        const signatureObj: DoctorSignature = {
          dataUrl: pngDataUrl,
          width: targetW,
          height: targetH,
          fileName: file.name.slice(0, 200) || 'firma.png',
          updatedAt: new Date().toISOString(),
        };
        try {
          localStorage.setItem(`marvelli_doctor_signature_${uid}`, JSON.stringify(signatureObj));
          setDoctorSignature(signatureObj);
          showNotification('Firma autografa salvata con successo');
        } catch {
          showNotification('Impossibile salvare la firma nel browser');
        }
      };
      img.onerror = () => {
        showNotification('Impossibile leggere il file immagine selezionato');
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveSignature = () => {
    if (!authUser || !isMedico) return;
    try {
      localStorage.removeItem(`marvelli_doctor_signature_${authUser.id}`);
      localStorage.removeItem('marvelli_doctor_signature_v1');
    } catch {
      // ignore
    }
    setDoctorSignature(null);
    showNotification('Firma autografa rimossa');
  };

  // --- GESTIONE RUBRICA PAZIENTI ---
  const filteredPatients = patients.filter((p) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      p.fullName.toLowerCase().includes(q) ||
      p.fiscalCode.toLowerCase().includes(q)
    );
  });

  const currentPatient = patients.find((p) => p.id === selectedPatientId) || null;

  const sortedPatientVisits: SavedReport[] = currentPatient?.savedReports
    ? [...currentPatient.savedReports].sort((a, b) => {
        const byDate = (a.visitDate || '').localeCompare(b.visitDate || '');
        if (byDate !== 0) return byDate;
        return (a.savedAt || '').localeCompare(b.savedAt || '');
      })
    : [];

  const inspectedTimelineIndex = timelineSelectedId
    ? sortedPatientVisits.findIndex((r) => r.id === timelineSelectedId)
    : -1;
  const inspectedTimelineReport =
    inspectedTimelineIndex >= 0 ? sortedPatientVisits[inspectedTimelineIndex] : null;

  const handleSelectPatient = (id: string) => {
    setSelectedPatientId(id);
    setActiveReportId('');
    setTimelineSelectedId('');
    setShowHistoryModal(false);
    const found = patients.find((p) => p.id === id);
    if (found) {
      setPatientName(found.fullName);
      setPatientFiscalCode(found.fiscalCode);
      setPatientBirthDate(toItalianSlashDate(found.birthDate));
      setPatientEmail(found.email || '');
      setPatientPhone(found.phone || '');
      setPatientClinicalNotes(found.notes || '');
      setSearchQuery('');
      setIsSearchOpen(false);
      showNotification(`Paziente "${found.fullName}" caricato`);
    }
  };

  const handleBirthDateInput = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 8);
    let formatted = digits;
    if (digits.length > 4) {
      formatted = `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
    } else if (digits.length > 2) {
      formatted = `${digits.slice(0, 2)}/${digits.slice(2)}`;
    }
    setPatientBirthDate(formatted);
  };

  const handleVisitDateInput = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 8);
    let formatted = digits;
    if (digits.length > 4) {
      formatted = `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
    } else if (digits.length > 2) {
      formatted = `${digits.slice(0, 2)}/${digits.slice(2)}`;
    }
    setVisitDate(formatted);
  };

  const handleNewPatient = () => {
    setSelectedPatientId('');
    setActiveReportId('');
    setTimelineSelectedId('');
    setShowHistoryModal(false);
    setPatientName('');
    setPatientFiscalCode('');
    setPatientBirthDate('');
    setPatientEmail('');
    setPatientPhone('');
    setPatientClinicalNotes('');
    setSearchQuery('');
    setIsSearchOpen(false);
    showNotification('Campi anagrafici pronti per un nuovo paziente');
  };

  const handleSavePatientToBook = async () => {
    if (!authUser) return;
    const trimmedName = patientName.trim().slice(0, 120);
    if (!trimmedName) {
      showNotification('Inserisci almeno il Nome e Cognome del paziente');
      return;
    }

    const safeFiscal = patientFiscalCode.trim().toUpperCase().slice(0, 16);
    const safeBirth = patientBirthDate.slice(0, 10);
    const safeEmail = patientEmail.trim().slice(0, 160);
    const safePhone = patientPhone.trim().slice(0, 30);
    const trimmedNotes = patientClinicalNotes.trim().slice(0, 2000);
    const { first_name, last_name } = splitFullName(trimmedName);

    if (selectedPatientId) {
      const { data, error } = await supabase
        .from('patients')
        .update({
          first_name,
          last_name,
          tax_code: safeFiscal || null,
          email: safeEmail || null,
          phone: safePhone || null,
        })
        .eq('id', selectedPatientId)
        .select('*')
        .single();

      if (error || !data) {
        console.warn('Supabase patient update error:', error?.code, error?.message);
        showNotification(
          formatSupabaseWriteError(error, 'Errore durante l’aggiornamento del paziente'),
          6500
        );
        return;
      }

      const row = data as Record<string, unknown>;
      const savedId = String(row.id || selectedPatientId);
      savePatientMeta(savedId, safeBirth, trimmedNotes);
      const updatedPatient = mapSupabasePatientRow(row, {
        birthDate: safeBirth,
        notes: trimmedNotes,
      });
      setPatientDocs((prev) =>
        prev
          .map((p) => (p.id === savedId ? updatedPatient : p))
          .sort((a, b) => a.fullName.localeCompare(b.fullName, 'it'))
      );
      showNotification(`Dati di "${trimmedName}" aggiornati in rubrica`);
    } else {
      const { data, error } = await supabase
        .from('patients')
        .insert({
          first_name,
          last_name,
          tax_code: safeFiscal || null,
          email: safeEmail || null,
          phone: safePhone || null,
        })
        .select('*')
        .single();

      if (error || !data) {
        console.warn('Supabase patient insert error:', error?.code, error?.message);
        showNotification(
          formatSupabaseWriteError(error, 'Errore durante il salvataggio del paziente'),
          6500
        );
        return;
      }

      const row = data as Record<string, unknown>;
      const savedId = String(row.id || '');
      savePatientMeta(savedId, safeBirth, trimmedNotes);
      const createdPatient = mapSupabasePatientRow(row, {
        birthDate: safeBirth,
        notes: trimmedNotes,
      });
      setPatientDocs((prev) =>
        [...prev, createdPatient].sort((a, b) => a.fullName.localeCompare(b.fullName, 'it'))
      );
      setSelectedPatientId(savedId);
      showNotification(`"${trimmedName}" salvato con successo nella rubrica`);
    }
  };

  const handleSaveReportToPatient = async () => {
    if (!authUser || !isMedico) {
      showNotification('Solo il medico può salvare o modificare referti');
      return;
    }
    const trimmedName = patientName.trim().slice(0, 120);
    if (!trimmedName) {
      showNotification('Inserisci almeno Nome e Cognome del paziente prima di salvare il referto');
      return;
    }
    if (!reportText.trim()) {
      showNotification('Inserisci o detta il testo del referto prima di salvarlo');
      return;
    }

    const safeFiscal = patientFiscalCode.trim().toUpperCase().slice(0, 16);
    const safeBirth = patientBirthDate.slice(0, 10);
    const safeEmail = patientEmail.trim().slice(0, 160);
    const safePhone = patientPhone.trim().slice(0, 30);
    const trimmedNotes = patientClinicalNotes.trim().slice(0, 2000);
    const safeVisitDate = toIsoDateString(visitDate);
    const safeText = reportText.slice(0, 20000);
    const { first_name, last_name } = splitFullName(trimmedName);
    const templateMetaJson = JSON.stringify({
      visitDate: safeVisitDate,
      clinicalNotes: trimmedNotes,
    });

    let targetPatientId = selectedPatientId;

    if (targetPatientId) {
      const { data: updatedPatient, error: updErr } = await supabase
        .from('patients')
        .update({
          first_name,
          last_name,
          tax_code: safeFiscal || null,
          email: safeEmail || null,
          phone: safePhone || null,
        })
        .eq('id', targetPatientId)
        .select('*')
        .single();

      if (updErr || !updatedPatient) {
        console.warn('Supabase report patient update error:', updErr?.code, updErr?.message);
        showNotification(
          formatSupabaseWriteError(updErr, 'Errore durante l’aggiornamento del paziente'),
          6500
        );
        return;
      }
      const row = updatedPatient as Record<string, unknown>;
      const savedId = String(row.id || targetPatientId);
      savePatientMeta(savedId, safeBirth, trimmedNotes);
      const mappedUpdated = mapSupabasePatientRow(row, {
        birthDate: safeBirth,
        notes: trimmedNotes,
      });
      setPatientDocs((prev) =>
        prev
          .map((p) => (p.id === savedId ? mappedUpdated : p))
          .sort((a, b) => a.fullName.localeCompare(b.fullName, 'it'))
      );
    } else {
      const { data: insertedPatient, error: insErr } = await supabase
        .from('patients')
        .insert({
          first_name,
          last_name,
          tax_code: safeFiscal || null,
          email: safeEmail || null,
          phone: safePhone || null,
        })
        .select('*')
        .single();

      if (insErr || !insertedPatient) {
        console.warn('Supabase report patient insert error:', insErr?.code, insErr?.message);
        showNotification(
          formatSupabaseWriteError(insErr, 'Errore durante la creazione del paziente'),
          6500
        );
        return;
      }
      const row = insertedPatient as Record<string, unknown>;
      targetPatientId = String(row.id || '');
      savePatientMeta(targetPatientId, safeBirth, trimmedNotes);
      const createdPatient = mapSupabasePatientRow(row, {
        birthDate: safeBirth,
        notes: trimmedNotes,
      });
      setPatientDocs((prev) =>
        [...prev, createdPatient].sort((a, b) => a.fullName.localeCompare(b.fullName, 'it'))
      );
      setSelectedPatientId(targetPatientId);
    }

    const existingReport = Boolean(
      activeReportId &&
        (reportsByPatient[targetPatientId] || []).some((r) => r.id === activeReportId)
    );

    if (existingReport) {
      const { data: updatedRep, error: repErr } = await supabase
        .from('reports')
        .update({
          content: safeText,
          template_used: templateMetaJson,
        })
        .eq('id', activeReportId)
        .select('*')
        .single();

      if (repErr || !updatedRep) {
        showNotification(
          formatSupabaseWriteError(repErr, 'Errore durante l’aggiornamento del referto'),
          6500
        );
        return;
      }

      const meta = parseReportMeta(updatedRep as SupabaseReportRow);
      const savedEntry: SavedReport = {
        id: updatedRep.id,
        visitDate: meta.visitDate,
        text: updatedRep.content || '',
        clinicalNotes: meta.clinicalNotes,
        savedAt: updatedRep.created_at || new Date().toISOString(),
      };
      setReportsByPatient((prev) => ({
        ...prev,
        [targetPatientId]: (prev[targetPatientId] || []).map((r) =>
          r.id === savedEntry.id ? savedEntry : r
        ),
      }));
      setActiveReportId(savedEntry.id);
      showNotification(`Referto aggiornato nella scheda di "${trimmedName}"`);
    } else {
      const { data: insertedRep, error: repErr } = await supabase
        .from('reports')
        .insert({
          patient_id: targetPatientId,
          content: safeText,
          template_used: templateMetaJson,
        })
        .select('*')
        .single();

      if (repErr || !insertedRep) {
        showNotification(
          formatSupabaseWriteError(repErr, 'Errore durante il salvataggio del referto'),
          6500
        );
        return;
      }

      const meta = parseReportMeta(insertedRep as SupabaseReportRow);
      const savedEntry: SavedReport = {
        id: insertedRep.id,
        visitDate: meta.visitDate,
        text: insertedRep.content || '',
        clinicalNotes: meta.clinicalNotes,
        savedAt: insertedRep.created_at || new Date().toISOString(),
      };
      setReportsByPatient((prev) => ({
        ...prev,
        [targetPatientId]: [...(prev[targetPatientId] || []), savedEntry],
      }));
      setActiveReportId(savedEntry.id);
      showNotification(`Referto salvato e associato a "${trimmedName}"`);
    }
  };

  const handleLoadSavedReport = (report: SavedReport) => {
    if (!isMedico) return;
    setReportText(report.text);
    setVisitDate(toItalianSlashDate(report.visitDate));
    if (report.clinicalNotes !== undefined) {
      setPatientClinicalNotes(report.clinicalNotes);
    }
    setActiveReportId(report.id);
    setShowHistoryModal(false);
    showNotification(`Referto del ${formatItalianDate(report.visitDate)} caricato`);
  };

  const handleStartEditDirectoryPatient = (patient: Patient) => {
    setDirEditName(patient.fullName);
    setDirEditFiscalCode(patient.fiscalCode);
    setDirEditBirthDate(toItalianSlashDate(patient.birthDate));
    setDirEditEmail(patient.email || '');
    setDirEditPhone(patient.phone || '');
    setDirEditNotes(patient.notes || '');
    setIsEditingDirectoryPatient(true);
  };

  const handleDirBirthDateInput = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 8);
    let formatted = digits;
    if (digits.length > 4) {
      formatted = `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
    } else if (digits.length > 2) {
      formatted = `${digits.slice(0, 2)}/${digits.slice(2)}`;
    }
    setDirEditBirthDate(formatted);
  };

  const handleSaveDirectoryPatient = async (patientId: string) => {
    if (!authUser) return;
    const trimmedName = dirEditName.trim().slice(0, 120);
    if (!trimmedName) {
      showNotification('Inserisci almeno il Nome e Cognome del paziente');
      return;
    }

    const safeFiscal = dirEditFiscalCode.trim().toUpperCase().slice(0, 16);
    const safeBirth = dirEditBirthDate.slice(0, 10);
    const safeEmail = dirEditEmail.trim().slice(0, 160);
    const safePhone = dirEditPhone.trim().slice(0, 30);
    const trimmedNotes = dirEditNotes.trim().slice(0, 2000);
    const { first_name, last_name } = splitFullName(trimmedName);

    const { data, error } = await supabase
      .from('patients')
      .update({
        first_name,
        last_name,
        tax_code: safeFiscal || null,
        email: safeEmail || null,
        phone: safePhone || null,
      })
      .eq('id', patientId)
      .select('*')
      .single();

    if (error || !data) {
      console.warn('Supabase directory patient update error:', error?.code, error?.message);
      showNotification(
        formatSupabaseWriteError(error, 'Errore durante l’aggiornamento del paziente'),
        6500
      );
      return;
    }

    const row = data as Record<string, unknown>;
    const savedId = String(row.id || patientId);
    savePatientMeta(savedId, safeBirth, trimmedNotes);
    const updatedDirPatient = mapSupabasePatientRow(row, {
      birthDate: safeBirth,
      notes: trimmedNotes,
    });
    setPatientDocs((prev) =>
      prev
        .map((p) => (p.id === savedId ? updatedDirPatient : p))
        .sort((a, b) => a.fullName.localeCompare(b.fullName, 'it'))
    );

    if (selectedPatientId === patientId) {
      setPatientName(trimmedName);
      setPatientFiscalCode(safeFiscal);
      setPatientBirthDate(safeBirth);
      setPatientEmail(safeEmail);
      setPatientPhone(safePhone);
      setPatientClinicalNotes(trimmedNotes);
    }

    setIsEditingDirectoryPatient(false);
    showNotification(`Scheda di "${trimmedName}" aggiornata`);
  };

  const handleDeleteSavedReport = async (reportId: string, patientIdOverride?: string) => {
    const targetPatientId = patientIdOverride || selectedPatientId;
    if (!targetPatientId || !authUser || !isMedico) return;

    const { error } = await supabase.from('reports').delete().eq('id', reportId);
    if (error) {
      showNotification('Errore durante l’eliminazione del referto');
      return;
    }

    setReportsByPatient((prev) => ({
      ...prev,
      [targetPatientId]: (prev[targetPatientId] || []).filter((r) => r.id !== reportId),
    }));
    if (activeReportId === reportId) {
      setActiveReportId('');
    }
    if (timelineSelectedId === reportId) {
      setTimelineSelectedId('');
    }
    if (directoryReportId === reportId) {
      setDirectoryReportId('');
      setIsDirectoryReportOpen(false);
    }
    if (confirmDirReportDeleteId === reportId) {
      setConfirmDirReportDeleteId('');
    }
    showNotification('Referto rimosso dallo storico del paziente');
  };

  const handleRequestDeleteDirectoryReport = async (reportId: string, patientId: string) => {
    if (confirmDirReportDeleteId !== reportId) {
      setConfirmDirReportDeleteId(reportId);
      window.setTimeout(() => {
        setConfirmDirReportDeleteId((prev) => (prev === reportId ? '' : prev));
      }, 4000);
      return;
    }
    setConfirmDirReportDeleteId('');
    await handleDeleteSavedReport(reportId, patientId);
  };

  const deletePatientAndReports = async (targetPatientId: string) => {
    if (!authUser) return;
    const p = patients.find((item) => item.id === targetPatientId);
    if (!p) return;

    if (isMedico) {
      const { data: photoRows } = await supabase
        .from('patient_photos')
        .select('file_path')
        .eq('patient_id', targetPatientId);
      const pathsToRemove = (Array.isArray(photoRows) ? photoRows : [])
        .map((r) => normalizePatientPhotoStoragePath(String((r as { file_path?: string }).file_path || '')))
        .filter(Boolean);
      if (pathsToRemove.length > 0) {
        await supabase.storage.from(PATIENT_PHOTOS_BUCKET).remove(pathsToRemove);
      }
    }

    const { error } = await supabase.from('patients').delete().eq('id', targetPatientId);
    if (error) {
      console.warn('Supabase patient delete error:', error.code, error.message);
      showNotification(
        formatSupabaseWriteError(error, 'Errore durante l’eliminazione del paziente'),
        6500
      );
      return;
    }

    removePatientMeta(targetPatientId);
    setPatientDocs((prev) => prev.filter((item) => item.id !== targetPatientId));
    setReportsByPatient((prev) => {
      const next = { ...prev };
      delete next[targetPatientId];
      return next;
    });
    setPhotosByPatient((prev) => {
      const next = { ...prev };
      delete next[targetPatientId];
      return next;
    });
    if (selectedPatientId === targetPatientId) {
      handleNewPatient();
    }
    if (directoryPatientId === targetPatientId) {
      setDirectoryPatientId('');
      setDirectoryReportId('');
      setLightboxPhotoId('');
      setShowPhotoUploadModal(false);
    }
    showNotification(`"${p.fullName}" rimosso dalla rubrica`);
  };

  const handleDeletePatient = async () => {
    if (!authUser) return;
    if (!selectedPatientId) {
      showNotification('Seleziona un paziente da eliminare');
      return;
    }

    if (confirmAction !== 'delete') {
      setConfirmAction('delete');
      setTimeout(() => {
        setConfirmAction((prev) => (prev === 'delete' ? null : prev));
      }, 4000);
      return;
    }

    setConfirmAction(null);
    await deletePatientAndReports(selectedPatientId);
  };

  const handleDeleteDirectoryPatient = async (targetPatientId: string) => {
    if (confirmDirectoryDeleteId !== targetPatientId) {
      setConfirmDirectoryDeleteId(targetPatientId);
      setTimeout(() => {
        setConfirmDirectoryDeleteId((prev) => (prev === targetPatientId ? '' : prev));
      }, 4000);
      return;
    }
    setConfirmDirectoryDeleteId('');
    await deletePatientAndReports(targetPatientId);
  };

  // --- GESTIONE TESTO REFERTO ---
  const handleClearReport = () => {
    if (reportText.trim().length === 0) return;
    if (confirmAction !== 'clear') {
      setConfirmAction('clear');
      setTimeout(() => {
        setConfirmAction((prev) => (prev === 'clear' ? null : prev));
      }, 4000);
      return;
    }
    setConfirmAction(null);
    setActiveReportId('');
    setReportText('');
    setRewriteError(null);
    showNotification('Area referto svuotata');
  };

  // --- RISCRITTURA ASSISTITA REFERTO (Solo Medico, OpenRouter) ---
  const handleRewriteReport = async () => {
    if (!isMedico || isRewritingReport) return;

    const draftText = reportText.trim();
    if (!draftText) {
      showNotification('Inserisci o detta il testo del referto prima di riscriverlo');
      return;
    }

    setRewriteError(null);

    const apiKey = (
      import.meta.env.VITE_OPENROUTER_API_KEY ||
      process.env.OPENROUTER_API_KEY ||
      ''
    ).trim();

    if (!apiKey) {
      setRewriteError(
        'Chiave API OpenRouter mancante: configura OPENROUTER_API_KEY (o VITE_OPENROUTER_API_KEY) nelle variabili d’ambiente per utilizzare "Riscrivi meglio".'
      );
      return;
    }

    const systemPrompt =
      "Sei un esperto assistente medico dermatologico con esperienza decennale. Riscrivi la bozza di referto in un UNICO paragrafo continuo in italiano clinico chiaro e scorrevole, mantenendo rigorosamente solo i dati presenti nel testo originale senza aggiungere o inventare nulla. NON inserire titoli, intestazioni o etichette (niente 'Referto Dermatologico', 'Oggetto', 'Esame obiettivo', 'Conclusione', 'Indicazioni' o simili), NON usare elenchi puntati, NON andare a capo e NON usare formattazione markdown come asterischi (**). Restituisci solo il singolo paragrafo di testo piano.";

    const requestRewrite = async (model: string) => {
      return fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: draftText },
          ],
        }),
      });
    };

    setIsRewritingReport(true);
    try {
      let response = await requestRewrite('openrouter/free');

      if (!response.ok) {
        response = await requestRewrite('google/gemma-3-27b-it:free');
      }

      const payload = (await response.json().catch(() => null)) as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string };
      } | null;

      if (!response.ok) {
        const apiErrMsg = payload?.error?.message;
        if (response.status === 401 || response.status === 403) {
          setRewriteError('Chiave API OpenRouter non valida o non autorizzata.');
        } else if (response.status === 429 || response.status === 503) {
          setRewriteError(
            'Servizio di riscrittura temporaneamente occupato. Riprova tra qualche istante.'
          );
        } else {
          setRewriteError(
            apiErrMsg
              ? `Errore durante la riscrittura del referto: ${apiErrMsg}`
              : `Errore durante la riscrittura del referto (HTTP ${response.status}).`
          );
        }
        return;
      }

      const rewrittenText = (payload?.choices?.[0]?.message?.content || '').trim();
      if (!rewrittenText) {
        setRewriteError(
          'La risposta ricevuta non contiene testo valido. Riprova tra qualche istante.'
        );
        return;
      }

      setReportText(rewrittenText);
      showNotification('Referto riscritto: rivedi il testo prima di salvare');
    } catch {
      setRewriteError(
        'Impossibile contattare il servizio di riscrittura. Verifica la connessione e riprova.'
      );
    } finally {
      setIsRewritingReport(false);
    }
  };

  // --- MODELLI (TEMPLATE) REFERTO DERMATOLOGICO ---
  const allReportTemplates: ReportTemplate[] = [
    ...DEFAULT_REPORT_TEMPLATES,
    ...customReportTemplates,
  ];

  const persistCustomReportTemplates = (next: ReportTemplate[]) => {
    setCustomReportTemplates(next);
    if (authUser) {
      try {
        localStorage.setItem(`marvelli_report_templates_${authUser.id}`, JSON.stringify(next));
      } catch {
        // ignore
      }
    }
  };

  const handleSelectReportTemplate = (tpl: ReportTemplate) => {
    setIsTemplatesMenuOpen(false);
    if (!reportText.trim()) {
      setReportText(tpl.content);
      if (rewriteError) setRewriteError(null);
      showNotification(`Modello "${tpl.title}" inserito`);
      return;
    }
    setPendingTemplateApply(tpl);
  };

  const handleApplyPendingTemplate = (mode: 'replace' | 'append') => {
    if (!pendingTemplateApply) return;
    if (mode === 'replace') {
      setReportText(pendingTemplateApply.content);
      showNotification(`Modello "${pendingTemplateApply.title}" inserito`);
    } else {
      setReportText((prev) => `${prev.trimEnd()}\n\n${pendingTemplateApply.content}`);
      showNotification(`Modello "${pendingTemplateApply.title}" accodato`);
    }
    if (rewriteError) setRewriteError(null);
    setPendingTemplateApply(null);
  };

  const handleOpenTemplatesManager = () => {
    setIsTemplatesMenuOpen(false);
    setEditingTemplateId('');
    setTemplateTitleInput('');
    setTemplateContentInput('');
    setTemplateFormError(null);
    setShowTemplatesManagerModal(true);
  };

  const handleSaveCustomTemplate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isMedico) return;
    const title = templateTitleInput.trim().slice(0, 80);
    const content = templateContentInput.trim().slice(0, 8000);
    if (!title) {
      setTemplateFormError('Inserisci un titolo per il modello.');
      return;
    }
    if (!content) {
      setTemplateFormError('Inserisci il testo o lo schema del modello.');
      return;
    }

    if (editingTemplateId) {
      const next = customReportTemplates.map((t) =>
        t.id === editingTemplateId ? { ...t, title, content } : t
      );
      persistCustomReportTemplates(next);
      showNotification(`Modello "${title}" aggiornato`);
    } else {
      const next: ReportTemplate[] = [
        ...customReportTemplates,
        { id: `tpl-${Date.now()}`, title, content },
      ];
      persistCustomReportTemplates(next);
      showNotification(`Modello "${title}" salvato`);
    }

    setEditingTemplateId('');
    setTemplateTitleInput('');
    setTemplateContentInput('');
    setTemplateFormError(null);
  };

  const handleStartEditCustomTemplate = (tpl: ReportTemplate) => {
    setEditingTemplateId(tpl.id);
    setTemplateTitleInput(tpl.title);
    setTemplateContentInput(tpl.content);
    setTemplateFormError(null);
  };

  const handleDeleteCustomTemplate = (templateId: string) => {
    if (!isMedico) return;
    const next = customReportTemplates.filter((t) => t.id !== templateId);
    persistCustomReportTemplates(next);
    if (editingTemplateId === templateId) {
      setEditingTemplateId('');
      setTemplateTitleInput('');
      setTemplateContentInput('');
      setTemplateFormError(null);
    }
    showNotification('Modello personalizzato eliminato');
  };

  // --- VADEMECUM DERMATOLOGICO (Supabase vademecum_entries) ---
  const isTherapySearchActive = vademecumTherapySearch.trim().length > 0;

  const filteredVademecumEntries = useMemo(() => {
    const condQ = vademecumConditionSearch.trim().toLowerCase();
    const therQ = vademecumTherapySearch.trim().toLowerCase();
    return vademecumEntries.filter((entry) => {
      const condition = (entry.condition || '').toLowerCase();
      const therapy = (entry.therapy || '').toLowerCase();
      if (condQ && !condition.includes(condQ)) return false;
      if (therQ && !therapy.includes(therQ)) return false;
      return true;
    });
  }, [vademecumEntries, vademecumConditionSearch, vademecumTherapySearch]);

  const activeVademecumEntry = useMemo(() => {
    if (filteredVademecumEntries.length === 0) return null;
    return (
      filteredVademecumEntries.find((entry) => entry.id === selectedVademecumId) ||
      filteredVademecumEntries[0]
    );
  }, [filteredVademecumEntries, selectedVademecumId]);

  const linkedTherapyEntries = useMemo(() => {
    if (!activeVademecumEntry || !isTherapySearchActive) return [];
    const normalizedTherapy = (activeVademecumEntry.therapy || '').trim().toLowerCase();
    if (!normalizedTherapy) return [];
    return vademecumEntries.filter(
      (entry) =>
        entry.id !== activeVademecumEntry.id &&
        (entry.therapy || '').trim().toLowerCase() === normalizedTherapy
    );
  }, [activeVademecumEntry, isTherapySearchActive, vademecumEntries]);

  const handleCopyVademecumTherapy = async (entry: SupabaseVademecumRow) => {
    const textToCopy = entry.therapy || '';
    if (!textToCopy) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(textToCopy);
      } else {
        const tempTextarea = document.createElement('textarea');
        tempTextarea.value = textToCopy;
        tempTextarea.style.position = 'fixed';
        tempTextarea.style.opacity = '0';
        document.body.appendChild(tempTextarea);
        tempTextarea.focus();
        tempTextarea.select();
        document.execCommand('copy');
        document.body.removeChild(tempTextarea);
      }
      setCopiedVademecumId(entry.id);
      window.setTimeout(() => {
        setCopiedVademecumId((prev) => (prev === entry.id ? '' : prev));
      }, 2000);
    } catch {
      showNotification('Impossibile copiare negli appunti su questo browser');
    }
  };

  const handleOpenNewVademecumModal = () => {
    setEditingVademecumId('');
    setVademecumConditionInput('');
    setVademecumTherapyInput('');
    setVademecumNotesInput('');
    setVademecumFormError(null);
    setShowVademecumModal(true);
  };

  const handleOpenEditVademecumModal = (entry: SupabaseVademecumRow) => {
    setEditingVademecumId(entry.id);
    setVademecumConditionInput(entry.condition || '');
    setVademecumTherapyInput(entry.therapy || '');
    setVademecumNotesInput(entry.notes || '');
    setVademecumFormError(null);
    setShowVademecumModal(true);
  };

  const handleSaveVademecumEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authUser || !isMedico || vademecumSaving) return;

    const condition = vademecumConditionInput.trim().slice(0, 200);
    const therapy = vademecumTherapyInput.trim().slice(0, 5000);
    const notes = vademecumNotesInput.trim().slice(0, 2000);

    if (!condition) {
      setVademecumFormError('Inserisci la patologia o casistica.');
      return;
    }

    setVademecumSaving(true);
    setVademecumFormError(null);

    try {
      if (editingVademecumId) {
        const { data, error } = await supabase
          .from('vademecum_entries')
          .update({
            condition,
            therapy,
            notes: notes || null,
          })
          .eq('id', editingVademecumId)
          .select('id, condition, therapy, notes')
          .single();

        if (error || !data) {
          setVademecumFormError(
            formatSupabaseWriteError(error, 'Errore durante l’aggiornamento della scheda')
          );
          return;
        }

        const updated: SupabaseVademecumRow = {
          id: String(data.id || editingVademecumId),
          condition: String(data.condition || condition),
          therapy: String(data.therapy || therapy),
          notes: data.notes != null ? String(data.notes) : null,
        };
        setVademecumEntries((prev) =>
          prev
            .map((item) => (item.id === updated.id ? updated : item))
            .sort((a, b) => a.condition.localeCompare(b.condition, 'it'))
        );
        setSelectedVademecumId(updated.id);
        showNotification(`Scheda "${updated.condition}" aggiornata`);
      } else {
        const { data, error } = await supabase
          .from('vademecum_entries')
          .insert({
            condition,
            therapy,
            notes: notes || null,
          })
          .select('id, condition, therapy, notes')
          .single();

        if (error || !data) {
          setVademecumFormError(
            formatSupabaseWriteError(error, 'Errore durante il salvataggio della scheda')
          );
          return;
        }

        const created: SupabaseVademecumRow = {
          id: String(data.id || ''),
          condition: String(data.condition || condition),
          therapy: String(data.therapy || therapy),
          notes: data.notes != null ? String(data.notes) : null,
        };
        setVademecumEntries((prev) =>
          [...prev, created].sort((a, b) => a.condition.localeCompare(b.condition, 'it'))
        );
        setSelectedVademecumId(created.id);
        showNotification(`Scheda "${created.condition}" aggiunta al Vademecum`);
      }

      setShowVademecumModal(false);
      setEditingVademecumId('');
      setVademecumConditionInput('');
      setVademecumTherapyInput('');
      setVademecumNotesInput('');
      setVademecumFormError(null);
    } finally {
      setVademecumSaving(false);
    }
  };

  const handleDeleteVademecumEntry = async (id: string) => {
    if (!authUser || !isMedico) return;
    if (confirmVademecumDeleteId !== id) {
      setConfirmVademecumDeleteId(id);
      window.setTimeout(() => {
        setConfirmVademecumDeleteId((prev) => (prev === id ? '' : prev));
      }, 3500);
      return;
    }

    const { error } = await supabase.from('vademecum_entries').delete().eq('id', id);
    if (error) {
      showNotification(
        formatSupabaseWriteError(error, 'Errore durante l’eliminazione della scheda'),
        6500
      );
      return;
    }

    setVademecumEntries((prev) => prev.filter((item) => item.id !== id));
    setConfirmVademecumDeleteId('');
    showNotification('Scheda eliminata dal Vademecum');
  };

  // --- ARCHIVIO FOTOGRAFICO PAZIENTI ---
  const handlePhotoDateInput = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 8);
    let formatted = digits;
    if (digits.length > 4) {
      formatted = `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
    } else if (digits.length > 2) {
      formatted = `${digits.slice(0, 2)}/${digits.slice(2)}`;
    }
    setPhotoUploadDate(formatted);
  };

  const handleOpenPhotoUploadModal = () => {
    if (!isMedico || !activeDirPatient) return;
    setPhotoUploadFiles([]);
    setPhotoUploadDate(toItalianSlashDate(new Date().toISOString().split('T')[0]));
    setPhotoUploadBodySite('');
    setPhotoUploadNotes('');
    setPhotoUploadError(null);
    setPhotoUploadProgress('');
    setShowPhotoUploadModal(true);
  };

  const handlePhotoFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files || []);
    e.target.value = '';
    if (selected.length === 0) return;

    const validImages = selected.filter((f) => {
      if (f.type && f.type.startsWith('image/')) return true;
      return /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(f.name);
    });

    if (validImages.length === 0) {
      setPhotoUploadError('Seleziona almeno un file immagine valido (JPG, PNG, WebP).');
      return;
    }

    setPhotoUploadError(
      validImages.length < selected.length
        ? 'Alcuni file non immagine sono stati esclusi.'
        : null
    );
    setPhotoUploadFiles((prev) => [...prev, ...validImages].slice(0, 20));
  };

  const handleUploadPatientPhotos = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authUser || !isMedico || !activeDirPatient) return;

    if (photoUploadFiles.length === 0) {
      setPhotoUploadError('Seleziona almeno una foto da caricare.');
      return;
    }

    const bodySite = photoUploadBodySite.trim().slice(0, 140);
    if (!bodySite) {
      setPhotoUploadError('Indica la sede anatomica (es. Dorso, Spalla dx, Viso).');
      return;
    }

    const isoVisitDate = toIsoDateString(photoUploadDate);
    const trimmedNotes = photoUploadNotes.trim().slice(0, 1000);
    const targetPatientId = activeDirPatient.id;

    setPhotoUploadSaving(true);
    setPhotoUploadError(null);

    const uploadedItems: PatientPhotoItem[] = [];
    const baseTimestamp = Date.now();

    try {
      for (let i = 0; i < photoUploadFiles.length; i += 1) {
        const file = photoUploadFiles[i];
        setPhotoUploadProgress(
          `Compressione e caricamento ${i + 1} di ${photoUploadFiles.length}...`
        );

        const compressedBlob = await compressClinicalImageToJpeg(file, 1600, 0.82);
        const timestamp = baseTimestamp + i;
        const storagePath = `${targetPatientId}/${timestamp}.jpg`;

        const { error: uploadErr } = await supabase.storage
          .from(PATIENT_PHOTOS_BUCKET)
          .upload(storagePath, compressedBlob, {
            contentType: 'image/jpeg',
            cacheControl: '3600',
            upsert: false,
          });

        if (uploadErr) {
          throw new Error(
            uploadErr.message || `Errore caricamento Storage (${file.name}).`
          );
        }

        const { data: insertedRow, error: insertErr } = await supabase
          .from('patient_photos')
          .insert({
            patient_id: targetPatientId,
            file_path: storagePath,
            visit_date: isoVisitDate,
            body_site: bodySite,
            notes: trimmedNotes || null,
          })
          .select('id, patient_id, file_path, visit_date, body_site, notes')
          .single();

        if (insertErr || !insertedRow) {
          await supabase.storage.from(PATIENT_PHOTOS_BUCKET).remove([storagePath]);
          throw new Error(
            formatSupabaseWriteError(insertErr, 'Errore salvataggio metadati foto')
          );
        }

        const { data: signedData } = await supabase.storage
          .from(PATIENT_PHOTOS_BUCKET)
          .createSignedUrl(storagePath, 3600);

        uploadedItems.push({
          ...(insertedRow as SupabasePatientPhotoRow),
          signedUrl: signedData?.signedUrl || null,
        });
      }

      setPhotosByPatient((prev) => {
        const merged = [...uploadedItems, ...(prev[targetPatientId] || [])];
        merged.sort((a, b) => {
          const byDate = (b.visit_date || '').localeCompare(a.visit_date || '');
          if (byDate !== 0) return byDate;
          return (
            extractPhotoTimestampFromPath(b.file_path || '') -
            extractPhotoTimestampFromPath(a.file_path || '')
          );
        });
        return {
          ...prev,
          [targetPatientId]: merged,
        };
      });

      setShowPhotoUploadModal(false);
      setPhotoUploadFiles([]);
      setPhotoUploadBodySite('');
      setPhotoUploadNotes('');
      setPhotoUploadProgress('');
      showNotification(
        uploadedItems.length === 1
          ? 'Foto clinica caricata in Archivio Fotografico'
          : `${uploadedItems.length} foto cliniche caricate in Archivio Fotografico`
      );
    } catch (err) {
      if (uploadedItems.length > 0) {
        setPhotosByPatient((prev) => ({
          ...prev,
          [targetPatientId]: [...uploadedItems, ...(prev[targetPatientId] || [])],
        }));
      }
      setPhotoUploadError(
        err instanceof Error ? err.message : 'Errore durante il caricamento delle foto.'
      );
    } finally {
      setPhotoUploadSaving(false);
      setPhotoUploadProgress('');
    }
  };

  const handleDeletePatientPhoto = async (photo: PatientPhotoItem) => {
    if (!authUser || !isMedico) return;
    if (confirmPhotoDeleteId !== photo.id) {
      setConfirmPhotoDeleteId(photo.id);
      window.setTimeout(() => {
        setConfirmPhotoDeleteId((prev) => (prev === photo.id ? '' : prev));
      }, 4000);
      return;
    }

    setDeletingPhotoId(photo.id);
    const storagePath = normalizePatientPhotoStoragePath(photo.file_path || '');

    if (storagePath) {
      const { error: storageErr } = await supabase.storage
        .from(PATIENT_PHOTOS_BUCKET)
        .remove([storagePath]);

      if (storageErr && !/not\s*found/i.test(storageErr.message || '')) {
        setDeletingPhotoId('');
        showNotification(`Errore eliminazione file Storage: ${storageErr.message}`, 5500);
        return;
      }
    }

    const { error: dbErr } = await supabase
      .from('patient_photos')
      .delete()
      .eq('id', photo.id);

    setDeletingPhotoId('');
    if (dbErr) {
      showNotification(
        formatSupabaseWriteError(dbErr, 'Errore durante l’eliminazione della foto'),
        6500
      );
      return;
    }

    const targetPatientId = photo.patient_id;
    const remaining = (photosByPatient[targetPatientId] || []).filter(
      (item) => item.id !== photo.id
    );
    setPhotosByPatient((prev) => ({
      ...prev,
      [targetPatientId]: remaining,
    }));
    setConfirmPhotoDeleteId('');
    if (lightboxPhotoId === photo.id) {
      setLightboxPhotoId('');
      setLightboxZoomed(false);
    }
    showNotification('Foto eliminata dall’archivio');
  };

  // --- DETTATURA VOCALE ---
  const toggleRecording = () => {
    setSpeechError(null);
    if (!speechSupported || !recognitionRef.current) {
      showNotification('La dettatura vocale non è disponibile in questo browser');
      return;
    }

    if (isRecording) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      setIsRecording(false);
      showNotification('Dettatura vocale interrotta');
    } else {
      try {
        recognitionRef.current.start();
        setIsRecording(true);
        showNotification('Dettatura avviata: parla al microfono...');
      } catch (e) {
        console.warn('Errore avvio recognition:', e);
        // Spesso accade se già in ascolto
        setIsRecording(true);
      }
    }
  };

  // Formatta data in formato italiano leggibile (supporta sia GG/MM/AAAA che AAAA-MM-GG)
  const formatItalianDate = (dateStr: string) => {
    if (!dateStr) return '';
    try {
      const normalized = dateStr.trim().replace(/T.*$/, '');
      if (normalized.includes('/')) {
        const parts = normalized.split('/');
        if (parts.length === 3 && parts[2].length === 4) {
          const d = new Date(parseInt(parts[2], 10), parseInt(parts[1], 10) - 1, parseInt(parts[0], 10));
          if (!isNaN(d.getTime())) {
            return d.toLocaleDateString('it-IT', { day: '2-digit', month: 'long', year: 'numeric' });
          }
        }
        return normalized;
      }
      const parts = normalized.split('-');
      if (parts.length === 3) {
        const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
        if (!isNaN(d.getTime())) {
          return d.toLocaleDateString('it-IT', { day: '2-digit', month: 'long', year: 'numeric' });
        }
      }
      return normalized;
    } catch {
      return dateStr;
    }
  };

  const selectedPatientBirthRaw = (() => {
    const manual = patientBirthDate.trim();
    if (manual) return manual;
    if (!currentPatient) return '';
    const record = currentPatient as unknown as Record<string, unknown>;
    if (typeof record.birth_date === 'string' && record.birth_date.trim()) {
      return record.birth_date.trim();
    }
    if (typeof record.date_of_birth === 'string' && record.date_of_birth.trim()) {
      return record.date_of_birth.trim();
    }
    if (typeof record.birthDate === 'string' && record.birthDate.trim()) {
      return record.birthDate.trim();
    }
    return '';
  })();

  const formattedSelectedBirthDate = selectedPatientBirthRaw
    ? formatItalianDate(selectedPatientBirthRaw)
    : 'Non indicata';

  // --- AZIONI FINALI ---
  // 1. Stampa Immediata (apre la scheda desktop di anteprima stampa tramite window.print)
  const handlePrint = () => {
    let didTriggerBeforePrint = false;
    const onBeforePrint = () => {
      didTriggerBeforePrint = true;
      setPrintBlockedHint(false);
    };

    window.addEventListener('beforeprint', onBeforePrint, { once: true });

    try {
      window.print();
    } catch (err) {
      console.warn('window.print() bloccato dal contesto:', err);
    }

    // Se il browser blocca window.print() (es. iframe con restrizioni), apriamo l'anteprima A4 con istruzioni chiare
    window.setTimeout(() => {
      window.removeEventListener('beforeprint', onBeforePrint);
      if (!didTriggerBeforePrint) {
        setPrintBlockedHint(true);
        setShowPreviewModal(true);
        showNotification('Anteprima A4 pronta: usa Ctrl+P (Cmd+P) o apri in una nuova scheda per stampare');
      }
    }, 350);
  };

  // 2. Generazione PDF con jsPDF
  const getPdfFilename = () => {
    const sanitizedName = (patientName || 'Paziente').trim().replace(/\s+/g, '_');
    const safeDateLabel = (visitDate || '').replace(/\//g, '-');
    return `Referto_Marvelli_${sanitizedName}_${safeDateLabel}.pdf`;
  };

  const generateAndSavePDF = (): string | null => {
    try {
      const doc = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: 'a4',
      });

      const pageWidth = 210;
      const margin = 20;
      const contentWidth = pageWidth - margin * 2;
      let currentY = 22;

      // Intestazione Studio Marvelli
      doc.setFont('times', 'bold');
      doc.setFontSize(18);
      doc.setTextColor(29, 44, 67); // Blu Logo #1D2C43
      doc.text('STUDIO MEDICO MARVELLI', margin, currentY);

      currentY += 6;
      doc.setFont('times', 'normal');
      doc.setFontSize(12);
      doc.setTextColor(174, 146, 96); // Oro Logo #AE9260
      doc.text('Dott. Marco Marvelli', margin, currentY);

      currentY += 5;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(100, 116, 139); // Grigio ardesia
      doc.text('Specialista in Dermatologia e Venereologia  |  Viale Ionio 311, Roma', margin, currentY);

      currentY += 4;
      doc.text('Tel: 06.87182233  |  Codice Fiscale: MRVMRC60H14H501K', margin, currentY);

      // Logo ufficiale Studio Marvelli nell'angolo in alto a destra del PDF
      if (logoDataUrlRef.current) {
        doc.addImage(logoDataUrlRef.current, 'PNG', pageWidth - margin - 20, 14, 20, 20);
      }

      // Linea orizzontale divisoria dorata
      currentY += 5;
      doc.setDrawColor(174, 146, 96);
      doc.setLineWidth(0.6);
      doc.line(margin, currentY, pageWidth - margin, currentY);

      // Box Dati Paziente (+ Note Cliniche opzionali)
      currentY += 8;
      const trimmedNotesPdf = patientClinicalNotes.trim();
      const splitNotesPdf = trimmedNotesPdf
        ? doc.splitTextToSize(`Note Cliniche: ${trimmedNotesPdf}`, contentWidth - 8)
        : [];
      const patientBoxHeight = 24 + (splitNotesPdf.length > 0 ? splitNotesPdf.length * 4.5 + 3 : 0);

      doc.setFillColor(248, 249, 250); // #F8F9FA
      doc.setDrawColor(226, 232, 240); // #E2E8F0
      doc.rect(margin, currentY, contentWidth, patientBoxHeight, 'FD');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.setTextColor(29, 44, 67);
      doc.text('DATI DEL PAZIENTE', margin + 4, currentY + 6);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      const nomePaz = patientName || 'Non specificato';
      const cfPaz = patientFiscalCode ? patientFiscalCode.toUpperCase() : 'Non specificato';
      const nascitaPaz = formattedSelectedBirthDate;
      const dataVis = formatItalianDate(visitDate);

      doc.text(`Paziente: ${nomePaz}`, margin + 4, currentY + 12);
      doc.text(`Cod. Fiscale: ${cfPaz}`, margin + 4, currentY + 18);
      doc.text(`Data Nascita: ${nascitaPaz}`, margin + 95, currentY + 12);
      doc.text(`Data Visita: ${dataVis}`, margin + 95, currentY + 18);

      if (splitNotesPdf.length > 0) {
        doc.setFontSize(9);
        doc.setTextColor(71, 85, 105);
        doc.text(splitNotesPdf, margin + 4, currentY + 24);
      }

      currentY += patientBoxHeight + 8;

      // Titolo Referto
      doc.setFont('times', 'bold');
      doc.setFontSize(13);
      doc.setTextColor(29, 44, 67);
      doc.text('REFERTO CLINICO', margin, currentY);

      currentY += 7;

      // Testo del referto
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      doc.setTextColor(29, 44, 67);

      const splitReport = doc.splitTextToSize(reportText || 'Nessun testo refertato.', contentWidth);
      doc.text(splitReport, margin, currentY);

      // Calcola l'altezza del testo per posizionare timbro e firma
      const textHeight = splitReport.length * 5;
      currentY = Math.max(currentY + textHeight + 15, 235);

      // Box Timbro e Firma classica (richiesta dall'utente: spazio manuale a penna)
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(100, 116, 139);
      doc.text(`Roma, lì ${formatItalianDate(visitDate)}`, margin, currentY + 10);

      const signatureX = pageWidth - margin - 75;
      doc.text('Il Medico Specialista', signatureX, currentY);
      doc.setFont('times', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(29, 44, 67);
      doc.text('Dott. Marco Marvelli', signatureX, currentY + 5);

      if (doctorSignature?.dataUrl) {
        const maxSigW = 55;
        const maxSigH = 18;
        const ratio =
          doctorSignature.width > 0 && doctorSignature.height > 0
            ? doctorSignature.width / doctorSignature.height
            : 3;
        let drawW = maxSigW;
        let drawH = drawW / ratio;
        if (drawH > maxSigH) {
          drawH = maxSigH;
          drawW = drawH * ratio;
        }
        doc.addImage(doctorSignature.dataUrl, 'PNG', signatureX, currentY + 7, drawW, drawH);
      } else {
        // Linea per firma autografa manuale
        doc.setDrawColor(148, 163, 184);
        doc.setLineWidth(0.4);
        doc.line(signatureX, currentY + 22, pageWidth - margin, currentY + 22);

        doc.setFont('helvetica', 'italic');
        doc.setFontSize(8);
        doc.setTextColor(148, 163, 184);
        doc.text('(Timbro e Firma autografa)', signatureX + 15, currentY + 26);
      }

      // Salva PDF
      const filename = getPdfFilename();
      doc.save(filename);
      return filename;
    } catch (err) {
      console.error('Errore generazione PDF:', err);
      showNotification('Errore durante la creazione del PDF');
      return null;
    }
  };

  const handleDownloadPDF = () => {
    const filename = generateAndSavePDF();
    if (filename) {
      showNotification(`PDF "${filename}" generato e scaricato`);
    }
  };

  // 3. Invia alla Segreteria (scarica il PDF e apre Gmail con bozza: solo referto e dati paziente)
  const getSecretaryGmailDraft = () => {
    const filename = getPdfFilename();
    const subjectText = `Referto Visita Dermatologica - ${patientName || 'Paziente'} - ${visitDate}`;
    const notesLine = patientClinicalNotes.trim()
      ? `\nNote Cliniche: ${patientClinicalNotes.trim()}`
      : '';
    const shortBody = `Referto Visita Dermatologica in allegato (${filename}).

DATI PAZIENTE:
Paziente: ${patientName || 'Non indicato'}
Codice Fiscale: ${patientFiscalCode || 'Non indicato'}
Data di Nascita: ${formattedSelectedBirthDate}
Data Visita: ${formatItalianDate(visitDate)}${notesLine}`;

    return `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(secretaryEmail)}&su=${encodeURIComponent(subjectText)}&body=${encodeURIComponent(shortBody)}`;
  };

  const secretaryGmailUrl = getSecretaryGmailDraft();

  const handleSendToSecretary = () => {
    const filename = generateAndSavePDF();
    if (filename) {
      showNotification(`PDF "${filename}" scaricato: allegalo nella bozza Gmail appena aperta`);
    } else {
      showNotification(`Bozza Gmail aperta per ${secretaryEmail}`);
    }
  };

  const openBackupZipModal = (entry: LocalBackupEntry) => {
    setPendingZipBackupEntry(entry);
    setBackupZipPassword('');
    setBackupZipConfirmPassword('');
    setBackupZipError(null);
  };

  const closeBackupZipModal = () => {
    if (backupZipLoading) return;
    setPendingZipBackupEntry(null);
    setBackupZipPassword('');
    setBackupZipConfirmPassword('');
    setBackupZipError(null);
  };

  const handleCreateManualBackup = () => {
    if (!authUser || !isMedico) return;
    const entry = persistLocalBackupEntry(authUser.id, patients);
    openBackupZipModal(entry);
  };

  const handleDeleteLocalBackup = (backupId: string) => {
    if (!authUser || !isMedico) return;
    const uid = authUser.id;
    setLocalBackups((prev) => {
      const next = prev.filter((b) => b.id !== backupId);
      try {
        localStorage.setItem(`marvelli_clinical_backups_${uid}`, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
    showNotification('Backup locale rimosso');
  };

  const handleConfirmEncryptedBackupDownload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingZipBackupEntry || backupZipLoading) return;

    if (backupZipPassword.length < 8) {
      setBackupZipError('La password di protezione deve contenere almeno 8 caratteri.');
      return;
    }

    if (backupZipPassword !== backupZipConfirmPassword) {
      setBackupZipError('Le due password inserite non corrispondono.');
      return;
    }

    setBackupZipLoading(true);
    setBackupZipError(null);

    try {
      const isoDateStamp = getBackupDateStamp(pendingZipBackupEntry.createdAt);
      const italianDateStamp = getBackupItalianDateStamp(pendingZipBackupEntry.createdAt);
      const innerCsvName = `backup_studio_marvelli_${isoDateStamp}.csv`;
      const zipFilename = `${italianDateStamp}_backup_pazienti.zip`;
      const zipBlob = await createEncryptedBackupZipBlob(
        pendingZipBackupEntry.csvContent,
        innerCsvName,
        backupZipPassword
      );
      downloadBlobFile(zipBlob, zipFilename);

      setPendingZipBackupEntry(null);
      setBackupZipPassword('');
      setBackupZipConfirmPassword('');
      setBackupZipError(null);
      showNotification(`Archivio protetto "${zipFilename}" scaricato`);
    } catch {
      setBackupZipError('Errore durante la cifratura dell’archivio ZIP. Riprova.');
    } finally {
      setBackupZipLoading(false);
    }
  };

  // --- ACCOUNT: CAMBIO EMAIL E PASSWORD ---
  const accountEmail = (authUser?.email || '').trim();

  const mapAccountAuthError = (err: unknown): string => {
    const msg = ((err as { message?: string })?.message || '').toLowerCase();
    if (msg.includes('invalid login credentials') || msg.includes('invalid_credentials')) {
      return 'La password attuale inserita non è corretta.';
    }
    if (msg.includes('invalid email')) {
      return 'Inserisci un indirizzo email valido.';
    }
    if (msg.includes('already registered') || msg.includes('already been registered') || msg.includes('email_exists')) {
      return 'Questa email è già utilizzata da un altro account.';
    }
    if (msg.includes('password') && msg.includes('6')) {
      return 'La nuova password deve avere almeno 6 caratteri.';
    }
    if (msg.includes('rate limit') || msg.includes('too many')) {
      return 'Troppi tentativi ravvicinati. Attendi qualche minuto e riprova.';
    }
    return 'Impossibile completare l’operazione. Controlla i dati inseriti e riprova.';
  };

  const handleChangeAccountEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setEmailChangeStatus(null);
    if (!authUser || !authUser.email) return;

    const targetEmail = newAccountEmail.trim();
    if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
      setEmailChangeStatus({ type: 'error', text: 'Inserisci un indirizzo email valido.' });
      return;
    }
    if (targetEmail.toLowerCase() === authUser.email.toLowerCase()) {
      setEmailChangeStatus({
        type: 'error',
        text: 'La nuova email è uguale a quella attuale.',
      });
      return;
    }
    if (!emailConfirmPassword) {
      setEmailChangeStatus({
        type: 'error',
        text: 'Inserisci la password del tuo account per confermare.',
      });
      return;
    }

    setEmailChangeLoading(true);
    try {
      const { error: verifyErr } = await supabase.auth.signInWithPassword({
        email: authUser.email,
        password: emailConfirmPassword,
      });
      if (verifyErr) {
        setEmailChangeStatus({ type: 'error', text: mapAccountAuthError(verifyErr) });
        return;
      }

      const { error: updErr } = await supabase.auth.updateUser({ email: targetEmail });
      if (updErr) {
        setEmailChangeStatus({ type: 'error', text: mapAccountAuthError(updErr) });
        return;
      }

      setNewAccountEmail('');
      setEmailConfirmPassword('');
      setEmailChangeStatus({
        type: 'success',
        text: `Abbiamo inviato un link di conferma a ${targetEmail}. Aprilo per completare il cambio email.`,
      });
      showNotification('Email di conferma inviata al nuovo indirizzo');
    } catch (err) {
      setEmailChangeStatus({ type: 'error', text: mapAccountAuthError(err) });
    } finally {
      setEmailChangeLoading(false);
    }
  };

  const handleChangeAccountPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordChangeStatus(null);
    if (!authUser || !authUser.email) return;

    if (!oldAccountPassword) {
      setPasswordChangeStatus({ type: 'error', text: 'Inserisci la vecchia password.' });
      return;
    }
    if (newAccountPassword.length < 6) {
      setPasswordChangeStatus({
        type: 'error',
        text: 'La nuova password deve contenere almeno 6 caratteri.',
      });
      return;
    }
    if (newAccountPassword !== confirmNewAccountPassword) {
      setPasswordChangeStatus({
        type: 'error',
        text: 'La nuova password e la conferma non coincidono.',
      });
      return;
    }
    if (oldAccountPassword === newAccountPassword) {
      setPasswordChangeStatus({
        type: 'error',
        text: 'La nuova password deve essere diversa da quella attuale.',
      });
      return;
    }

    setPasswordChangeLoading(true);
    try {
      const { error: verifyErr } = await supabase.auth.signInWithPassword({
        email: authUser.email,
        password: oldAccountPassword,
      });
      if (verifyErr) {
        setPasswordChangeStatus({ type: 'error', text: mapAccountAuthError(verifyErr) });
        return;
      }

      const { error: updErr } = await supabase.auth.updateUser({ password: newAccountPassword });
      if (updErr) {
        setPasswordChangeStatus({ type: 'error', text: mapAccountAuthError(updErr) });
        return;
      }

      setOldAccountPassword('');
      setNewAccountPassword('');
      setConfirmNewAccountPassword('');
      setPasswordChangeStatus({
        type: 'success',
        text: 'Password modificata con successo.',
      });
      showNotification('Password account aggiornata');
    } catch (err) {
      setPasswordChangeStatus({ type: 'error', text: mapAccountAuthError(err) });
    } finally {
      setPasswordChangeLoading(false);
    }
  };

  // --- SICUREZZA: GESTIONE PIN (DEFAULT 1122) E BLOCCO SCHERMO ---
  const resetPinRevealState = () => {
    setShowRevealPinForm(false);
    setPinRevealPassword('');
    setPinRevealError(null);
    setRevealedPin(null);
  };

  const resetPinChangeState = () => {
    setIsChangingPin(false);
    setNewPinSettingInput('');
    setPinChangePassword('');
    setPinChangeError(null);
  };

  const handleSavePinSetting = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinChangeError(null);
    if (!authUser || !authUser.email) return;
    if (!pinChangePassword) {
      setPinChangeError('Inserisci la password del tuo account.');
      return;
    }
    const cleanedPin = newPinSettingInput.replace(/\D/g, '');
    if (cleanedPin.length < 4 || cleanedPin.length > 6) {
      setPinChangeError('Il PIN deve contenere da 4 a 6 cifre numeriche.');
      return;
    }

    setPinChangeLoading(true);
    try {
      const { error: verifyErr } = await supabase.auth.signInWithPassword({
        email: authUser.email,
        password: pinChangePassword,
      });
      if (verifyErr) {
        setPinChangeError(mapAccountAuthError(verifyErr));
        return;
      }
      const record = await createPinRecord(cleanedPin, false, authUser.id);
      setPinRecord(record);
      resetPinChangeState();
      resetPinRevealState();
      try {
        localStorage.setItem(`marvelli_pin_record_${authUser.id}`, JSON.stringify(record));
      } catch {
        // ignore
      }
      showNotification('PIN di blocco schermo aggiornato');
    } catch (err) {
      setPinChangeError(mapAccountAuthError(err));
    } finally {
      setPinChangeLoading(false);
    }
  };

  const handleRevealPin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinRevealError(null);
    if (!authUser || !authUser.email || !pinRecord) return;
    if (!pinRevealPassword) {
      setPinRevealError('Inserisci la password del tuo account.');
      return;
    }

    setPinRevealLoading(true);
    try {
      const { error: verifyErr } = await supabase.auth.signInWithPassword({
        email: authUser.email,
        password: pinRevealPassword,
      });
      if (verifyErr) {
        setPinRevealError(mapAccountAuthError(verifyErr));
        return;
      }
      const plainPin = await decryptPinRecord(pinRecord, authUser.id);
      if (!plainPin) {
        setPinRevealError('PIN non recuperabile su questo dispositivo. Usa "Cambia PIN" per impostarne uno nuovo.');
        return;
      }
      setRevealedPin(plainPin);
      setPinRevealPassword('');
    } catch (err) {
      setPinRevealError(mapAccountAuthError(err));
    } finally {
      setPinRevealLoading(false);
    }
  };

  const handleUnlockWithPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authUser || !pinRecord) return;
    const cleaned = pinInput.replace(/\D/g, '');
    if (!cleaned) {
      setPinError('Inserisci il PIN numerico.');
      return;
    }
    const ok = await verifyPinAgainstRecord(cleaned, pinRecord);
    if (!ok) {
      setPinError('PIN non corretto. Riprova.');
      return;
    }
    lastActivityAtRef.current = Date.now();
    setPinInput('');
    setPinError(null);
    setIsScreenLocked(false);
    try {
      localStorage.removeItem(`marvelli_screen_locked_${authUser.id}`);
    } catch {
      // ignore
    }
  };

  const handleSignOut = async () => {
    if (authUser) {
      try {
        localStorage.removeItem(`marvelli_screen_locked_${authUser.id}`);
      } catch {
        // ignore
      }
    }
    await supabase.auth.signOut();
  };

  if (!authReady || (authUser && !roleReady)) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] text-[#1D2C43] flex flex-col items-center justify-center p-4">
        <img
          src="/assets/aistudio/Logo-Photoroom_fe59010a.png"
          alt="Logo Studio Medico Marvelli"
          className="w-16 h-16 object-contain mb-3 animate-pulse"
        />
        <p className="text-sm font-semibold text-[#1D2C43]">Caricamento...</p>
      </div>
    );
  }

  if (authUser && roleError) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] text-[#1D2C43] flex flex-col items-center justify-center p-4">
        <div className="w-full max-w-md bg-white rounded-2xl border border-slate-200 shadow-lg p-6 text-center space-y-4">
          <img
            src="/assets/aistudio/Logo-Photoroom_fe59010a.png"
            alt="Logo Studio Medico Marvelli"
            className="w-14 h-14 object-contain mx-auto"
          />
          <p className="text-sm font-semibold text-[#7F1D2C]">{roleError}</p>
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => setRoleRetryTick((t) => t + 1)}
              className="px-4 py-2 rounded-lg bg-[#1D2C43] hover:bg-[#253A59] text-white text-xs font-bold cursor-pointer"
            >
              Riprova
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="px-4 py-2 rounded-lg bg-slate-100 hover:bg-rose-50 text-[#7F1D2C] border border-[#7F1D2C] text-xs font-semibold cursor-pointer"
            >
              Esci
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!authUser) {
    return <AuthScreen />;
  }

  return (
    <div className="app-shell min-h-screen bg-[#F8F9FA] text-[#1D2C43] flex flex-col">
      {/* ============================================================== */}
      {/* 1. INTESTAZIONE ESSENZIALE (Screen Only)                       */}
      {/* ============================================================== */}
      <header className="no-print bg-white border-b border-slate-200 shadow-xs sticky top-0 z-30">
        <div className="max-w-6xl w-full mx-auto px-4 sm:px-6 py-3.5 flex items-center justify-between gap-3">
          {/* Allineato al bordo sinistro del contenuto dei contenitori sottostanti */}
          <button
            type="button"
            onClick={() => setActiveView('referti')}
            className="flex items-center gap-4 pl-4 text-left cursor-pointer"
          >
            <img
              src="/assets/aistudio/Logo-Photoroom_fe59010a.png"
              alt="Logo Studio Medico Marvelli"
              className="w-13 h-13 object-contain shrink-0 drop-shadow-xs"
            />
            <span className="text-xl sm:text-2xl font-bold tracking-tight text-[#1D2C43] font-serif-clinical">
              Studio Marvelli Suite
            </span>
          </button>

          {/* Menu esteso in alto a destra: Pazienti, Vademecum (Solo Medico), Impostazioni, Esci */}
          <nav aria-label="Menu principale" className="flex items-center flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                setDirectorySearch('');
                setDirectoryPatientId(selectedPatientId || patients[0]?.id || '');
                setDirectoryReportId('');
                setIsDirectoryReportOpen(false);
                setIsEditingDirectoryPatient(false);
                setConfirmDirectoryDeleteId('');
                setShowPatientsModal(true);
              }}
              className="flex items-center gap-2 px-3 sm:px-3.5 py-2 text-xs sm:text-sm font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-2 border-[#AE9260] rounded-lg transition-colors cursor-pointer"
            >
              <Users className="w-4 h-4 text-[#9C8050]" />
              <span>Pazienti</span>
            </button>

            {isMedico && (
              <button
                type="button"
                onClick={() =>
                  setActiveView((prev) => (prev === 'vademecum' ? 'referti' : 'vademecum'))
                }
                className={`flex items-center gap-2 px-3 sm:px-3.5 py-2 text-xs sm:text-sm font-semibold rounded-lg transition-colors cursor-pointer border-2 ${
                  activeView === 'vademecum'
                    ? 'bg-[#1D2C43] text-white border-[#1D2C43]'
                    : 'text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-[#AE9260]'
                }`}
              >
                <BookOpen
                  className={`w-4 h-4 ${
                    activeView === 'vademecum' ? 'text-[#C8AC74]' : 'text-[#9C8050]'
                  }`}
                />
                <span>Vademecum</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowSettingsModal(true)}
              className="flex items-center gap-2 px-3 sm:px-3.5 py-2 text-xs sm:text-sm font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-2 border-[#AE9260] rounded-lg transition-colors cursor-pointer"
            >
              <Settings className="w-4 h-4 text-[#9C8050]" />
              <span>Impostazioni</span>
            </button>

            <button
              type="button"
              onClick={handleSignOut}
              className="flex items-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs sm:text-sm font-semibold text-[#7F1D2C] bg-slate-100 hover:bg-rose-50 border-2 border-[#7F1D2C] rounded-lg transition-colors cursor-pointer"
              title={`Disconnetti (${authUser.email || ''})`}
            >
              <LogOut className="w-4 h-4 text-[#7F1D2C]" />
              <span>Esci</span>
            </button>
          </nav>
        </div>
      </header>

      {/* ============================================================== */}
      {/* CORPO APPLICATIVO PRINCIPALE (Schermo)                         */}
      {/* ============================================================== */}
      <main className="no-print max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 flex-1 flex flex-col gap-6">

        {/* Notifica Operazioni (Toast) */}
        {toastMessage && (
          <div className="bg-[#1D2C43] text-white text-sm px-4 py-2.5 rounded-lg shadow-md flex items-center justify-between animate-fade-in border border-[#AE9260]/50">
            <div className="flex items-center gap-2">
              <Check className="w-4 h-4 text-[#C8AC74]" />
              <span className="font-medium">{toastMessage}</span>
            </div>
            <button 
              onClick={() => setToastMessage(null)}
              className="text-slate-300 hover:text-white ml-4 text-xs font-semibold cursor-pointer"
            >
              Chiudi
            </button>
          </div>
        )}

        {isMedico && activeView === 'vademecum' ? (
          <section className="flex flex-col gap-4">
            {/* Barra superiore: Intestazione + Doppia ricerca affiancata + "+ Nuova scheda" */}
            <div className="bg-white rounded-xl border border-slate-200 p-4 sm:p-5 shadow-xs space-y-3.5">
              <div className="pb-3 border-b border-slate-100 flex items-center justify-between flex-wrap gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-[#F6F1E7] text-[#9C8050] flex items-center justify-center font-bold">
                    <BookOpen className="w-4 h-4" />
                  </div>
                  <h2 className="text-base font-bold text-[#1D2C43] tracking-tight">
                    Vademecum
                  </h2>
                </div>

                <button
                  type="button"
                  onClick={() => setActiveView('referti')}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-lg transition-colors cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5 text-[#9C8050]" />
                  <span>Torna ai Referti</span>
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr_auto] gap-2.5 items-center">
                {/* Campo sinistro: Cerca per patologia */}
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={vademecumConditionSearch}
                    onChange={(e) => setVademecumConditionSearch(e.target.value)}
                    placeholder="Cerca per patologia..."
                    className="w-full bg-slate-50 border border-slate-300 rounded-lg pl-9 pr-8 py-2 text-xs sm:text-sm text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260] focus:bg-white transition-all"
                  />
                  {vademecumConditionSearch && (
                    <button
                      type="button"
                      onClick={() => setVademecumConditionSearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      aria-label="Cancella ricerca patologia"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {/* Campo destro: Cerca per farmaco o terapia */}
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={vademecumTherapySearch}
                    onChange={(e) => setVademecumTherapySearch(e.target.value)}
                    placeholder="Cerca per farmaco o terapia..."
                    className="w-full bg-slate-50 border border-slate-300 rounded-lg pl-9 pr-8 py-2 text-xs sm:text-sm text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260] focus:bg-white transition-all"
                  />
                  {vademecumTherapySearch && (
                    <button
                      type="button"
                      onClick={() => setVademecumTherapySearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      aria-label="Cancella ricerca farmaco o terapia"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={handleOpenNewVademecumModal}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs sm:text-sm font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg transition-colors cursor-pointer shrink-0 shadow-xs"
                >
                  <Plus className="w-4 h-4 text-[#C8AC74]" />
                  <span>Nuova scheda</span>
                </button>
              </div>
            </div>

            {vademecumError && (
              <div className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-xs text-[#7F1D2C] flex items-center gap-2 font-medium">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{vademecumError}</span>
              </div>
            )}

            {/* Corpo centrale a due colonne: Elenco compatto a sinistra + Dettaglio a destra */}
            {vademecumLoading ? (
              <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-[#9C8050]" />
                <span>Caricamento schede del Vademecum...</span>
              </div>
            ) : filteredVademecumEntries.length === 0 ? (
              <div className="bg-white rounded-xl border border-dashed border-slate-300 p-8 text-center text-xs text-slate-500">
                {vademecumEntries.length === 0
                  ? 'Nessuna scheda presente nel Vademecum. Clicca "+ Nuova scheda" per iniziare.'
                  : 'Nessuna voce corrisponde ai criteri di ricerca.'}
              </div>
            ) : (
              <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden grid grid-cols-1 md:grid-cols-[310px_1fr] min-h-[420px]">
                {/* Colonna sinistra: Elenco compatto di righe cliccabili */}
                <div className="border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50/40 flex flex-col">
                  <div className="px-4 py-2.5 border-b border-slate-200/80 text-[11px] font-bold uppercase tracking-wider text-slate-500 flex items-center justify-between">
                    <span>{isTherapySearchActive ? 'Farmaci / Terapie' : 'Patologie'}</span>
                    <span>{filteredVademecumEntries.length}</span>
                  </div>
                  <div className="divide-y divide-slate-100 max-h-[500px] overflow-y-auto">
                    {filteredVademecumEntries.map((entry) => {
                      const isSelected = activeVademecumEntry?.id === entry.id;
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          onClick={() => {
                            setSelectedVademecumId(entry.id);
                            setConfirmVademecumDeleteId('');
                          }}
                          className={`w-full text-left px-4 py-2.5 transition-colors cursor-pointer border-l-3 ${
                            isSelected
                              ? 'bg-[#F6F1E7] border-l-[#AE9260] text-[#1D2C43]'
                              : 'bg-transparent hover:bg-slate-100/80 border-l-transparent text-[#1D2C43]'
                          }`}
                        >
                          {isTherapySearchActive ? (
                            <>
                              <div className="text-xs font-semibold text-[#1D2C43] line-clamp-2 leading-snug">
                                {entry.therapy}
                              </div>
                              <div className="text-[11px] font-medium text-[#9C8050] mt-0.5 truncate">
                                {entry.condition}
                              </div>
                            </>
                          ) : (
                            <div className="text-xs sm:text-[13px] font-semibold text-[#1D2C43] truncate">
                              {entry.condition}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Colonna destra: Pannello dettaglio */}
                <div className="p-5 sm:p-6 flex flex-col justify-between gap-5 bg-white">
                  {activeVademecumEntry ? (
                    <>
                      <div className="space-y-4">
                        <div className="pb-3 border-b border-slate-100">
                          <h3 className="text-lg font-bold text-[#1D2C43] font-serif-clinical leading-snug">
                            {activeVademecumEntry.condition}
                          </h3>
                        </div>

                        <div>
                          <span className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                            Terapia / Farmaci
                          </span>
                          <div className="bg-[#F8F9FA] border border-slate-200 rounded-lg p-3.5 text-sm text-[#1D2C43] leading-relaxed whitespace-pre-wrap">
                            {activeVademecumEntry.therapy && activeVademecumEntry.therapy.trim().length > 0 ? (
                              activeVademecumEntry.therapy
                            ) : (
                              <span className="text-slate-400 italic text-xs">
                                Nessuna terapia indicata
                              </span>
                            )}
                          </div>
                        </div>

                        {activeVademecumEntry.notes && activeVademecumEntry.notes.trim().length > 0 && (
                          <div>
                            <span className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                              Note cliniche
                            </span>
                            <p className="text-xs sm:text-sm text-slate-600 italic border-l-2 border-[#AE9260] pl-3 whitespace-pre-wrap leading-relaxed">
                              {activeVademecumEntry.notes}
                            </p>
                          </div>
                        )}

                        {linkedTherapyEntries.length > 0 && (
                          <div className="pt-1">
                            <span className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                              Altre patologie associate a questa terapia
                            </span>
                            <div className="flex flex-col divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
                              {linkedTherapyEntries.map((rel) => (
                                <button
                                  key={rel.id}
                                  type="button"
                                  onClick={() => setSelectedVademecumId(rel.id)}
                                  className="text-left px-3 py-2 text-xs font-semibold text-[#1D2C43] bg-slate-50 hover:bg-[#F6F1E7] transition-colors cursor-pointer"
                                >
                                  {rel.condition}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="pt-3 border-t border-slate-100 flex items-center justify-between flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={!activeVademecumEntry.therapy || !activeVademecumEntry.therapy.trim()}
                          onClick={() => handleCopyVademecumTherapy(activeVademecumEntry)}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border-2 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                            copiedVademecumId === activeVademecumEntry.id
                              ? 'bg-emerald-50 border-emerald-500 text-emerald-800'
                              : 'text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-[#AE9260]'
                          }`}
                        >
                          {copiedVademecumId === activeVademecumEntry.id ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-emerald-700" />
                              <span>Copiato</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5 text-[#9C8050]" />
                              <span>Copia terapia</span>
                            </>
                          )}
                        </button>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleOpenEditVademecumModal(activeVademecumEntry)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-lg transition-colors cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5 text-[#9C8050]" />
                            <span>Modifica</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleDeleteVademecumEntry(activeVademecumEntry.id)}
                            className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition-colors cursor-pointer ${
                              confirmVademecumDeleteId === activeVademecumEntry.id
                                ? 'bg-[#7F1D2C] hover:bg-[#641521] text-white border-[#7F1D2C]'
                                : 'text-[#7F1D2C] bg-white hover:bg-rose-50 border-[#7F1D2C]/50'
                            }`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>
                              {confirmVademecumDeleteId === activeVademecumEntry.id
                                ? 'Conferma?'
                                : 'Elimina'}
                            </span>
                          </button>
                        </div>
                      </div>
                    </>
                  ) : (
                    <div className="flex-1 flex items-center justify-center text-xs text-slate-400">
                      Seleziona una voce dall&apos;elenco a sinistra per visualizzarne il dettaglio.
                    </div>
                  )}
                </div>
              </div>
            )}

          </section>
        ) : (
          <>
        {/* ------------------------------------------------------------ */}
        {/* SEZIONE 1: RUBRICA PAZIENTI RAPIDA (Local Storage)            */}
        {/* ------------------------------------------------------------ */}
        <section className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs">
          <div className="pb-4 mb-4 border-b border-slate-100 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-[#F6F1E7] text-[#9C8050] flex items-center justify-center font-bold">
                <Users className="w-4 h-4" />
              </div>
              <h2 className="text-base font-bold text-[#1D2C43] tracking-tight">
                Crea/Seleziona Paziente
              </h2>
            </div>

            {selectedPatientId && (
              <button
                type="button"
                onClick={handleNewPatient}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#8E7346] bg-[#F6F1E7]/70 hover:bg-[#EFE6D5] border border-[#DFD0B2] rounded-lg transition-colors cursor-pointer"
              >
                <UserPlus className="w-3.5 h-3.5 text-[#9C8050]" />
                <span>Nuovo Paziente</span>
              </button>
            )}
          </div>

          {/* Barra di Ricerca Paziente Salvato in Rubrica */}
          <div className="mb-4 relative" ref={searchBoxRef}>
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onFocus={() => {
                  if (searchQuery.trim().length > 0) {
                    setIsSearchOpen(true);
                  }
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  setSearchQuery(val);
                  setIsSearchOpen(val.trim().length > 0);
                }}
                placeholder="Cerca paziente per nome, cognome o codice fiscale..."
                className="w-full bg-slate-50 border border-slate-300 rounded-lg pl-10 pr-10 py-2.5 text-sm font-medium text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setIsSearchOpen(false);
                  }}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                  aria-label="Cancella ricerca"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {isSearchOpen && searchQuery.trim().length > 0 && (
              <div className="absolute left-0 right-0 mt-1.5 bg-white border border-slate-200 rounded-xl shadow-lg max-h-64 overflow-y-auto z-20 divide-y divide-slate-100">
                {filteredPatients.length > 0 ? (
                  filteredPatients.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => handleSelectPatient(p.id)}
                      className={`w-full text-left px-4 py-2.5 text-sm flex items-center justify-between hover:bg-[#F6F1E7]/60 transition-colors cursor-pointer ${
                        selectedPatientId === p.id ? 'bg-[#F6F1E7]/80 font-bold text-[#1D2C43]' : 'text-slate-700'
                      }`}
                    >
                      <span className="font-semibold text-[#1D2C43]">{p.fullName}</span>
                      <span className="text-xs font-mono text-slate-500 flex items-center gap-2">
                        {isMedico && p.savedReports && p.savedReports.length > 0 && (
                          <span className="font-sans text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md">
                            {p.savedReports.length} {p.savedReports.length === 1 ? 'referto' : 'referti'}
                          </span>
                        )}
                        <span>{p.fiscalCode || 'Nessun CF'}</span>
                      </span>
                    </button>
                  ))
                ) : (
                  <div className="px-4 py-3 text-sm text-slate-500">
                    Nessun paziente trovato in rubrica.
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Campi Anagrafici (tutti su una riga su desktop) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1.5fr_1.3fr_0.9fr_1.4fr_1fr_0.95fr] gap-2.5">
            {/* Nome e Cognome */}
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1 whitespace-nowrap">
                Nome e Cognome *
              </label>
              <input
                type="text"
                value={patientName}
                onChange={(e) => setPatientName(e.target.value)}
                placeholder="Es: Mario Rossi"
                className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-xs text-[#1D2C43] font-semibold focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
              />
            </div>

            {/* Codice Fiscale */}
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1 whitespace-nowrap">
                Codice Fiscale
              </label>
              <input
                type="text"
                value={patientFiscalCode}
                onChange={(e) => setPatientFiscalCode(e.target.value.toUpperCase())}
                placeholder="Es: RSSMRA65C15H501Z"
                maxLength={16}
                className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-xs font-mono text-[#1D2C43] uppercase focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
              />
            </div>

            {/* Data di Nascita */}
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1 whitespace-nowrap">
                Data di Nascita
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={patientBirthDate}
                onChange={(e) => handleBirthDateInput(e.target.value)}
                placeholder="GG/MM/AAAA"
                maxLength={10}
                className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-xs font-mono text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
              />
            </div>

            {/* Email (facoltativo) */}
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1 whitespace-nowrap">
                Email
              </label>
              <input
                type="email"
                value={patientEmail}
                onChange={(e) => setPatientEmail(e.target.value)}
                maxLength={160}
                className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-xs text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
              />
            </div>

            {/* Telefono (facoltativo) */}
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1 whitespace-nowrap">
                Telefono
              </label>
              <input
                type="tel"
                inputMode="numeric"
                value={patientPhone}
                onChange={(e) => setPatientPhone(e.target.value.replace(/[^\d+\s]/g, ''))}
                maxLength={30}
                className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2 text-xs font-mono text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
              />
            </div>

            {/* Data della Visita */}
            <div>
              <label className="flex items-center gap-1 text-[11px] font-bold text-slate-700 mb-1 whitespace-nowrap">
                <Calendar className="w-3 h-3 text-[#9C8050] shrink-0" />
                <span>Data Visita *</span>
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={visitDate}
                onChange={(e) => handleVisitDateInput(e.target.value)}
                placeholder="GG/MM/AAAA"
                maxLength={10}
                className="w-full bg-[#F6F1E7]/70 border border-[#DFD0B2] rounded-lg px-2.5 py-2 text-xs font-mono font-semibold text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
              />
            </div>
          </div>

          {/* Note (Opzionale) */}
          <div className="mt-4">
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Note
            </label>
            <textarea
              value={patientClinicalNotes}
              onChange={(e) => setPatientClinicalNotes(e.target.value)}
              rows={2}
              className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260] resize-y"
            />
          </div>

          {/* Pulsanti Rapidi Rubrica sotto i campi anagrafici */}
          <div className="mt-4 pt-4 border-t border-slate-100 flex items-center flex-wrap gap-2">
            <button
              type="button"
              onClick={handleSavePatientToBook}
              className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-2 border-[#AE9260] rounded-lg transition-colors cursor-pointer"
              title={selectedPatientId ? 'Salva modifiche ai dati del paziente' : 'Salva questo paziente nella rubrica'}
            >
              <Save className="w-3.5 h-3.5 text-[#1D2C43]" />
              <span>{selectedPatientId ? 'Salva' : 'Salva in Rubrica'}</span>
            </button>
            {selectedPatientId && (
              <>
                <button
                  type="button"
                  onClick={handleDeletePatient}
                  className={`flex items-center gap-1 px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer border-2 ${
                    confirmAction === 'delete'
                      ? 'bg-[#7F1D2C] hover:bg-[#641521] text-white border-[#7F1D2C]'
                      : 'text-[#7F1D2C] bg-slate-100 hover:bg-slate-200 border-[#7F1D2C]'
                  }`}
                  title="Elimina paziente selezionato dalla rubrica"
                >
                  <Trash2 className={`w-3.5 h-3.5 ${confirmAction === 'delete' ? 'text-white' : 'text-[#7F1D2C]'}`} />
                  <span>
                    {confirmAction === 'delete' ? 'Conferma Elimina?' : 'Elimina'}
                  </span>
                </button>
                {isMedico && (
                  <button
                    type="button"
                    onClick={() => {
                      if (sortedPatientVisits.length > 0 && !timelineSelectedId) {
                        setTimelineSelectedId(sortedPatientVisits[sortedPatientVisits.length - 1].id);
                      }
                      setShowHistoryModal(true);
                    }}
                    className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-2 border-[#1D2C43] rounded-lg transition-colors cursor-pointer"
                    title="Visualizza lo storico visite del paziente"
                  >
                    <Clock className="w-3.5 h-3.5 text-[#1D2C43]" />
                    <span>Vedi Storico Visite</span>
                  </button>
                )}
              </>
            )}
          </div>
        </section>

        {/* ------------------------------------------------------------ */}
        {/* SEZIONE 2: REDAZIONE REFERTO & DETTATURA VOCALE (Solo Medico) */}
        {/* ------------------------------------------------------------ */}
        {isMedico && (
          <section className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs flex flex-col gap-4">
            <div className="pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-[#F6F1E7] text-[#9C8050] flex items-center justify-center font-bold">
                  <FileText className="w-4 h-4" />
                </div>
                <h2 className="text-base font-bold text-[#1D2C43] tracking-tight">
                  Crea Referto
                </h2>
              </div>
            </div>

            {/* Pulsante Dettatura Vocale a sinistra + Svuota accanto */}
            <div className="flex flex-wrap items-center justify-start gap-3">
              <button
                type="button"
                onClick={toggleRecording}
                className={`w-full sm:w-auto px-6 py-3 rounded-xl font-bold text-sm flex items-center justify-center gap-2 transition-all cursor-pointer shadow-sm ${
                  isRecording
                    ? 'bg-rose-600 hover:bg-rose-700 text-white ring-4 ring-rose-100'
                    : 'bg-[#1D2C43] hover:bg-[#253A59] text-white active:scale-98'
                }`}
              >
                {isRecording ? (
                  <>
                    <MicOff className="w-5 h-5" />
                    <span>Interrompi Dettatura</span>
                  </>
                ) : (
                  <>
                    <Mic className="w-5 h-5" />
                    <span>Avvia Dettatura Vocale</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleClearReport}
                className={`flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold rounded-xl transition-colors cursor-pointer border ${
                  confirmAction === 'clear'
                    ? 'bg-rose-600 text-white border-rose-700 font-bold'
                    : 'text-slate-600 hover:text-[#1D2C43] bg-slate-50 hover:bg-slate-100 border-slate-300'
                }`}
                title="Cancella tutto il testo"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{confirmAction === 'clear' ? 'Conferma Svuota?' : 'Svuota'}</span>
              </button>

              {/* Selettore Modelli (Template) Referto */}
              <div className="relative" ref={templatesMenuRef}>
                <button
                  type="button"
                  onClick={() => setIsTemplatesMenuOpen((prev) => !prev)}
                  className="flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold rounded-xl transition-colors cursor-pointer border text-[#1D2C43] bg-slate-50 hover:bg-slate-100 border-slate-300"
                  title="Inserisci un modello di referto dermatologico"
                >
                  <List className="w-3.5 h-3.5 text-[#9C8050]" />
                  <span>Modelli</span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-slate-500 transition-transform ${
                      isTemplatesMenuOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {isTemplatesMenuOpen && (
                  <div className="absolute left-0 mt-1.5 w-72 bg-white border border-slate-200 rounded-xl shadow-lg z-30 overflow-hidden divide-y divide-slate-100">
                    <div className="max-h-64 overflow-y-auto divide-y divide-slate-100">
                      {allReportTemplates.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() => handleSelectReportTemplate(tpl)}
                          className="w-full text-left px-3.5 py-2.5 hover:bg-[#F6F1E7]/70 transition-colors cursor-pointer flex items-center justify-between gap-2"
                        >
                          <span className="text-xs font-semibold text-[#1D2C43] truncate">
                            {tpl.title}
                          </span>
                          {!tpl.isDefault && (
                            <span className="shrink-0 text-[10px] font-semibold text-[#9C8050] bg-[#F6F1E7] border border-[#DFD0B2] px-1.5 py-0.5 rounded">
                              Personale
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={handleOpenTemplatesManager}
                      className="w-full text-left px-3.5 py-2.5 bg-slate-50 hover:bg-[#F6F1E7] text-xs font-bold text-[#1D2C43] flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Settings className="w-3.5 h-3.5 text-[#9C8050]" />
                      <span>Gestisci modelli...</span>
                    </button>
                  </div>
                )}
              </div>

              {speechError && (
                <p className="text-xs text-rose-600 font-semibold flex items-center gap-1">
                  <AlertCircle className="w-3.5 h-3.5" />
                  <span>{speechError}</span>
                </p>
              )}
            </div>

            {/* Area di Testo Ampia con Tipografia Formale */}
            <div className="relative">
              <textarea
                value={reportText}
                onChange={(e) => {
                  setReportText(e.target.value);
                  if (rewriteError) setRewriteError(null);
                }}
                placeholder="Inserisci o detta qui il testo della visita dermatologica..."
                rows={14}
                className="w-full bg-white border border-slate-300 rounded-xl p-4 text-[15px] sm:text-[16px] leading-relaxed text-[#1D2C43] font-normal focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260] shadow-2xs resize-y"
              />
            </div>

            {/* Barra azioni sotto il riquadro testo: Salva Referto, Riscrivi meglio, Anteprima Foglio */}
            <div className="flex items-center flex-wrap gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleSaveReportToPatient}
                className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-2 border-[#AE9260] rounded-lg transition-colors cursor-pointer"
                title="Salva il referto associandolo al paziente in rubrica"
              >
                <BookmarkCheck className="w-4 h-4 text-[#1D2C43]" />
                <span>{activeReportId ? 'Aggiorna Referto' : 'Salva Referto'}</span>
              </button>

              <button
                type="button"
                onClick={handleRewriteReport}
                disabled={isRewritingReport}
                className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-2 border-[#1D2C43] rounded-lg transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                title="Riscrivi e riordina la bozza del referto"
              >
                {isRewritingReport ? (
                  <Loader2 className="w-4 h-4 text-[#9C8050] animate-spin" />
                ) : (
                  <Sparkles className="w-4 h-4 text-[#9C8050]" />
                )}
                <span>{isRewritingReport ? 'Riscrittura in corso...' : 'Riscrivi meglio'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setPrintBlockedHint(false);
                  setShowPreviewModal(true);
                }}
                className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#1D2C43] hover:bg-[#253A59] border-2 border-[#1D2C43] rounded-lg transition-colors cursor-pointer"
                title="Mostra come apparirà il foglio stampato"
              >
                <Eye className="w-4 h-4 text-white" />
                <span>Anteprima Foglio</span>
              </button>
            </div>

            {rewriteError && (
              <div
                role="alert"
                className="rounded-lg bg-rose-50 border border-rose-200 px-3.5 py-2.5 text-xs text-[#7F1D2C] flex items-start justify-between gap-2.5"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#7F1D2C]" />
                  <span className="font-medium">{rewriteError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setRewriteError(null)}
                  className="text-[#7F1D2C] hover:opacity-75 cursor-pointer shrink-0"
                  aria-label="Chiudi avviso"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </section>
        )}
          </>
        )}

      </main>

      {/* ============================================================== */}
      {/* 3A. MODALE CREA / MODIFICA SCHEDA VADEMECUM (Solo Medico)      */}
      {/* ============================================================== */}
      {isMedico && showVademecumModal && (
        <div className="no-print fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
            <div className="px-6 py-4 bg-[#1D2C43] text-white flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <BookOpen className="w-5 h-5 text-[#C8AC74]" />
                <h3 className="text-base font-bold font-serif-clinical">
                  {editingVademecumId ? 'Modifica scheda Vademecum' : 'Nuova scheda Vademecum'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!vademecumSaving) setShowVademecumModal(false);
                }}
                disabled={vademecumSaving}
                className="px-3 py-1.5 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 text-xs font-semibold cursor-pointer disabled:opacity-60"
              >
                Chiudi
              </button>
            </div>

            <form onSubmit={handleSaveVademecumEntry} className="p-6 space-y-4">
              <div>
                <label
                  htmlFor="vademecum-condition"
                  className="block text-xs font-bold text-slate-700 mb-1"
                >
                  Patologia / Casistica *
                </label>
                <input
                  id="vademecum-condition"
                  type="text"
                  required
                  maxLength={200}
                  value={vademecumConditionInput}
                  onChange={(e) => {
                    setVademecumConditionInput(e.target.value);
                    if (vademecumFormError) setVademecumFormError(null);
                  }}
                  placeholder="Es: Dermatite atopica adulto"
                  className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm font-semibold text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                />
              </div>

              <div>
                <label
                  htmlFor="vademecum-therapy"
                  className="block text-xs font-bold text-slate-700 mb-1"
                >
                  Terapia / Farmaci
                </label>
                <textarea
                  id="vademecum-therapy"
                  rows={4}
                  maxLength={5000}
                  value={vademecumTherapyInput}
                  onChange={(e) => {
                    setVademecumTherapyInput(e.target.value);
                    if (vademecumFormError) setVademecumFormError(null);
                  }}
                  placeholder="Inserisci posologia, farmaci e durata..."
                  className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260] resize-y"
                />
              </div>

              <div>
                <label
                  htmlFor="vademecum-notes"
                  className="block text-xs font-bold text-slate-700 mb-1"
                >
                  Note
                </label>
                <textarea
                  id="vademecum-notes"
                  rows={2}
                  maxLength={2000}
                  value={vademecumNotesInput}
                  onChange={(e) => {
                    setVademecumNotesInput(e.target.value);
                    if (vademecumFormError) setVademecumFormError(null);
                  }}
                  placeholder="Controindicazioni, follow-up o accorgimenti..."
                  className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-xs text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260] resize-y"
                />
              </div>

              {vademecumFormError && (
                <p className="text-xs rounded-lg px-3 py-2 border bg-rose-50 border-rose-200 text-[#7F1D2C] font-medium">
                  {vademecumFormError}
                </p>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowVademecumModal(false)}
                  disabled={vademecumSaving}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer disabled:opacity-60"
                >
                  Annulla
                </button>
                <button
                  type="submit"
                  disabled={vademecumSaving}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg transition-colors cursor-pointer disabled:opacity-60"
                >
                  <Save className="w-3.5 h-3.5 text-[#C8AC74]" />
                  <span>
                    {vademecumSaving
                      ? 'Salvataggio...'
                      : editingVademecumId
                        ? 'Salva Modifiche'
                        : 'Salva Scheda'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 3B. CONFERMA SOSTITUZIONE / ACCODAMENTO MODELLO (Solo Medico)  */}
      {/* ============================================================== */}
      {isMedico && pendingTemplateApply && (
        <div className="no-print fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
            <div className="px-5 py-4 bg-[#1D2C43] text-white flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <List className="w-4 h-4 text-[#C8AC74]" />
                <h3 className="text-sm font-bold font-serif-clinical">
                  Applica Modello: {pendingTemplateApply.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPendingTemplateApply(null)}
                className="px-2.5 py-1 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 text-xs font-semibold cursor-pointer"
              >
                Chiudi
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-xs text-[#1D2C43] leading-relaxed">
                Nel riquadro del referto è già presente del testo. Sostituire il testo attuale o accodarlo in fondo?
              </p>
              <div className="flex items-center justify-end flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setPendingTemplateApply(null)}
                  className="px-3.5 py-2 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                >
                  Annulla
                </button>
                <button
                  type="button"
                  onClick={() => handleApplyPendingTemplate('append')}
                  className="px-3.5 py-2 text-xs font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border-2 border-[#AE9260] rounded-lg cursor-pointer"
                >
                  Accoda in fondo
                </button>
                <button
                  type="button"
                  onClick={() => handleApplyPendingTemplate('replace')}
                  className="px-3.5 py-2 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] border-2 border-[#1D2C43] rounded-lg cursor-pointer"
                >
                  Sostituisci testo
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 3C. MODALE GESTIONE MODELLI REFERTO (Solo Medico)              */}
      {/* ============================================================== */}
      {isMedico && showTemplatesManagerModal && (
        <div className="no-print fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
            <div className="px-6 py-4 bg-[#1D2C43] text-white flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5">
                <List className="w-5 h-5 text-[#C8AC74]" />
                <h3 className="text-base font-bold font-serif-clinical">
                  Gestisci Modelli Referto
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowTemplatesManagerModal(false)}
                className="px-3 py-1.5 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 text-xs font-semibold cursor-pointer"
              >
                Chiudi
              </button>
            </div>

            <div className="p-6 space-y-5 overflow-y-auto flex-1">
              {/* Form Crea / Modifica Modello Personalizzato */}
              <form
                onSubmit={handleSaveCustomTemplate}
                className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3"
              >
                <h4 className="text-xs font-bold text-[#1D2C43] uppercase tracking-wider">
                  {editingTemplateId ? 'Modifica modello personalizzato' : 'Nuovo modello personalizzato'}
                </h4>

                <div>
                  <label
                    htmlFor="template-title-input"
                    className="block text-[11px] font-semibold text-slate-600 mb-1"
                  >
                    Titolo modello *
                  </label>
                  <input
                    id="template-title-input"
                    type="text"
                    value={templateTitleInput}
                    onChange={(e) => {
                      setTemplateTitleInput(e.target.value);
                      if (templateFormError) setTemplateFormError(null);
                    }}
                    maxLength={80}
                    placeholder="Es: Controllo Acne / Terapia Topica"
                    className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs font-semibold text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="template-content-input"
                    className="block text-[11px] font-semibold text-slate-600 mb-1"
                  >
                    Testo / schema del modello *
                  </label>
                  <textarea
                    id="template-content-input"
                    rows={5}
                    value={templateContentInput}
                    onChange={(e) => {
                      setTemplateContentInput(e.target.value);
                      if (templateFormError) setTemplateFormError(null);
                    }}
                    maxLength={8000}
                    placeholder={'Anamnesi:\n\nEsame Obiettivo:\n\nTerapia:'}
                    className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260] resize-y"
                  />
                </div>

                {templateFormError && (
                  <p className="text-xs text-[#7F1D2C] font-medium">{templateFormError}</p>
                )}

                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5 text-[#C8AC74]" />
                    <span>{editingTemplateId ? 'Salva Modifiche' : 'Salva Modello'}</span>
                  </button>
                  {editingTemplateId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingTemplateId('');
                        setTemplateTitleInput('');
                        setTemplateContentInput('');
                        setTemplateFormError(null);
                      }}
                      className="px-3.5 py-2 text-xs font-semibold text-slate-600 bg-slate-200/70 hover:bg-slate-200 rounded-lg cursor-pointer"
                    >
                      Annulla modifica
                    </button>
                  )}
                </div>
              </form>

              {/* Elenco Modelli Personalizzati */}
              <div className="space-y-2.5">
                <h4 className="text-xs font-bold text-[#1D2C43] uppercase tracking-wider">
                  I tuoi modelli personalizzati ({customReportTemplates.length})
                </h4>

                {customReportTemplates.length === 0 ? (
                  <div className="bg-slate-50 border border-dashed border-slate-300 rounded-lg p-4 text-xs text-slate-500 text-center">
                    Nessun modello personalizzato creato. I 2 modelli preimpostati restano sempre disponibili nel menu &quot;Modelli&quot;.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {customReportTemplates.map((tpl) => (
                      <div
                        key={tpl.id}
                        className="bg-white border border-slate-200 rounded-lg px-3.5 py-3 flex items-start justify-between gap-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-bold text-[#1D2C43] truncate">
                            {tpl.title}
                          </div>
                          <p className="text-[11px] text-slate-500 mt-1 line-clamp-2 whitespace-pre-wrap">
                            {tpl.content}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleStartEditCustomTemplate(tpl)}
                            className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-[#1D2C43] border border-slate-300 cursor-pointer"
                            title="Modifica modello"
                            aria-label="Modifica modello"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteCustomTemplate(tpl.id)}
                            className="p-1.5 rounded-lg bg-white hover:bg-rose-50 text-[#7F1D2C] border border-[#7F1D2C]/50 cursor-pointer"
                            title="Elimina modello"
                            aria-label="Elimina modello"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 4. ANTEPRIMA MODALE DEL FOGLIO A4 (Screen Only Modal)          */}
      {/* ============================================================== */}
      {isMedico && showPreviewModal && (
        <div className="no-print fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
            {/* Header Modale */}
            <div className="px-6 py-4 bg-[#1D2C43] text-white flex items-center justify-between gap-3 flex-wrap shrink-0">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-[#C8AC74]" />
                <h3 className="text-base font-bold font-serif-clinical">
                  Anteprima
                </h3>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleDownloadPDF}
                  className="px-3 py-1.5 rounded-lg bg-[#7F1D2C] hover:bg-[#641521] text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  <span>Scarica PDF</span>
                </button>
                <button
                  type="button"
                  onClick={handlePrint}
                  className="px-3 py-1.5 rounded-lg bg-[#A48858] hover:bg-[#8E7346] text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Stampa Ora</span>
                </button>
                <a
                  href={secretaryGmailUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={handleSendToSecretary}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-[#1D2C43] text-xs font-bold flex items-center gap-1.5 cursor-pointer no-underline"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Invia alla Segreteria</span>
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setShowPreviewModal(false);
                    setPrintBlockedHint(false);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 text-xs font-semibold cursor-pointer"
                >
                  Chiudi
                </button>
              </div>
            </div>

            {printBlockedHint && (
              <div className="px-6 py-3 bg-[#F6F1E7] border-b border-[#DFD0B2] text-xs text-[#1D2C43] flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-[#9C8050] shrink-0 mt-0.5" />
                <div>
                  <strong>Nota per l&apos;anteprima integrata:</strong> il riquadro corrente potrebbe limitare la finestra automatica di stampa del browser. Per aprire subito la scheda desktop di anteprima stampa premi <strong>Ctrl + P</strong> (su Mac <strong>Cmd + P</strong>) oppure usa <strong>Scarica PDF</strong>.
                </div>
              </div>
            )}

            {/* Foglio A4 Renderizzato su pagina bianca continua fino alla firma */}
            <div className="flex-1 min-h-0 overflow-y-auto bg-slate-200/80 p-4 sm:p-8">
              <div className="mx-auto bg-white w-full max-w-2xl min-h-[250mm] p-8 sm:p-12 shadow-lg rounded-sm border border-slate-300 text-[#1D2C43] flex flex-col justify-between">
                <div>
                  {/* Intestazione */}
                  <div className="flex items-start justify-between border-b-2 border-[#AE9260] pb-4 mb-6">
                    <div>
                      <h1 className="text-2xl font-bold font-serif-clinical text-[#1D2C43] tracking-tight">
                        STUDIO MEDICO MARVELLI
                      </h1>
                      <p className="text-sm font-semibold text-[#9C8050]">
                        Dott. Marco Marvelli
                      </p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Specialista in Dermatologia e Venereologia
                      </p>
                      <p className="text-xs text-slate-500">
                        Viale Ionio 311, Roma · Tel: 06.87182233
                      </p>
                    </div>
                    <img
                      src="/assets/aistudio/Logo-Photoroom_fe59010a.png"
                      alt="Logo Studio Medico Marvelli"
                      className="w-14 h-14 object-contain shrink-0"
                    />
                  </div>

                  {/* Box Paziente */}
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs mb-6 grid grid-cols-2 gap-2">
                    <div><strong className="text-slate-700">Paziente:</strong> {patientName || 'Non indicato'}</div>
                    <div><strong className="text-slate-700">Data Visita:</strong> {formatItalianDate(visitDate)}</div>
                    <div><strong className="text-slate-700">Codice Fiscale:</strong> {patientFiscalCode || 'Non indicato'}</div>
                    <div><strong className="text-slate-700">Data Nascita:</strong> {formattedSelectedBirthDate}</div>
                    {patientClinicalNotes.trim() && (
                      <div className="col-span-2 pt-1.5 mt-1 border-t border-slate-200">
                        <strong className="text-slate-700">Note Cliniche:</strong> {patientClinicalNotes.trim()}
                      </div>
                    )}
                  </div>

                  {/* Titolo Referto */}
                  <h4 className="text-sm font-bold uppercase tracking-wide text-center text-[#1D2C43] border-b border-slate-200 pb-2 mb-4">
                    REFERTO CLINICO
                  </h4>

                  {/* Testo Referto */}
                  <div className="text-xs sm:text-sm text-[#1D2C43] leading-relaxed whitespace-pre-wrap mb-10">
                    {reportText}
                  </div>
                </div>

                {/* Data e Firma */}
                <div className="flex justify-between items-end pt-6 border-t border-slate-200 text-xs mt-auto bg-white">
                  <div>
                    <p className="text-slate-500">Roma, lì {formatItalianDate(visitDate)}</p>
                  </div>
                  <div className="text-right flex flex-col items-end">
                    <p className="font-semibold text-[#1D2C43]">Dott. Marco Marvelli</p>
                    {doctorSignature ? (
                      <img
                        src={doctorSignature.dataUrl}
                        alt="Firma autografa Dott. Marco Marvelli"
                        className="mt-2 max-h-14 max-w-[190px] object-contain mix-blend-multiply"
                      />
                    ) : (
                      <div className="w-48 border-b border-slate-400 mt-10 mb-1"></div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 4B. MODALE IMPOSTAZIONI (Firma Autografa & Backup Locale)      */}
      {/* ============================================================== */}
      {showSettingsModal && (
        <div className="no-print fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
            {/* Header Modale Impostazioni */}
            <div className="px-6 py-4 bg-[#1D2C43] text-white flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5">
                <Settings className="w-5 h-5 text-[#C8AC74]" />
                <h3 className="text-base font-bold font-serif-clinical">
                  Impostazioni
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  resetPinRevealState();
                  resetPinChangeState();
                  setShowSettingsModal(false);
                }}
                className="px-3 py-1.5 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 text-xs font-semibold cursor-pointer"
              >
                Chiudi
              </button>
            </div>

            {/* Corpo Modale Impostazioni */}
            <div className="p-6 space-y-5 overflow-y-auto flex-1">
              {/* Prima Sezione: Account (Cambio Email & Password) */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 sm:p-5 space-y-4">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-lg bg-[#F6F1E7] text-[#9C8050] flex items-center justify-center">
                      <ShieldCheck className="w-4 h-4" />
                    </div>
                    <div>
                      <h4 className="text-sm font-bold text-[#1D2C43]">
                        Account
                      </h4>
                      <p className="text-[11px] text-slate-500">
                        Email attuale: <strong className="text-[#1D2C43]">{accountEmail || 'Non disponibile'}</strong>
                      </p>
                    </div>
                  </div>
                </div>

                <div className="space-y-3">
                  {/* Dropdown Cambia Email */}
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <button
                      type="button"
                      onClick={() => {
                        setShowEmailDropdown((prev) => !prev);
                        if (!showEmailDropdown && emailChangeStatus) setEmailChangeStatus(null);
                      }}
                      className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-[#1D2C43] bg-white hover:bg-slate-50 transition-colors cursor-pointer"
                    >
                      <span>Cambia Email</span>
                      <ChevronDown className={`w-4 h-4 text-slate-500 transition-transform ${showEmailDropdown ? 'rotate-180' : ''}`} />
                    </button>

                    {showEmailDropdown && (
                      <form
                        onSubmit={handleChangeAccountEmail}
                        className="p-4 border-t border-slate-100 flex flex-col gap-3 bg-slate-50/50"
                      >
                        <div>
                          <label htmlFor="settings-new-email" className="block text-[11px] font-semibold text-slate-600 mb-1">
                            Nuova email
                          </label>
                          <input
                            id="settings-new-email"
                            type="email"
                            required
                            value={newAccountEmail}
                            onChange={(e) => {
                              setNewAccountEmail(e.target.value);
                              if (emailChangeStatus) setEmailChangeStatus(null);
                            }}
                            placeholder="nuova@email.it"
                            className="w-full bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                          />
                        </div>
                        <div>
                          <label htmlFor="settings-email-password" className="block text-[11px] font-semibold text-slate-600 mb-1">
                            Password account *
                          </label>
                          <input
                            id="settings-email-password"
                            type="password"
                            required
                            value={emailConfirmPassword}
                            onChange={(e) => {
                              setEmailConfirmPassword(e.target.value);
                              if (emailChangeStatus) setEmailChangeStatus(null);
                            }}
                            placeholder="Inserisci la tua password"
                            className="w-full bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                          />
                        </div>

                        {emailChangeStatus && (
                          <p
                            className={`text-[11px] rounded-lg px-2.5 py-2 border ${
                              emailChangeStatus.type === 'success'
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-rose-50 border-rose-200 text-[#7F1D2C]'
                            }`}
                          >
                            {emailChangeStatus.text}
                          </p>
                        )}

                        <button
                          type="submit"
                          disabled={emailChangeLoading}
                          className="w-full py-2 px-3 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg transition-colors cursor-pointer disabled:opacity-60"
                        >
                          {emailChangeLoading ? 'Invio in corso...' : 'Aggiorna Email'}
                        </button>
                      </form>
                    )}
                  </div>

                  {/* Dropdown Cambia Password */}
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <button
                      type="button"
                      onClick={() => {
                        setShowPasswordDropdown((prev) => !prev);
                        if (!showPasswordDropdown && passwordChangeStatus) setPasswordChangeStatus(null);
                      }}
                      className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-[#1D2C43] bg-white hover:bg-slate-50 transition-colors cursor-pointer"
                    >
                      <span>Cambia Password</span>
                      <ChevronDown className={`w-4 h-4 text-slate-500 transition-transform ${showPasswordDropdown ? 'rotate-180' : ''}`} />
                    </button>

                    {showPasswordDropdown && (
                      <form
                        onSubmit={handleChangeAccountPassword}
                        className="p-4 border-t border-slate-100 flex flex-col gap-3 bg-slate-50/50"
                      >
                        <div>
                          <label htmlFor="settings-old-password" className="block text-[11px] font-semibold text-slate-600 mb-1">
                            Vecchia password *
                          </label>
                          <input
                            id="settings-old-password"
                            type="password"
                            required
                            value={oldAccountPassword}
                            onChange={(e) => {
                              setOldAccountPassword(e.target.value);
                              if (passwordChangeStatus) setPasswordChangeStatus(null);
                            }}
                            placeholder="Password attuale"
                            className="w-full bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                          />
                        </div>
                        <div>
                          <label htmlFor="settings-new-password" className="block text-[11px] font-semibold text-slate-600 mb-1">
                            Nuova password *
                          </label>
                          <input
                            id="settings-new-password"
                            type="password"
                            required
                            minLength={6}
                            value={newAccountPassword}
                            onChange={(e) => {
                              setNewAccountPassword(e.target.value);
                              if (passwordChangeStatus) setPasswordChangeStatus(null);
                            }}
                            placeholder="Almeno 6 caratteri"
                            className="w-full bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                          />
                        </div>
                        <div>
                          <label htmlFor="settings-confirm-password" className="block text-[11px] font-semibold text-slate-600 mb-1">
                            Conferma nuova password *
                          </label>
                          <input
                            id="settings-confirm-password"
                            type="password"
                            required
                            minLength={6}
                            value={confirmNewAccountPassword}
                            onChange={(e) => {
                              setConfirmNewAccountPassword(e.target.value);
                              if (passwordChangeStatus) setPasswordChangeStatus(null);
                            }}
                            placeholder="Ripeti nuova password"
                            className="w-full bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                          />
                        </div>

                        {passwordChangeStatus && (
                          <p
                            className={`text-[11px] rounded-lg px-2.5 py-2 border ${
                              passwordChangeStatus.type === 'success'
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-rose-50 border-rose-200 text-[#7F1D2C]'
                            }`}
                          >
                            {passwordChangeStatus.text}
                          </p>
                        )}

                        <button
                          type="submit"
                          disabled={passwordChangeLoading}
                          className="w-full py-2 px-3 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg transition-colors cursor-pointer disabled:opacity-60"
                        >
                          {passwordChangeLoading ? 'Salvataggio...' : 'Aggiorna Password'}
                        </button>
                      </form>
                    )}
                  </div>
                </div>
              </div>

              {isMedico && (
                <>
                  {/* Seconda Sezione: Firma Autografa */}
                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowSignatureDropdown((prev) => !prev)}
                      className="w-full p-4 sm:p-5 flex items-center justify-between gap-2 text-left hover:bg-slate-100/60 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-lg bg-[#F6F1E7] text-[#9C8050] flex items-center justify-center">
                          <PenTool className="w-4 h-4" />
                        </div>
                        <h4 className="text-sm font-bold text-[#1D2C43]">
                          Firma Autografa
                        </h4>
                      </div>
                      <ChevronDown className={`w-4 h-4 text-slate-500 transition-transform ${showSignatureDropdown ? 'rotate-180' : ''}`} />
                    </button>

                    {showSignatureDropdown && (
                      <div className="px-4 sm:px-5 pb-4 sm:pb-5 pt-4 border-t border-slate-200/80">
                        {/* Riquadro Anteprima Firma Salvata */}
                        <div className="bg-white border border-slate-300 rounded-lg p-4 min-h-28 flex flex-col items-center justify-center text-center">
                          {doctorSignature ? (
                            <>
                              <img
                                src={doctorSignature.dataUrl}
                                alt="Anteprima firma autografa"
                                className="max-h-20 max-w-full object-contain mix-blend-multiply"
                              />
                              <span className="text-[11px] text-slate-500 mt-2 truncate max-w-full">
                                {doctorSignature.fileName}
                              </span>
                            </>
                          ) : (
                            <span className="text-xs text-slate-400 italic">
                              Nessuna firma caricata (nei referti apparirà lo spazio per la firma a mano)
                            </span>
                          )}
                        </div>

                        {/* Controlli Caricamento / Rimozione */}
                        <input
                          ref={signatureInputRef}
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/*"
                          onChange={handleSignatureFileChange}
                          className="hidden"
                        />
                        <div className="flex items-center flex-wrap gap-2.5 mt-4">
                          <button
                            type="button"
                            onClick={() => signatureInputRef.current?.click()}
                            className="flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg transition-colors cursor-pointer shadow-2xs"
                          >
                            <Upload className="w-3.5 h-3.5 text-[#C8AC74]" />
                            <span>
                              {doctorSignature ? 'Cambia Immagine Firma' : 'Carica Firma Autografa'}
                            </span>
                          </button>

                          {doctorSignature && (
                            <button
                              type="button"
                              onClick={handleRemoveSignature}
                              className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#7F1D2C] bg-slate-100 hover:bg-slate-200 border-2 border-[#7F1D2C] rounded-lg transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5 text-[#7F1D2C]" />
                              <span>Rimuovi Firma</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Terza Sezione: Backup Locale (CSV) */}
                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowBackupDropdown((prev) => !prev)}
                      className="w-full p-4 sm:p-5 flex items-center justify-between gap-3 text-left hover:bg-slate-100/60 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-lg bg-[#F6F1E7] text-[#9C8050] flex items-center justify-center">
                          <Database className="w-4 h-4" />
                        </div>
                        <h4 className="text-sm font-bold text-[#1D2C43]">
                          Backup Locale
                        </h4>
                      </div>
                      <ChevronDown className={`w-4 h-4 text-slate-500 transition-transform ${showBackupDropdown ? 'rotate-180' : ''}`} />
                    </button>

                    {showBackupDropdown && (
                      <div className="px-4 sm:px-5 pb-4 sm:pb-5 pt-4 border-t border-slate-200/80">
                        {/* Controlli Frequenza e Backup Immediato */}
                        <div className="flex items-center justify-between flex-wrap gap-3 bg-white border border-slate-200 rounded-lg p-3 mb-4">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-slate-700">
                              Frequenza automatica:
                            </span>
                            <span className="bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-[#1D2C43]">
                              Ogni 15 giorni
                            </span>
                          </div>

                          <button
                            type="button"
                            onClick={handleCreateManualBackup}
                            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg transition-colors cursor-pointer"
                          >
                            <Save className="w-3.5 h-3.5 text-[#C8AC74]" />
                            <span>Esegui Backup Ora</span>
                          </button>
                        </div>

                        {/* Lista dei Backup Salvati in Impostazioni */}
                        {localBackups.length === 0 ? (
                          <div className="bg-white border border-dashed border-slate-300 rounded-lg p-4 text-xs text-slate-500 text-center">
                            Nessun backup locale ancora salvato. Clicca &quot;Esegui Backup Ora&quot; o attendi il salvataggio automatico.
                          </div>
                        ) : (
                          <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                            {localBackups.map((bkp) => {
                              const dt = new Date(bkp.createdAt);
                              const formattedDt = isNaN(dt.getTime())
                                ? bkp.createdAt
                                : dt.toLocaleString('it-IT', {
                                    day: '2-digit',
                                    month: '2-digit',
                                    year: 'numeric',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  });
                              return (
                                <div
                                  key={bkp.id}
                                  className="bg-white border border-slate-200 rounded-lg px-3.5 py-2.5 flex items-center justify-between flex-wrap gap-2"
                                >
                                  <span className="text-xs font-bold font-mono text-[#1D2C43]">
                                    {formattedDt}
                                  </span>

                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => openBackupZipModal(bkp)}
                                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 border border-[#1D2C43] text-[#1D2C43] text-[11px] font-bold cursor-pointer"
                                      title="Scarica backup in formato ZIP cifrato e protetto da password"
                                    >
                                      <Download className="w-3 h-3 text-[#1D2C43]" />
                                      <span>ZIP Protetto</span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteLocalBackup(bkp.id)}
                                      className="p-1.5 rounded-lg bg-white hover:bg-rose-50 text-[#7F1D2C] border border-[#7F1D2C]/50 cursor-pointer"
                                      title="Elimina questo backup locale"
                                      aria-label="Elimina backup locale"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* Quarta Sezione: Blocco Schermo (30 min inattività) */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowPinDropdown((prev) => !prev)}
                  className="w-full p-4 sm:p-5 flex items-center justify-between flex-wrap gap-2 text-left hover:bg-slate-100/60 transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-lg bg-[#F6F1E7] text-[#9C8050] flex items-center justify-center">
                      <Lock className="w-4 h-4" />
                    </div>
                    <div>
                      <h4 className="text-sm font-bold text-[#1D2C43]">
                        Blocco Schermo con PIN
                      </h4>
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
                      Attivo (30 min)
                    </span>
                    <ChevronDown className={`w-4 h-4 text-slate-500 transition-transform ${showPinDropdown ? 'rotate-180' : ''}`} />
                  </div>
                </button>

                {showPinDropdown && (
                  <div className="px-4 sm:px-5 pb-4 sm:pb-5 pt-4 border-t border-slate-200/80 space-y-3.5">
                    {isChangingPin ? (
                      <form
                        onSubmit={handleSavePinSetting}
                        className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-2.5"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                          <input
                            type="password"
                            autoComplete="current-password"
                            value={pinChangePassword}
                            onChange={(e) => {
                              setPinChangePassword(e.target.value);
                              if (pinChangeError) setPinChangeError(null);
                            }}
                            placeholder="Inserisci psw"
                            className="flex-1 bg-slate-50 border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                          />
                          <input
                            type="password"
                            inputMode="numeric"
                            maxLength={6}
                            value={newPinSettingInput}
                            onChange={(e) => {
                              setNewPinSettingInput(e.target.value.replace(/\D/g, ''));
                              if (pinChangeError) setPinChangeError(null);
                            }}
                            placeholder="Nuovo PIN (4–6 cifre)"
                            className="flex-1 bg-slate-50 border border-slate-300 rounded-lg px-3 py-1.5 text-xs font-mono text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                          />
                          <button
                            type="submit"
                            disabled={pinChangeLoading}
                            className="px-3.5 py-1.5 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] disabled:opacity-60 rounded-lg cursor-pointer shrink-0"
                          >
                            {pinChangeLoading ? 'Verifica...' : 'Salva PIN'}
                          </button>
                          <button
                            type="button"
                            onClick={resetPinChangeState}
                            className="px-3 py-1.5 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer shrink-0"
                          >
                            Annulla
                          </button>
                        </div>
                        {pinChangeError && (
                          <p className="text-xs text-[#7F1D2C] font-medium">{pinChangeError}</p>
                        )}
                      </form>
                    ) : (
                      <div className="flex items-center flex-wrap gap-2 bg-white border border-slate-200 rounded-lg p-3">
                        <button
                          type="button"
                          onClick={() => {
                            if (showRevealPinForm || revealedPin) {
                              resetPinRevealState();
                            } else {
                              resetPinChangeState();
                              setPinRevealError(null);
                              setShowRevealPinForm(true);
                            }
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#1D2C43] bg-white hover:bg-slate-50 border border-slate-300 rounded-lg cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5 text-[#9C8050]" />
                          <span>{revealedPin ? 'Nascondi PIN' : 'Mostra PIN'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            resetPinRevealState();
                            setPinChangeError(null);
                            setIsChangingPin(true);
                          }}
                          className="px-3 py-1.5 text-xs font-semibold text-[#1D2C43] bg-slate-100 hover:bg-slate-200 border border-[#AE9260] rounded-lg cursor-pointer"
                        >
                          Cambia PIN
                        </button>
                      </div>
                    )}

                    {showRevealPinForm && !isChangingPin && (
                      <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-2.5">
                        {revealedPin ? (
                          <div className="flex items-center justify-between flex-wrap gap-2 bg-[#F6F1E7] border border-[#DFD0B2] rounded-lg px-3 py-2 text-xs">
                            <span className="text-[#1D2C43]">
                              PIN attuale:{' '}
                              <strong className="font-mono text-sm tracking-widest text-[#1D2C43]">
                                {revealedPin}
                              </strong>
                            </span>
                            <button
                              type="button"
                              onClick={resetPinRevealState}
                              className="text-xs font-semibold text-[#1D2C43] underline cursor-pointer"
                            >
                              Nascondi
                            </button>
                          </div>
                        ) : (
                          <form onSubmit={handleRevealPin} className="flex flex-col sm:flex-row sm:items-center gap-2">
                            <input
                              type="password"
                              autoComplete="current-password"
                              value={pinRevealPassword}
                              onChange={(e) => {
                                setPinRevealPassword(e.target.value);
                                if (pinRevealError) setPinRevealError(null);
                              }}
                              placeholder="Inserisci psw"
                              className="flex-1 bg-slate-50 border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                            />
                            <button
                              type="submit"
                              disabled={pinRevealLoading}
                              className="px-3.5 py-1.5 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] disabled:opacity-60 rounded-lg cursor-pointer shrink-0"
                            >
                              {pinRevealLoading ? 'Verifica...' : 'Conferma'}
                            </button>
                            <button
                              type="button"
                              onClick={resetPinRevealState}
                              className="px-3 py-1.5 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer shrink-0"
                            >
                              Annulla
                            </button>
                          </form>
                        )}
                        {pinRevealError && (
                          <p className="text-xs text-[#7F1D2C] font-medium">{pinRevealError}</p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 4B-BIS. MODALE PASSWORD PER BACKUP ZIP CIFRATO (Solo Medico)   */}
      {/* ============================================================== */}
      {isMedico && pendingZipBackupEntry && (
        <div className="no-print fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-md w-full shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
            <div className="px-5 py-4 bg-[#1D2C43] text-white flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Lock className="w-4 h-4 text-[#C8AC74]" />
                <h3 className="text-sm font-bold font-serif-clinical">
                  Proteggi Backup (.zip)
                </h3>
              </div>
              <button
                type="button"
                onClick={closeBackupZipModal}
                disabled={backupZipLoading}
                className="px-3 py-1 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 text-xs font-semibold cursor-pointer disabled:opacity-60"
              >
                Chiudi
              </button>
            </div>

            <form onSubmit={handleConfirmEncryptedBackupDownload} className="p-5 space-y-4">
              <div className="bg-[#F6F1E7] border border-[#DFD0B2] rounded-lg px-3.5 py-2.5 text-xs text-[#1D2C43] leading-relaxed">
                Il file{' '}
                <span className="font-mono font-semibold">
                  backup_studio_marvelli_{getBackupDateStamp(pendingZipBackupEntry.createdAt)}.csv
                </span>{' '}
                verrà cifrato dentro l&apos;archivio{' '}
                <span className="font-mono font-semibold">
                  {getBackupItalianDateStamp(pendingZipBackupEntry.createdAt)}_backup_pazienti.zip
                </span>{' '}
                protetto da password. La password non viene salvata in alcun modo.
              </div>

              <div className="space-y-3">
                <div>
                  <label
                    htmlFor="backup-zip-password"
                    className="block text-[11px] font-semibold text-slate-600 mb-1"
                  >
                    Password di protezione (minimo 8 caratteri) *
                  </label>
                  <input
                    id="backup-zip-password"
                    type="password"
                    autoComplete="new-password"
                    autoFocus
                    required
                    minLength={8}
                    value={backupZipPassword}
                    onChange={(e) => {
                      setBackupZipPassword(e.target.value);
                      if (backupZipError) setBackupZipError(null);
                    }}
                    placeholder="Almeno 8 caratteri"
                    className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="backup-zip-confirm-password"
                    className="block text-[11px] font-semibold text-slate-600 mb-1"
                  >
                    Conferma password *
                  </label>
                  <input
                    id="backup-zip-confirm-password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={backupZipConfirmPassword}
                    onChange={(e) => {
                      setBackupZipConfirmPassword(e.target.value);
                      if (backupZipError) setBackupZipError(null);
                    }}
                    placeholder="Ripeti la password"
                    className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] focus:outline-none focus:border-[#AE9260]"
                  />
                </div>
              </div>

              {backupZipError && (
                <p className="text-xs rounded-lg px-3 py-2 border bg-rose-50 border-rose-200 text-[#7F1D2C] font-medium">
                  {backupZipError}
                </p>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={closeBackupZipModal}
                  disabled={backupZipLoading}
                  className="px-3.5 py-2 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer disabled:opacity-60"
                >
                  Annulla
                </button>
                <button
                  type="submit"
                  disabled={backupZipLoading}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg transition-colors cursor-pointer disabled:opacity-60"
                >
                  <Download className="w-3.5 h-3.5 text-[#C8AC74]" />
                  <span>{backupZipLoading ? 'Cifratura in corso...' : 'Scarica ZIP Protetto'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 4C. MODALE STORICO VISITE PAZIENTE (Solo Medico)               */}
      {/* ============================================================== */}
      {isMedico && showHistoryModal && currentPatient && (
        <div className="no-print fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
            {/* Header Modale Storico */}
            <div className="px-6 py-4 bg-[#1D2C43] text-white flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5">
                <Clock className="w-5 h-5 text-[#C8AC74]" />
                <div>
                  <h3 className="text-base font-bold font-serif-clinical">
                    Storico Visite — {currentPatient.fullName}
                  </h3>
                  <p className="text-[11px] text-slate-300">
                    {sortedPatientVisits.length} {sortedPatientVisits.length === 1 ? 'visita registrata' : 'visite registrate'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowHistoryModal(false)}
                className="px-3 py-1.5 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 text-xs font-semibold cursor-pointer"
              >
                Chiudi
              </button>
            </div>

            {/* Corpo Modale Storico */}
            <div className="p-6 overflow-y-auto flex-1">
              {sortedPatientVisits.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-4 py-8 text-xs text-slate-500 text-center">
                  Nessuna visita precedente registrata per questo paziente.
                </div>
              ) : (
                <>
                  {/* Tracciato orizzontale della timeline */}
                  <div className="overflow-x-auto pb-2">
                    <div className="relative inline-flex items-start gap-4 min-w-full pt-2 px-1">
                      <div
                        aria-hidden="true"
                        className="absolute left-6 right-6 top-[22px] h-0.5 bg-[#DFD0B2]"
                      />

                      {sortedPatientVisits.map((rep, idx) => {
                        const parts = formatTimelineDateParts(rep.visitDate);
                        const isInspected = inspectedTimelineReport?.id === rep.id;
                        const isLatest = idx === sortedPatientVisits.length - 1;
                        const isLoadedInEditor = activeReportId === rep.id;

                        return (
                          <div
                            key={rep.id}
                            className="relative z-10 flex flex-col items-center shrink-0 min-w-[144px]"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setTimelineSelectedId((prev) => (prev === rep.id ? '' : rep.id))
                              }
                              aria-label={`Consulta visita del ${parts.slash}`}
                              className={`w-7 h-7 rounded-full flex items-center justify-center transition-all cursor-pointer border-2 ${
                                isInspected
                                  ? 'bg-[#1D2C43] border-[#AE9260] ring-4 ring-[#F6F1E7] scale-110'
                                  : isLoadedInEditor
                                    ? 'bg-[#A48858] border-[#1D2C43]'
                                    : 'bg-white border-[#1D2C43] hover:bg-[#F6F1E7]'
                              }`}
                            >
                              <span
                                className={`w-2 h-2 rounded-full ${
                                  isInspected || isLoadedInEditor ? 'bg-white' : 'bg-[#AE9260]'
                                }`}
                              />
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                setTimelineSelectedId((prev) => (prev === rep.id ? '' : rep.id))
                              }
                              className={`mt-2.5 w-full rounded-xl p-2.5 border-2 text-left transition-all cursor-pointer ${
                                isInspected
                                  ? 'bg-[#F6F1E7] border-[#AE9260] shadow-xs'
                                  : 'bg-slate-50 hover:bg-slate-100 border-slate-200 hover:border-[#DFD0B2]'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-1 mb-0.5">
                                <span className="text-[10px] font-bold uppercase tracking-wider text-[#9C8050]">
                                  {isLatest ? 'Più recente' : `Visita ${idx + 1}`}
                                </span>
                                {rep.clinicalNotes && (
                                  <span
                                    className="w-1.5 h-1.5 rounded-full bg-[#1D2C43]"
                                    title="Contiene note cliniche"
                                  />
                                )}
                              </div>
                              <div className="text-sm font-bold font-mono text-[#1D2C43] leading-tight">
                                {parts.slash}
                              </div>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Pannello Consultazione della Visita Selezionata */}
                  {inspectedTimelineReport && (
                    <div className="mt-4 rounded-xl border-2 border-[#DFD0B2] bg-[#F6F1E7]/35 p-4 animate-fade-in">
                      <div className="flex items-center justify-between flex-wrap gap-2 pb-3 mb-3 border-b border-[#DFD0B2]/70">
                        <div>
                          <div className="text-xs font-bold uppercase tracking-wider text-[#9C8050]">
                            Visita {inspectedTimelineIndex + 1} di {sortedPatientVisits.length}
                          </div>
                          <h4 className="text-sm sm:text-base font-bold text-[#1D2C43]">
                            Visita del {formatItalianDate(inspectedTimelineReport.visitDate)}
                          </h4>
                        </div>

                        <div className="flex items-center flex-wrap gap-1.5">
                          <button
                            type="button"
                            disabled={inspectedTimelineIndex <= 0}
                            onClick={() => {
                              if (inspectedTimelineIndex > 0) {
                                setTimelineSelectedId(sortedPatientVisits[inspectedTimelineIndex - 1].id);
                              }
                            }}
                            className="p-1.5 rounded-lg bg-white border border-slate-300 text-[#1D2C43] hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            title="Visita precedente"
                            aria-label="Visita precedente"
                          >
                            <ChevronLeft className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            disabled={inspectedTimelineIndex >= sortedPatientVisits.length - 1}
                            onClick={() => {
                              if (inspectedTimelineIndex < sortedPatientVisits.length - 1) {
                                setTimelineSelectedId(sortedPatientVisits[inspectedTimelineIndex + 1].id);
                              }
                            }}
                            className="p-1.5 rounded-lg bg-white border border-slate-300 text-[#1D2C43] hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            title="Visita successiva"
                            aria-label="Visita successiva"
                          >
                            <ChevronRight className="w-4 h-4" />
                          </button>

                          <button
                            type="button"
                            onClick={() => handleLoadSavedReport(inspectedTimelineReport)}
                            className="px-3 py-1.5 rounded-lg bg-[#1D2C43] hover:bg-[#253A59] text-white text-xs font-bold cursor-pointer"
                          >
                            Carica nel Referto
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteSavedReport(inspectedTimelineReport.id)}
                            className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-[#7F1D2C] border border-[#7F1D2C] cursor-pointer"
                            title="Elimina questo referto salvato"
                            aria-label="Elimina referto salvato"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {inspectedTimelineReport.clinicalNotes && (
                        <div className="mb-3 rounded-lg bg-white border border-[#DFD0B2] px-3 py-2 text-xs text-[#1D2C43]">
                          <strong className="text-[#9C8050]">Note Cliniche:</strong>{' '}
                          {inspectedTimelineReport.clinicalNotes}
                        </div>
                      )}

                      <div className="bg-white border border-slate-200 rounded-lg p-3.5 text-xs sm:text-sm text-[#1D2C43] leading-relaxed whitespace-pre-wrap max-h-64 overflow-y-auto">
                        {inspectedTimelineReport.text}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 4D. MODALE ELENCO PAZIENTI (Scheda e Storico)                  */}
      {/* ============================================================== */}
      {showPatientsModal && (() => {
        const activeDirVisits: SavedReport[] = activeDirPatient?.savedReports
          ? [...activeDirPatient.savedReports].sort((a, b) => {
              const byDate = (b.visitDate || '').localeCompare(a.visitDate || '');
              if (byDate !== 0) return byDate;
              return (b.savedAt || '').localeCompare(a.savedAt || '');
            })
          : [];
        const activeDirPhotos: PatientPhotoItem[] = activeDirPatient
          ? photosByPatient[activeDirPatient.id] || []
          : [];
        const isLoadingDirPhotos = Boolean(
          activeDirPatient && photosLoadingPatientId === activeDirPatient.id
        );

        return (
          <div className="no-print fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
            <div className="bg-white rounded-2xl max-w-5xl w-full h-[85vh] flex flex-col shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
              {/* Header Modale Pazienti */}
              <div className="px-6 py-4 bg-[#1D2C43] text-white flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-2.5">
                  <Users className="w-5 h-5 text-[#C8AC74]" />
                  <div>
                    <h3 className="text-base font-bold font-serif-clinical">
                      Pazienti
                    </h3>
                    <p className="text-[11px] text-slate-300">
                      {patients.length} {patients.length === 1 ? 'paziente registrato' : 'pazienti registrati'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowPatientsModal(false)}
                  className="px-3 py-1.5 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 text-xs font-semibold cursor-pointer"
                >
                  Chiudi
                </button>
              </div>

              {/* Corpo Split: Elenco a sinistra + Scheda e Storico a destra */}
              <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12">
                {/* Colonna Sinistra: Elenco Pazienti */}
                <div className="md:col-span-4 border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50/70 flex flex-col min-h-0 max-h-60 md:max-h-none">
                  <div className="p-3 border-b border-slate-200 bg-white">
                    <div className="relative">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={directorySearch}
                        onChange={(e) => setDirectorySearch(e.target.value)}
                        placeholder="Filtra per nome o CF..."
                        className="w-full bg-slate-50 border border-slate-300 rounded-lg pl-9 pr-8 py-2 text-xs font-medium text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                      />
                      {directorySearch && (
                        <button
                          type="button"
                          onClick={() => setDirectorySearch('')}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                          aria-label="Cancella filtro"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70">
                    {directoryList.length === 0 ? (
                      <div className="p-5 text-xs text-slate-500 text-center">
                        Nessun paziente trovato.
                      </div>
                    ) : (
                      directoryList.map((p) => {
                        const isSelected = activeDirPatient?.id === p.id;
                        const visitCount = p.savedReports?.length || 0;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              setDirectoryPatientId(p.id);
                              setDirectoryReportId('');
                              setIsDirectoryReportOpen(false);
                              setIsEditingDirectoryPatient(false);
                              setConfirmDirectoryDeleteId('');
                              setConfirmDirReportDeleteId('');
                            }}
                            className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                              isSelected
                                ? 'bg-[#F6F1E7] border-l-4 border-[#1D2C43]'
                                : 'hover:bg-white'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-sm font-bold text-[#1D2C43] truncate">
                                {p.fullName}
                              </span>
                              {isMedico && (
                                <span className="text-[11px] font-semibold text-[#9C8050] shrink-0">
                                  {visitCount} {visitCount === 1 ? 'visita' : 'visite'}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 mt-0.5 truncate">
                              {p.fiscalCode || 'Nessun Codice Fiscale'}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Colonna Destra: Scheda Paziente e Storico Visite */}
                <div className="md:col-span-8 flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 bg-white space-y-5">
                  {!activeDirPatient ? (
                    <div className="h-full flex flex-col items-center justify-center text-center text-xs text-slate-500 py-12">
                      <Users className="w-8 h-8 text-slate-300 mb-2" />
                      <p>Seleziona un paziente dall&apos;elenco per visualizzare scheda e storico.</p>
                    </div>
                  ) : (
                    <>
                      {/* Scheda Anagrafica Paziente */}
                      <div className="rounded-xl border border-slate-200 bg-[#F8F9FA] p-4 sm:p-5">
                        <div className="flex items-start justify-between flex-wrap gap-3 pb-3 mb-3 border-b border-slate-200">
                          <div>
                            <h4 className="text-lg font-bold text-[#1D2C43] font-serif-clinical">
                              {activeDirPatient.fullName}
                            </h4>
                            <p className="text-xs font-mono text-slate-600 mt-0.5">
                              CF: {activeDirPatient.fiscalCode || 'Non indicato'}
                            </p>
                          </div>

                          <div className="flex items-center flex-wrap gap-2">
                            {isEditingDirectoryPatient ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleSaveDirectoryPatient(activeDirPatient.id)}
                                  className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#1D2C43] hover:bg-[#253A59] text-white text-xs font-bold cursor-pointer"
                                >
                                  <Save className="w-3.5 h-3.5 text-[#C8AC74]" />
                                  <span>Salva</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setIsEditingDirectoryPatient(false)}
                                  className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-semibold cursor-pointer"
                                >
                                  Annulla
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleStartEditDirectoryPatient(activeDirPatient)}
                                  className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#1D2C43] hover:bg-[#253A59] text-white text-xs font-bold cursor-pointer"
                                >
                                  <Pencil className="w-3.5 h-3.5 text-[#C8AC74]" />
                                  <span>Modifica</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteDirectoryPatient(activeDirPatient.id)}
                                  className={`flex items-center gap-1 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer border-2 ${
                                    confirmDirectoryDeleteId === activeDirPatient.id
                                      ? 'bg-[#7F1D2C] hover:bg-[#641521] text-white border-[#7F1D2C]'
                                      : 'text-[#7F1D2C] bg-white hover:bg-slate-100 border-[#7F1D2C]'
                                  }`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>
                                    {confirmDirectoryDeleteId === activeDirPatient.id
                                      ? 'Conferma Elimina?'
                                      : 'Elimina'}
                                  </span>
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        {isEditingDirectoryPatient ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                            <div>
                              <label className="block font-bold text-slate-600 mb-1">
                                Nome e Cognome *
                              </label>
                              <input
                                type="text"
                                value={dirEditName}
                                onChange={(e) => setDirEditName(e.target.value)}
                                maxLength={120}
                                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] font-semibold focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                              />
                            </div>
                            <div>
                              <label className="block font-bold text-slate-600 mb-1">
                                Codice Fiscale
                              </label>
                              <input
                                type="text"
                                value={dirEditFiscalCode}
                                onChange={(e) => setDirEditFiscalCode(e.target.value.toUpperCase())}
                                maxLength={16}
                                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs font-mono text-[#1D2C43] uppercase focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                              />
                            </div>
                            <div>
                              <label className="block font-bold text-slate-600 mb-1">
                                Data di Nascita
                              </label>
                              <input
                                type="text"
                                inputMode="numeric"
                                value={dirEditBirthDate}
                                onChange={(e) => handleDirBirthDateInput(e.target.value)}
                                placeholder="GG/MM/AAAA"
                                maxLength={10}
                                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs font-mono text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                              />
                            </div>
                            <div>
                              <label className="block font-bold text-slate-600 mb-1">
                                Email
                              </label>
                              <input
                                type="email"
                                value={dirEditEmail}
                                onChange={(e) => setDirEditEmail(e.target.value)}
                                maxLength={160}
                                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                              />
                            </div>
                            <div>
                              <label className="block font-bold text-slate-600 mb-1">
                                Telefono
                              </label>
                              <input
                                type="tel"
                                inputMode="numeric"
                                value={dirEditPhone}
                                onChange={(e) => setDirEditPhone(e.target.value.replace(/[^\d+\s]/g, ''))}
                                maxLength={30}
                                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label className="block font-bold text-slate-600 mb-1">
                                Note
                              </label>
                              <textarea
                                value={dirEditNotes}
                                onChange={(e) => setDirEditNotes(e.target.value)}
                                rows={2}
                                maxLength={2000}
                                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260] resize-y"
                              />
                            </div>
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                            <div>
                              <span className="font-bold text-slate-500 uppercase tracking-wider text-[10px] block">
                                Data di Nascita
                              </span>
                              <span className="font-semibold text-[#1D2C43]">
                                {activeDirPatient.birthDate
                                  ? toItalianSlashDate(activeDirPatient.birthDate)
                                  : 'Non indicata'}
                              </span>
                            </div>
                            <div>
                              <span className="font-bold text-slate-500 uppercase tracking-wider text-[10px] block">
                                Email
                              </span>
                              <span className="font-semibold text-[#1D2C43] break-all">
                                {activeDirPatient.email || 'Non indicata'}
                              </span>
                            </div>
                            <div>
                              <span className="font-bold text-slate-500 uppercase tracking-wider text-[10px] block">
                                Telefono
                              </span>
                              <span className="font-semibold text-[#1D2C43]">
                                {activeDirPatient.phone || 'Non indicato'}
                              </span>
                            </div>
                            {activeDirPatient.notes && (
                              <div className="sm:col-span-2 pt-2 border-t border-slate-200">
                                <span className="font-bold text-slate-500 uppercase tracking-wider text-[10px] block mb-0.5">
                                  Note
                                </span>
                                <p className="text-xs text-[#1D2C43] whitespace-pre-wrap">
                                  {activeDirPatient.notes}
                                </p>
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Storico Visite del Paziente (Solo Medico) */}
                      {isMedico && (
                        <div>
                          <div className="flex items-center justify-between gap-2 mb-3">
                            <div className="flex items-center gap-2">
                              <Clock className="w-4 h-4 text-[#9C8050]" />
                              <h5 className="text-sm font-bold text-[#1D2C43]">
                                Storico Visite
                              </h5>
                            </div>
                            <span className="text-xs font-bold px-2.5 py-0.5 rounded-md bg-[#F6F1E7] border border-[#DFD0B2] text-[#1D2C43]">
                              {activeDirVisits.length} {activeDirVisits.length === 1 ? 'visita' : 'visite'}
                            </span>
                          </div>

                          {activeDirVisits.length === 0 ? (
                            <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-4 py-6 text-xs text-slate-500 text-center">
                              Nessuna visita precedente registrata per questo paziente.
                            </div>
                          ) : (
                            <div className="rounded-xl border border-slate-200 bg-white divide-y divide-slate-200 overflow-hidden">
                              {activeDirVisits.map((rep, idx) => {
                                const isExpanded =
                                  isDirectoryReportOpen && directoryReportId === rep.id;
                                const isConfirmingDelete = confirmDirReportDeleteId === rep.id;
                                const previewText =
                                  (rep.text || '').replace(/\s+/g, ' ').trim() || 'Nessun testo';

                                return (
                                  <div key={rep.id}>
                                    <div className="px-3.5 py-2.5 flex items-center justify-between gap-3 hover:bg-[#F8F9FA] transition-colors">
                                      <div className="flex items-center gap-2 min-w-0 flex-1">
                                        <span className="shrink-0 text-xs font-bold text-[#1D2C43] whitespace-nowrap">
                                          {formatItalianDate(rep.visitDate)}
                                        </span>
                                        {idx === 0 && (
                                          <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-[#F6F1E7] border border-[#DFD0B2] text-[#9C8050] whitespace-nowrap">
                                            Più recente
                                          </span>
                                        )}
                                        <span className="min-w-0 flex-1 truncate text-xs text-slate-500">
                                          {previewText}
                                        </span>
                                      </div>

                                      <div className="flex items-center gap-1.5 shrink-0">
                                        <button
                                          type="button"
                                          onClick={() => {
                                            if (isExpanded) {
                                              setIsDirectoryReportOpen(false);
                                              setDirectoryReportId('');
                                            } else {
                                              setDirectoryReportId(rep.id);
                                              setIsDirectoryReportOpen(true);
                                            }
                                          }}
                                          className="px-2.5 py-1 rounded-md bg-[#1D2C43] hover:bg-[#253A59] text-white text-[11px] font-bold whitespace-nowrap cursor-pointer transition-colors"
                                        >
                                          Apri referto
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            handleRequestDeleteDirectoryReport(rep.id, activeDirPatient.id)
                                          }
                                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer whitespace-nowrap ${
                                            isConfirmingDelete
                                              ? 'bg-[#7F1D2C] hover:bg-[#641521] text-white border-[#7F1D2C]'
                                              : 'bg-white hover:bg-slate-100 text-[#7F1D2C] border-[#7F1D2C]'
                                          }`}
                                          title="Elimina questo referto salvato"
                                          aria-label="Elimina referto salvato"
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                          {isConfirmingDelete && <span>Conferma?</span>}
                                        </button>
                                      </div>
                                    </div>

                                    {isExpanded && (
                                      <div className="bg-[#F6F1E7]/35 border-t border-[#DFD0B2]/70 px-4 py-3 space-y-2.5">
                                        {rep.clinicalNotes && (
                                          <div className="rounded-lg bg-white border border-[#DFD0B2] px-3 py-2 text-xs text-[#1D2C43]">
                                            <strong className="text-[#9C8050]">Note:</strong>{' '}
                                            {rep.clinicalNotes}
                                          </div>
                                        )}
                                        <div className="bg-white border border-slate-200 rounded-lg p-3.5 text-xs sm:text-sm text-[#1D2C43] leading-relaxed whitespace-pre-wrap max-h-60 overflow-y-auto">
                                          {rep.text}
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Archivio Fotografico del Paziente (Supabase Storage privato + patient_photos) */}
                      {(!photosAccessDenied || isMedico) && (
                        <div className="pt-4 border-t border-slate-200">
                          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
                            <div className="flex items-center gap-2">
                              <Camera className="w-4 h-4 text-[#9C8050]" />
                              <h5 className="text-sm font-bold text-[#1D2C43]">
                                Archivio Fotografico
                              </h5>
                              <span className="text-xs font-bold px-2.5 py-0.5 rounded-md bg-[#F6F1E7] border border-[#DFD0B2] text-[#1D2C43]">
                                {activeDirPhotos.length} foto
                              </span>
                            </div>
                            {isMedico && (
                              <button
                                type="button"
                                onClick={handleOpenPhotoUploadModal}
                                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1D2C43] hover:bg-[#253A59] text-white text-xs font-bold cursor-pointer transition-colors"
                              >
                                <Camera className="w-3.5 h-3.5 text-[#C8AC74]" />
                                <span>+ Carica Foto</span>
                              </button>
                            )}
                          </div>

                          {photosError && (
                            <div className="mb-3 rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-[#7F1D2C]">
                              {photosError}
                            </div>
                          )}

                          {isLoadingDirPhotos ? (
                            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-4 py-6 text-xs text-slate-500 flex items-center justify-center gap-2">
                              <Loader2 className="w-4 h-4 animate-spin text-[#9C8050]" />
                              <span>Caricamento archivio fotografico...</span>
                            </div>
                          ) : activeDirPhotos.length === 0 ? (
                            <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-4 py-6 text-xs text-slate-500 text-center">
                              Nessuna foto clinica archiviata per questo paziente.
                            </div>
                          ) : (
                            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                              {activeDirPhotos.map((photo) => (
                                <button
                                  key={photo.id}
                                  type="button"
                                  onClick={() => {
                                    setLightboxPhotoId(photo.id);
                                    setLightboxZoomed(false);
                                    setConfirmPhotoDeleteId('');
                                  }}
                                  className="group text-left rounded-xl border border-slate-200 bg-white hover:border-[#AE9260] hover:shadow-sm overflow-hidden transition-all cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40"
                                >
                                  <div className="aspect-square bg-slate-100 overflow-hidden relative">
                                    {photo.signedUrl ? (
                                      <img
                                        src={photo.signedUrl}
                                        alt={`${photo.body_site} - ${toItalianSlashDate(photo.visit_date)}`}
                                        loading="lazy"
                                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
                                      />
                                    ) : (
                                      <div className="w-full h-full flex items-center justify-center text-[11px] text-slate-400 px-2 text-center">
                                        Anteprima non disponibile
                                      </div>
                                    )}
                                  </div>
                                  <div className="p-2">
                                    <div className="text-[11px] font-bold font-mono text-[#9C8050] truncate">
                                      {toItalianSlashDate(photo.visit_date) || 'Data N/D'}
                                    </div>
                                    <div className="text-xs font-semibold text-[#1D2C43] truncate">
                                      {photo.body_site || 'Sede non indicata'}
                                    </div>
                                  </div>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ============================================================== */}
      {/* 4E. MODALE CARICA FOTO CLINICHE (Archivio Fotografico)         */}
      {/* ============================================================== */}
      {showPhotoUploadModal && activeDirPatient && isMedico && (
        <div className="no-print fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden animate-fade-in border border-slate-300">
            <div className="px-5 py-3.5 bg-[#1D2C43] text-white flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Camera className="w-4 h-4 text-[#C8AC74]" />
                <div>
                  <h3 className="text-sm font-bold font-serif-clinical">
                    Carica Foto Cliniche
                  </h3>
                  <p className="text-[11px] text-slate-300 truncate max-w-xs">
                    {activeDirPatient.fullName}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={photoUploadSaving}
                onClick={() => setShowPhotoUploadModal(false)}
                className="p-1.5 rounded-lg bg-[#253A59] hover:bg-[#2F486E] text-slate-200 cursor-pointer disabled:opacity-50"
                aria-label="Chiudi modulo caricamento foto"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleUploadPatientPhotos} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  Foto *
                </label>
                <input
                  ref={photoFileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={handlePhotoFilesSelected}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={photoUploadSaving}
                  onClick={() => photoFileInputRef.current?.click()}
                  className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-xl border-2 border-dashed border-slate-300 hover:border-[#AE9260] bg-[#F8F9FA] text-xs font-semibold text-[#1D2C43] transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-4 h-4 text-[#9C8050]" />
                  <span>
                    {photoUploadFiles.length === 0
                      ? 'Scegli una o più foto dal dispositivo'
                      : 'Aggiungi altre foto'}
                  </span>
                </button>

                {photoUploadFiles.length > 0 && (
                  <div className="mt-2 max-h-28 overflow-y-auto space-y-1 pr-1">
                    {photoUploadFiles.map((file, idx) => (
                      <div
                        key={`${file.name}-${file.size}-${idx}`}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#F6F1E7]/60 border border-[#DFD0B2] text-xs text-[#1D2C43]"
                      >
                        <span className="truncate font-medium">{file.name}</span>
                        <button
                          type="button"
                          disabled={photoUploadSaving}
                          onClick={() =>
                            setPhotoUploadFiles((prev) =>
                              prev.filter((_, itemIdx) => itemIdx !== idx)
                            )
                          }
                          className="text-slate-500 hover:text-[#7F1D2C] shrink-0 cursor-pointer disabled:opacity-40"
                          aria-label={`Rimuovi ${file.name}`}
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="photo-visit-date"
                    className="block text-xs font-bold text-slate-700 mb-1"
                  >
                    Data *
                  </label>
                  <input
                    id="photo-visit-date"
                    type="text"
                    inputMode="numeric"
                    value={photoUploadDate}
                    onChange={(e) => handlePhotoDateInput(e.target.value)}
                    placeholder="GG/MM/AAAA"
                    maxLength={10}
                    disabled={photoUploadSaving}
                    className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs font-mono text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                  />
                </div>
                <div>
                  <label
                    htmlFor="photo-body-site"
                    className="block text-xs font-bold text-slate-700 mb-1"
                  >
                    Sede anatomica *
                  </label>
                  <input
                    id="photo-body-site"
                    type="text"
                    value={photoUploadBodySite}
                    onChange={(e) => setPhotoUploadBodySite(e.target.value)}
                    placeholder="Es: Dorso, Spalla dx, Viso..."
                    maxLength={140}
                    disabled={photoUploadSaving}
                    className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] font-medium focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="photo-notes"
                  className="block text-xs font-bold text-slate-700 mb-1"
                >
                  Note
                </label>
                <textarea
                  id="photo-notes"
                  rows={2}
                  value={photoUploadNotes}
                  onChange={(e) => setPhotoUploadNotes(e.target.value)}
                  maxLength={1000}
                  disabled={photoUploadSaving}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260] resize-y"
                />
              </div>

              {photoUploadError && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-[#7F1D2C]">
                  {photoUploadError}
                </div>
              )}

              {photoUploadProgress && (
                <div className="flex items-center gap-2 text-xs font-medium text-[#1D2C43] bg-[#F6F1E7] border border-[#DFD0B2] rounded-lg px-3 py-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#9C8050]" />
                  <span>{photoUploadProgress}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
                <button
                  type="button"
                  disabled={photoUploadSaving}
                  onClick={() => setShowPhotoUploadModal(false)}
                  className="px-3.5 py-2 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  Annulla
                </button>
                <button
                  type="submit"
                  disabled={photoUploadSaving}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1D2C43] hover:bg-[#253A59] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {photoUploadSaving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#C8AC74]" />
                  ) : (
                    <Upload className="w-3.5 h-3.5 text-[#C8AC74]" />
                  )}
                  <span>
                    {photoUploadSaving ? 'Caricamento...' : 'Carica nell’Archivio'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 4F. LIGHTBOX A SCHERMO INTERO (Archivio Fotografico)           */}
      {/* ============================================================== */}
      {lightboxPhotoId && activeDirPatient && (() => {
        const currentPhotos = photosByPatient[activeDirPatient.id] || [];
        const currentIndex = currentPhotos.findIndex((p) => p.id === lightboxPhotoId);
        const activePhoto = currentIndex >= 0 ? currentPhotos[currentIndex] : null;
        if (!activePhoto) return null;

        return (
          <div className="no-print fixed inset-0 z-[70] bg-slate-950/95 text-white flex flex-col">
            {/* Barra Superiore Lightbox */}
            <div className="px-4 sm:px-6 py-3 bg-slate-900/90 border-b border-white/10 flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="text-xs font-bold text-[#C8AC74] truncate">
                  {activeDirPatient.fullName}
                  {currentPhotos.length > 1 && (
                    <span className="text-slate-400 font-normal ml-2">
                      ({currentIndex + 1} / {currentPhotos.length})
                    </span>
                  )}
                </div>
                <div className="text-sm font-semibold text-white truncate">
                  {activePhoto.body_site || 'Sede non indicata'} ·{' '}
                  <span className="font-mono text-xs text-slate-300">
                    {formatItalianDate(activePhoto.visit_date)}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setLightboxZoomed((prev) => !prev)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-semibold cursor-pointer transition-colors"
                  title={lightboxZoomed ? 'Riduci zoom' : 'Ingrandisci immagine'}
                >
                  {lightboxZoomed ? (
                    <>
                      <ZoomOut className="w-4 h-4 text-[#C8AC74]" />
                      <span className="hidden sm:inline">Adatta</span>
                    </>
                  ) : (
                    <>
                      <ZoomIn className="w-4 h-4 text-[#C8AC74]" />
                      <span className="hidden sm:inline">Zoom</span>
                    </>
                  )}
                </button>

                {isMedico && (
                  <button
                    type="button"
                    disabled={deletingPhotoId === activePhoto.id}
                    onClick={() => handleDeletePatientPhoto(activePhoto)}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                      confirmPhotoDeleteId === activePhoto.id
                        ? 'bg-[#7F1D2C] hover:bg-[#992436] text-white'
                        : 'bg-white/10 hover:bg-[#7F1D2C]/80 text-rose-200 hover:text-white'
                    }`}
                  >
                    {deletingPhotoId === activePhoto.id ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {confirmPhotoDeleteId === activePhoto.id
                        ? 'Conferma eliminazione?'
                        : 'Elimina foto'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setLightboxPhotoId('');
                    setLightboxZoomed(false);
                    setConfirmPhotoDeleteId('');
                  }}
                  className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
                  aria-label="Chiudi anteprima foto"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Area Immagine Centrale */}
            <div className="flex-1 min-h-0 relative flex overflow-auto p-4 sm:p-6">
              {currentPhotos.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    const prev =
                      currentPhotos[(currentIndex - 1 + currentPhotos.length) % currentPhotos.length];
                    setLightboxPhotoId(prev.id);
                    setLightboxZoomed(false);
                    setConfirmPhotoDeleteId('');
                  }}
                  className="fixed left-3 sm:left-5 top-1/2 -translate-y-1/2 z-10 p-2.5 rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 cursor-pointer"
                  aria-label="Foto precedente"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}

              {activePhoto.signedUrl ? (
                <img
                  src={activePhoto.signedUrl}
                  alt={`${activePhoto.body_site} - ${formatItalianDate(activePhoto.visit_date)}`}
                  onClick={() => setLightboxZoomed((prev) => !prev)}
                  className={
                    lightboxZoomed
                      ? 'max-w-none max-h-none min-w-[125%] h-auto m-auto cursor-zoom-out rounded shadow-2xl'
                      : 'max-w-full max-h-full object-contain m-auto cursor-zoom-in rounded shadow-2xl'
                  }
                />
              ) : (
                <div className="m-auto text-xs text-slate-300">
                  Impossibile caricare l&apos;immagine dal bucket privato.
                </div>
              )}

              {currentPhotos.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    const next = currentPhotos[(currentIndex + 1) % currentPhotos.length];
                    setLightboxPhotoId(next.id);
                    setLightboxZoomed(false);
                    setConfirmPhotoDeleteId('');
                  }}
                  className="fixed right-3 sm:right-5 top-1/2 -translate-y-1/2 z-10 p-2.5 rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 cursor-pointer"
                  aria-label="Foto successiva"
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              )}
            </div>

            {/* Footer Metadati Lightbox */}
            <div className="px-4 sm:px-6 py-3 bg-slate-900/90 border-t border-white/10 shrink-0">
              <div className="max-w-4xl mx-auto flex flex-wrap items-start gap-x-6 gap-y-2 text-xs">
                <div>
                  <span className="text-slate-400 uppercase tracking-wider text-[10px] block">
                    Data scatto
                  </span>
                  <span className="font-semibold text-white">
                    {formatItalianDate(activePhoto.visit_date) || 'Non indicata'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 uppercase tracking-wider text-[10px] block">
                    Sede anatomica
                  </span>
                  <span className="font-semibold text-white">
                    {activePhoto.body_site || 'Non indicata'}
                  </span>
                </div>
                {activePhoto.notes && (
                  <div className="flex-1 min-w-[200px]">
                    <span className="text-slate-400 uppercase tracking-wider text-[10px] block">
                      Note
                    </span>
                    <p className="text-slate-200 whitespace-pre-wrap">
                      {activePhoto.notes}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* ============================================================== */}
      {/* 5. CARTA INTESTATA UFFICIALE PER LA STAMPA (@media print only) */}
      {/* Questo blocco appare SOLO quando si attiva window.print()     */}
      {/* ============================================================== */}
      {isMedico && !(isScreenLocked && pinRecord) && (
        <div className="print-only print-container w-full bg-white text-black p-0">
          {/* Intestazione Clinica */}
          <div className="print-avoid-break flex items-start justify-between border-b-2 border-[#AE9260] pb-4 mb-6">
            <div>
              <h1 className="text-2xl font-bold font-serif-clinical text-[#1D2C43] tracking-tight">
                STUDIO MEDICO MARVELLI
              </h1>
              <p className="text-sm font-bold text-[#9C8050]">
                Dott. Marco Marvelli
              </p>
              <p className="text-xs text-slate-600 mt-0.5">
                Specialista in Dermatologia e Venereologia
              </p>
              <p className="text-xs text-slate-500">
                Viale Ionio 311, Roma · Tel: 06.87182233 · C.F. MRVMRC60H14H501K
              </p>
            </div>
            {/* Logo Ufficiale nella stampa */}
            <img
              src="/assets/aistudio/Logo-Photoroom_fe59010a.png"
              alt="Logo Studio Medico Marvelli"
              className="w-16 h-16 object-contain shrink-0"
            />
          </div>

          {/* Box Dati Paziente */}
          <div className="print-avoid-break bg-[#F8F9FA] border border-slate-300 rounded p-4 text-xs mb-6 grid grid-cols-2 gap-y-2">
            <div><strong className="text-[#1D2C43]">Paziente:</strong> {patientName || 'Non indicato'}</div>
            <div><strong className="text-[#1D2C43]">Data Visita:</strong> {formatItalianDate(visitDate)}</div>
            <div><strong className="text-[#1D2C43]">Codice Fiscale:</strong> {patientFiscalCode || 'Non indicato'}</div>
            <div><strong className="text-[#1D2C43]">Data di Nascita:</strong> {formattedSelectedBirthDate}</div>
            {patientClinicalNotes.trim() && (
              <div className="col-span-2 pt-1.5 mt-1 border-t border-slate-300">
                <strong className="text-[#1D2C43]">Note Cliniche:</strong> {patientClinicalNotes.trim()}
              </div>
            )}
          </div>

          {/* Titolo Documento */}
          <h2 className="text-center font-bold text-sm uppercase tracking-wider text-[#1D2C43] border-b border-slate-200 pb-2 mb-6">
            REFERTO CLINICO
          </h2>

          {/* Corpo del Referto */}
          <div className="text-[13px] leading-relaxed text-[#1D2C43] whitespace-pre-wrap mb-14 text-justify">
            {reportText}
          </div>

          {/* Luogo, Data e Riquadro Timbro e Firma Autografa */}
          <div className="print-avoid-break flex justify-between items-end pt-8 border-t border-slate-200 text-xs">
            <div>
              <p className="text-slate-700">Roma, {formatItalianDate(visitDate)}</p>
            </div>
            <div className="text-right flex flex-col items-end">
              <p className="font-semibold text-[#1D2C43]">Dott. Marco Marvelli</p>
              {doctorSignature ? (
                <img
                  src={doctorSignature.dataUrl}
                  alt="Firma autografa Dott. Marco Marvelli"
                  className="mt-2 max-h-16 max-w-[210px] object-contain mix-blend-multiply"
                />
              ) : (
                <>
                  <div className="w-56 border-b border-slate-400 mt-16 mb-1.5"></div>
                  <p className="text-[10px] text-slate-500 italic">(Spazio per Timbro e Firma autografa)</p>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* 5. SCHERMATA DI BLOCCO CON PIN (Inattività 30 min / Manuale)   */}
      {/* ============================================================== */}
      {isScreenLocked && pinRecord && (
        <div className="no-print fixed inset-0 z-50 bg-[#F8F9FA] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white rounded-2xl border border-slate-200 shadow-xl p-6 sm:p-7 space-y-5">
            <div className="flex items-center gap-3.5 border-b border-slate-100 pb-4">
              <img
                src="/assets/aistudio/Logo-Photoroom_fe59010a.png"
                alt="Logo Studio Medico Marvelli"
                className="w-11 h-11 object-contain shrink-0"
              />
              <div>
                <h2 className="text-lg font-bold text-[#1D2C43] font-serif-clinical">
                  Schermo Bloccato
                </h2>
                <p className="text-xs text-slate-500">
                  Inserisci il PIN numerico per continuare
                </p>
              </div>
            </div>

            <form onSubmit={handleUnlockWithPin} className="space-y-4">
              <div>
                <label htmlFor="unlock-pin-input" className="block text-xs font-bold text-slate-700 mb-1.5">
                  PIN di accesso
                </label>
                <input
                  id="unlock-pin-input"
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  autoFocus
                  value={pinInput}
                  onChange={(e) => {
                    setPinInput(e.target.value.replace(/\D/g, ''));
                    if (pinError) setPinError(null);
                  }}
                  placeholder="••••"
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-4 py-2.5 text-center text-lg tracking-[0.4em] font-mono text-[#1D2C43] focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
                />
              </div>

              {pinError && (
                <p className="text-xs font-medium text-[#7F1D2C] bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                  {pinError}
                </p>
              )}

              <button
                type="submit"
                className="w-full flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-bold text-white bg-[#1D2C43] hover:bg-[#253A59] rounded-lg transition-colors cursor-pointer"
              >
                <Lock className="w-4 h-4 text-[#C8AC74]" />
                <span>Sblocca</span>
              </button>

              <div className="flex items-center justify-end pt-2 border-t border-slate-100 text-xs">
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="font-semibold text-[#7F1D2C] hover:underline cursor-pointer"
                >
                  Esci
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Footer silenzioso e pulito per lo schermo */}
      <footer className="no-print border-t border-slate-200 py-4 px-6 text-center text-xs text-slate-500 bg-white">
        Studio Marvelli Suite · Progettata e sviluppata da Federico Fort. Tutti i diritti riservati.
      </footer>
    </div>
  );
}
