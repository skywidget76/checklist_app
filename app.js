'use strict';

/* Bump by 0.1 on every subsequent change to the app (started at 1.6). */
const APP_VERSION = '2.0';
const LAST_SYNC_KEY = 'lastSyncAt';

function formatDateTime(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString('pl-PL', { day: 'numeric', month: 'long', year: 'numeric' }) +
      ', ' + d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function recordSyncTimestamp() {
  localStorage.setItem(LAST_SYNC_KEY, new Date().toISOString());
}

function updateAppStatusLine() {
  const el = document.getElementById('app-status-line');
  if (!el) return;
  const lastSync = localStorage.getItem(LAST_SYNC_KEY);
  const syncText = lastSync ? `ostatnia synchronizacja: ${formatDateTime(lastSync)}` : 'jeszcze nie synchronizowano';
  el.textContent = `wersja ${APP_VERSION} · ${syncText}`;
}

/* ---------- IndexedDB helpers ----------
   Two object stores in one database:
   - "handles": remembers the picked FileSystemDirectoryHandle (desktop mode).
   - "files": a full storage backend for browsers without File System Access
     API (e.g. Android Chrome) — filename -> { text, lastModified }.
*/

const DB_NAME = 'checklists-app';
const HANDLES_STORE = 'handles';
const FILES_STORE = 'files';
const HANDLE_KEY = 'root-dir';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HANDLES_STORE)) db.createObjectStore(HANDLES_STORE);
      if (!db.objectStoreNames.contains(FILES_STORE)) db.createObjectStore(FILES_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(store, key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetAllKeys(store) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAllKeys();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------- Storage backends ----------
   Both expose the same tiny interface so the rest of the app never talks to
   the File System Access API or IndexedDB directly:
     listTextFileNames() -> string[]
     readFile(name)      -> { text, lastModified } | null
     writeFile(name, text) -> void
     deleteFile(name)    -> void
*/

function createFileSystemStorage(dirHandle) {
  return {
    async listTextFileNames() {
      const names = [];
      for await (const entry of dirHandle.values()) {
        if (entry.kind === 'file' && entry.name.toLowerCase().endsWith('.txt')) names.push(entry.name);
      }
      return names;
    },
    async readFile(name) {
      try {
        const fileHandle = await dirHandle.getFileHandle(name);
        const file = await fileHandle.getFile();
        const text = await file.text();
        return { text, lastModified: file.lastModified };
      } catch {
        return null;
      }
    },
    async writeFile(name, text) {
      const fileHandle = await dirHandle.getFileHandle(name, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(text);
      await writable.close();
    },
    async deleteFile(name) {
      try {
        await dirHandle.removeEntry(name);
      } catch {
        // already gone — fine
      }
    },
  };
}

function createIndexedDbStorage() {
  return {
    async listTextFileNames() {
      const keys = await idbGetAllKeys(FILES_STORE);
      return keys.filter((k) => k.toLowerCase().endsWith('.txt'));
    },
    async readFile(name) {
      const record = await idbGet(FILES_STORE, name);
      return record || null;
    },
    async writeFile(name, text) {
      await idbSet(FILES_STORE, name, { text, lastModified: Date.now() });
    },
    async deleteFile(name) {
      await idbDelete(FILES_STORE, name);
    },
  };
}

/* ---------- File format helpers ----------
   The .txt file contains ONLY the checklist items, one per line, nothing else.
   Checked state, creation date, display name and group assignment live in the
   sidecar _meta.json so the .txt stays a plain list a user can open anywhere.
   Lines still written in the old "[ ] text" / "[x] text" format are read as a
   fallback so pre-existing files keep working.

   _meta.json shape: { groups: [{id, name}, ...], items: { "<fileName>": {...} } }
   Order of checklists within a group is the order of their keys in `items`
   (filtered by groupId); order of groups is the order of the `groups` array.
*/

const META_FILE_NAME = '_meta.json';

function normalizeMeta(raw) {
  if (raw && Array.isArray(raw.groups) && raw.items && typeof raw.items === 'object') {
    return { groups: raw.groups, items: raw.items };
  }
  // Legacy flat shape: { "<fileName>": {...}, ... } with no groups at all.
  const items = {};
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(raw)) {
      if (key === 'groups' || key === 'items') continue;
      items[key] = raw[key];
    }
  }
  return { groups: [], items };
}

async function readMeta() {
  const file = await storage.readFile(META_FILE_NAME);
  if (!file || !file.text.trim()) return normalizeMeta({});
  try {
    return normalizeMeta(JSON.parse(file.text));
  } catch {
    return normalizeMeta({});
  }
}

async function writeMeta(meta) {
  await storage.writeFile(META_FILE_NAME, JSON.stringify({ groups: meta.groups, items: meta.items }, null, 2));
}

function genGroupId() {
  return 'g_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function groupItemsOrder(items, groupId) {
  return Object.keys(items).filter((k) => (items[k].groupId || null) === (groupId || null));
}

function extractItemsFromLines(lines) {
  const items = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue; // blank line / legacy header line
    const legacyMatch = /^\[([ xX])\]\s?(.*)$/.exec(line);
    if (legacyMatch) {
      items.push({ text: legacyMatch[2], legacyChecked: legacyMatch[1].toLowerCase() === 'x' });
    } else {
      items.push({ text: line, legacyChecked: false });
    }
  }
  return items;
}

function buildChecklist(fileName, text, metaEntry, fallbackCreated) {
  const parsedItems = extractItemsFromLines(text.split(/\r?\n/));
  const checkedArr = metaEntry ? metaEntry.checked : null;
  const items = parsedItems.map((it, i) => ({
    text: it.text,
    checked: checkedArr ? !!checkedArr[i] : it.legacyChecked,
  }));
  const name = (metaEntry && metaEntry.name) || fileName.replace(/\.txt$/i, '');
  const created = (metaEntry && metaEntry.created) || fallbackCreated;
  const groupId = (metaEntry && metaEntry.groupId) || null;
  return { name, created, groupId, items };
}

function serializeItems(items) {
  return items.length ? items.map((i) => i.text).join('\n') + '\n' : '';
}

function sanitizeFileName(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim();
}

function formatDate(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString('pl-PL', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch {
    return '';
  }
}

/* ---------- App state ---------- */

let storage = null;
let currentFileName = null;
let currentChecklist = null; // { name, created, items }
let editMode = false;
let homeEditMode = false;
let groupEditMode = false;
let currentGroupContext = null; // { id, name, isUngrouped }

const TRASH_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <polyline points="3 6 5 6 21 6"></polyline>
  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
  <path d="M10 11v6"></path>
  <path d="M14 11v6"></path>
  <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
</svg>`;

const FOLDER_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"></path>
</svg>`;

/* ---------- Group icons ----------
   A curated picker of icons a group can be assigned, covering sport, work,
   home and technical themes plus a few general ones. Stored on the group as
   a plain string id (meta.groups[i].icon); groups created before this
   feature (or with an unrecognized id) fall back to FOLDER_ICON.
*/

function svgIcon(inner) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

const GROUP_ICONS = [
  // Sport
  { id: 'gym', category: 'Sport', label: 'Siłownia', svg: svgIcon('<rect x="1" y="9" width="3" height="6" rx="1"/><rect x="20" y="9" width="3" height="6" rx="1"/><line x1="6" y1="12" x2="18" y2="12"/><rect x="4" y="7" width="2" height="10" rx="1"/><rect x="18" y="7" width="2" height="10" rx="1"/>') },
  { id: 'badminton', category: 'Sport', label: 'Badminton', svg: svgIcon('<path d="M12 22c-1.3 0-2.2-2.6-2.2-5.5c0-1.8.9-2.7 2.2-2.7s2.2.9 2.2 2.7c0 2.9-.9 5.5-2.2 5.5z"/><path d="M12 13.8L7 4.5"/><path d="M12 13.8V2"/><path d="M12 13.8l5-9.3"/>') },
  { id: 'tennis', category: 'Sport', label: 'Tenis', svg: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M6.5 4c3 4 3 12 0 16"/><path d="M17.5 4c-3 4-3 12 0 16"/>') },
  { id: 'table-tennis', category: 'Sport', label: 'Tenis stołowy', svg: svgIcon('<ellipse cx="10" cy="8" rx="5.5" ry="6.5"/><rect x="8.5" y="14" width="3" height="6" rx="1.3"/><circle cx="19" cy="19" r="1.6"/>') },
  { id: 'yoga', category: 'Sport', label: 'Yoga', svg: svgIcon('<circle cx="12" cy="5" r="2"/><path d="M12 7v3.5"/><path d="M6.5 16q5.5-4 11 0"/><path d="M6 9.5q6 4 12 0"/>') },
  { id: 'running', category: 'Sport', label: 'Bieganie', svg: svgIcon('<circle cx="15" cy="4" r="1.8"/><path d="M14 6.5l-2 5.5"/><path d="M12 12l3 3-1 4"/><path d="M12 12l-3 1-2-2"/><path d="M13.5 8l3.5 1.5"/><path d="M13 9l-3-1"/>') },
  { id: 'cycling', category: 'Sport', label: 'Rower', svg: svgIcon('<circle cx="6" cy="17" r="3.2"/><circle cx="18" cy="17" r="3.2"/><path d="M6 17l4-8h4l4 8"/><path d="M10 9h4"/><path d="M9 9l-2.5-3h-2"/>') },
  { id: 'swimming', category: 'Sport', label: 'Pływanie', svg: svgIcon('<circle cx="7" cy="7" r="1.8"/><path d="M7 9l1 4 4 1.5 3-2"/><path d="M2 18q2-2.2 4 0t4 0t4 0t4 0t4 0"/>') },
  { id: 'football', category: 'Sport', label: 'Piłka nożna', svg: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M12 8l3.4 2.5-1.3 4H9.9l-1.3-4z"/><path d="M12 8V4"/><path d="M15.4 10.5l3.8-1"/><path d="M14.1 14.5l2 4.3"/><path d="M9.9 14.5l-2 4.3"/><path d="M8.6 10.5l-3.8-1"/>') },
  { id: 'basketball', category: 'Sport', label: 'Koszykówka', svg: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3v18"/><path d="M5.3 5.3q4.7 4.7 0 13.4"/><path d="M18.7 5.3q-4.7 4.7 0 13.4"/>') },
  { id: 'volleyball', category: 'Sport', label: 'Siatkówka', svg: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M12 3q4 4.5 0 9t0 9"/><path d="M4.5 8q6 2 3 10"/><path d="M6 5.3q7 3 3.5 12.5"/>') },
  { id: 'skiing', category: 'Sport', label: 'Narciarstwo', svg: svgIcon('<circle cx="11" cy="4" r="1.8"/><path d="M10.5 6.5l1.5 5-4 6.5"/><path d="M12 9.5l4 1.5"/><path d="M11 10l-3.5 2"/><line x1="2" y1="21" x2="10" y2="18"/><line x1="6" y1="22" x2="14" y2="19"/>') },
  { id: 'climbing', category: 'Sport', label: 'Wspinaczka', svg: svgIcon('<path d="M2 20L10 6l4 7 2-3 6 10z"/><path d="M13 5l4-2 1 3-3 2z"/>') },
  { id: 'hiking', category: 'Sport', label: 'Wędrówki', svg: svgIcon('<circle cx="19" cy="5" r="1.6"/><path d="M2 20L9 8l4 6 3-4 6 10z"/>') },
  { id: 'golf', category: 'Sport', label: 'Golf', svg: svgIcon('<line x1="12" y1="21" x2="12" y2="4"/><path d="M12 4l7 3-7 3z"/><ellipse cx="12" cy="21" rx="7" ry="1.6"/>') },
  { id: 'boxing', category: 'Sport', label: 'Boks', svg: svgIcon('<path d="M8 10.5V6a2 2 0 0 1 4 0v1a2 2 0 0 1 4 0v1a3 3 0 0 1 3 3v3c0 3-2 5-5 5h-2c-2.5 0-4-1.8-4-4v-4a2 2 0 0 1 2-2z"/><rect x="6.5" y="19" width="9" height="3" rx="1.3"/>') },
  { id: 'martial-arts', category: 'Sport', label: 'Sztuki walki', svg: svgIcon('<circle cx="12" cy="7" r="3"/><path d="M7 21v-4a5 5 0 0 1 5-5v0a5 5 0 0 1 5 5v4"/><path d="M6 15h12"/>') },
  { id: 'air-sports', category: 'Sport', label: 'Sporty lotnicze', svg: svgIcon('<path d="M2 14l19-9-7 19-2.5-7.5z"/><path d="M14 13.5L21 5"/>') },

  // Praca
  { id: 'briefcase', category: 'Praca', label: 'Praca', svg: svgIcon('<rect x="3" y="7" width="18" height="12" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="3" y1="12" x2="21" y2="12"/>') },
  { id: 'laptop', category: 'Praca', label: 'Komputer', svg: svgIcon('<rect x="4" y="4" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>') },
  { id: 'calendar', category: 'Praca', label: 'Kalendarz', svg: svgIcon('<rect x="3" y="5" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="8" y1="3" x2="8" y2="7"/><line x1="16" y1="3" x2="16" y2="7"/>') },
  { id: 'phone-call', category: 'Praca', label: 'Telefon', svg: svgIcon('<path d="M5 4h4l2 5-2.5 1.5a12 12 0 0 0 5.5 5.5L15.5 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>') },
  { id: 'email', category: 'Praca', label: 'E-mail', svg: svgIcon('<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M3 6l9 7 9-7"/>') },
  { id: 'chart', category: 'Praca', label: 'Raporty', svg: svgIcon('<line x1="5" y1="21" x2="5" y2="12"/><line x1="12" y1="21" x2="12" y2="7"/><line x1="19" y1="21" x2="19" y2="15"/><line x1="3" y1="21" x2="21" y2="21"/>') },
  { id: 'office-building', category: 'Praca', label: 'Biuro', svg: svgIcon('<rect x="4" y="3" width="16" height="18" rx="1"/><line x1="8" y1="7" x2="8" y2="7.01"/><line x1="12" y1="7" x2="12" y2="7.01"/><line x1="16" y1="7" x2="16" y2="7.01"/><line x1="8" y1="11" x2="8" y2="11.01"/><line x1="12" y1="11" x2="12" y2="11.01"/><line x1="16" y1="11" x2="16" y2="11.01"/><line x1="8" y1="15" x2="8" y2="15.01"/><line x1="16" y1="15" x2="16" y2="15.01"/><rect x="10" y="15" width="4" height="6"/>') },

  // Dom
  { id: 'house', category: 'Dom', label: 'Dom', svg: svgIcon('<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><rect x="10" y="14" width="4" height="6"/>') },
  { id: 'keys', category: 'Dom', label: 'Klucze', svg: svgIcon('<circle cx="8" cy="8" r="4"/><path d="M11 11l9 9"/><path d="M17 17l2-2"/><path d="M14.5 14.5l2-2"/>') },
  { id: 'cleaning', category: 'Dom', label: 'Sprzątanie', svg: svgIcon('<path d="M14 3l7 7-8.5 8.5a2.1 2.1 0 0 1-3-3z"/><path d="M5 21l4.5-4.5"/><path d="M3 21l1-4 3 3z"/>') },
  { id: 'cooking', category: 'Dom', label: 'Gotowanie', svg: svgIcon('<path d="M4 10h16v3a6 6 0 0 1-6 6H10a6 6 0 0 1-6-6z"/><path d="M2 10h20"/><path d="M9 7c0-1.5 1-1.5 1-3M13 7c0-1.5 1-1.5 1-3"/>') },
  { id: 'laundry', category: 'Dom', label: 'Pranie', svg: svgIcon('<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="13" r="5"/><circle cx="12" cy="13" r="2"/><line x1="8" y1="6" x2="8" y2="6.01"/><line x1="11" y1="6" x2="11" y2="6.01"/>') },
  { id: 'garden', category: 'Dom', label: 'Ogród', svg: svgIcon('<path d="M12 21V10"/><path d="M12 10C12 6 9 4 5 4c0 4 2 7 7 6z"/><path d="M12 13c0-3.5 2.5-5.5 6-5.5c0 3.5-1.5 6-6 5.5z"/>') },
  { id: 'shopping-cart', category: 'Dom', label: 'Zakupy', svg: svgIcon('<circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2 3h3l2.7 12.4a2 2 0 0 0 2 1.6h8.6a2 2 0 0 0 2-1.6L22 7H6"/>') },
  { id: 'bed', category: 'Dom', label: 'Sypialnia', svg: svgIcon('<path d="M2 20v-9a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v3"/><rect x="4" y="10.5" width="6" height="4" rx="1.5"/><path d="M2 20v-6h20v6"/><line x1="2" y1="20" x2="2" y2="22"/><line x1="22" y1="20" x2="22" y2="22"/>') },
  { id: 'lightbulb', category: 'Dom', label: 'Żarówka', svg: svgIcon('<path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>') },

  // Techniczne
  { id: 'wrench', category: 'Techniczne', label: 'Narzędzia', svg: svgIcon('<path d="M14.7 6.3a4 4 0 0 0-5.6 5L2 18.4 5.6 22l7.1-7.1a4 4 0 0 0 5-5.6l-2.8 2.8-2.1-.7-.7-2.1z"/>') },
  { id: 'gear', category: 'Techniczne', label: 'Ustawienia', svg: svgIcon('<circle cx="12" cy="12" r="3"/><path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.4-2-3.4-2.3.8a7.6 7.6 0 0 0-2.6-1.5L14 2h-4l-.5 2.5a7.6 7.6 0 0 0-2.6 1.5l-2.3-.8-2 3.4 2 1.4a7.6 7.6 0 0 0 0 3l-2 1.4 2 3.4 2.3-.8a7.6 7.6 0 0 0 2.6 1.5L10 22h4l.5-2.5a7.6 7.6 0 0 0 2.6-1.5l2.3.8 2-3.4z"/>') },
  { id: 'screwdriver', category: 'Techniczne', label: 'Naprawy', svg: svgIcon('<path d="M8 3l3 3-6.5 6.5a2.1 2.1 0 0 0 3 3L14 9l3 3 3-3-6-6z"/><path d="M4 20l2-2"/>') },
  { id: 'code', category: 'Techniczne', label: 'Kod', svg: svgIcon('<polyline points="9 18 3 12 9 6"/><polyline points="15 6 21 12 15 18"/>') },
  { id: 'wifi', category: 'Techniczne', label: 'Sieć', svg: svgIcon('<path d="M2 8.5a16 16 0 0 1 20 0"/><path d="M5.5 12.5a11 11 0 0 1 13 0"/><path d="M9 16.5a5.5 5.5 0 0 1 6 0"/><line x1="12" y1="20" x2="12" y2="20.01"/>') },
  { id: 'car', category: 'Techniczne', label: 'Samochód', svg: svgIcon('<path d="M4 16V11l2-5h12l2 5v5"/><path d="M4 16h16"/><circle cx="7.5" cy="17.5" r="1.6"/><circle cx="16.5" cy="17.5" r="1.6"/>') },
  { id: 'battery', category: 'Techniczne', label: 'Bateria', svg: svgIcon('<rect x="2" y="8" width="18" height="8" rx="1.5"/><line x1="22" y1="11" x2="22" y2="13"/><line x1="6" y1="11" x2="6" y2="13"/><line x1="10" y1="11" x2="10" y2="13"/>') },
  { id: 'toolbox', category: 'Techniczne', label: 'Skrzynka narzędziowa', svg: svgIcon('<rect x="2" y="9" width="20" height="11" rx="1.5"/><path d="M8 9V6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v3"/><line x1="2" y1="14" x2="22" y2="14"/><line x1="10" y1="14" x2="14" y2="14"/>') },
  { id: 'plug', category: 'Techniczne', label: 'Zasilanie', svg: svgIcon('<path d="M9 2v5M15 2v5"/><path d="M6 7h12v4a6 6 0 0 1-12 0z"/><path d="M12 17v5"/>') },

  // Ogólne
  { id: 'folder', category: 'Ogólne', label: 'Folder', svg: FOLDER_ICON },
  { id: 'star', category: 'Ogólne', label: 'Ulubione', svg: svgIcon('<path d="M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.9-6.2-3.3-6.2 3.3 1.2-6.9-5-4.9 6.9-1z"/>') },
  { id: 'heart', category: 'Ogólne', label: 'Zdrowie', svg: svgIcon('<path d="M12 21s-7.5-4.6-10-9.3C.5 8.4 2.4 5 6 5c2 0 3.5 1 6 3.5C14.5 6 16 5 18 5c3.6 0 5.5 3.4 4 6.7C19.5 16.4 12 21 12 21z"/>') },
  { id: 'book', category: 'Ogólne', label: 'Książka', svg: svgIcon('<path d="M4 5.5c3-1.7 6-1.7 8 0v14c-2-1.7-5-1.7-8 0z"/><path d="M20 5.5c-3-1.7-6-1.7-8 0v14c2-1.7 5-1.7 8 0z"/>') },
  { id: 'music', category: 'Ogólne', label: 'Muzyka', svg: svgIcon('<circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/><path d="M9 18V5l11-2v13"/>') },
  { id: 'travel', category: 'Ogólne', label: 'Podróże', svg: svgIcon('<rect x="5" y="8" width="14" height="13" rx="2"/><path d="M9 8V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v3"/><line x1="12" y1="11" x2="12" y2="18"/><circle cx="9" cy="22" r="1"/><circle cx="15" cy="22" r="1"/>') },
];

function getGroupIconSvg(iconId) {
  const icon = GROUP_ICONS.find((i) => i.id === iconId);
  return icon ? icon.svg : FOLDER_ICON;
}

function pluralChecklists(n) {
  if (n === 1) return 'checklista';
  const lastDigit = n % 10;
  const lastTwo = n % 100;
  if (lastDigit >= 2 && lastDigit <= 4 && !(lastTwo >= 12 && lastTwo <= 14)) return 'checklisty';
  return 'checklist';
}

const screens = {
  unsupported: document.getElementById('unsupported-screen'),
  connect: document.getElementById('connect-screen'),
  resume: document.getElementById('resume-screen'),
  home: document.getElementById('home-screen'),
  group: document.getElementById('group-screen'),
  checklist: document.getElementById('checklist-screen'),
};

function showScreen(name) {
  for (const key of Object.keys(screens)) {
    screens[key].classList.toggle('hidden', key !== name);
  }
}

async function verifyPermission(handle, requestIfNeeded) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  if (requestIfNeeded && (await handle.requestPermission(opts)) === 'granted') return true;
  return false;
}

/* ---------- Directory selection ---------- */

async function pickFolder() {
  const errEl = document.getElementById('connect-error');
  errEl.classList.add('hidden');
  try {
    const handle = await window.showDirectoryPicker();
    storage = createFileSystemStorage(handle);
    await idbSet(HANDLES_STORE, HANDLE_KEY, handle);
    await showHome();
  } catch (err) {
    if (err.name !== 'AbortError') {
      errEl.textContent = 'Nie udało się wybrać folderu: ' + err.message;
      errEl.classList.remove('hidden');
    }
  }
}

async function tryResumeSavedFolder() {
  let saved;
  try {
    saved = await idbGet(HANDLES_STORE, HANDLE_KEY);
  } catch {
    saved = null;
  }
  if (!saved) {
    showScreen('connect');
    return;
  }
  const granted = await verifyPermission(saved, false);
  if (granted) {
    storage = createFileSystemStorage(saved);
    await showHome();
    return;
  }
  document.getElementById('resume-folder-name').textContent = saved.name;
  showScreen('resume');
  document.getElementById('resume-btn').onclick = async () => {
    const ok = await verifyPermission(saved, true);
    if (ok) {
      storage = createFileSystemStorage(saved);
      await showHome();
    }
  };
}

/* ---------- Home screen: list of group folders ---------- */

async function loadChecklistSummaries(meta) {
  const summaries = [];
  let metaChanged = false;
  const fileNames = await storage.listTextFileNames();
  for (const fileName of fileNames) {
    const file = await storage.readFile(fileName);
    if (!file) continue;
    const fallbackCreated = new Date(file.lastModified).toISOString();
    const parsed = buildChecklist(fileName, file.text, meta.items[fileName], fallbackCreated);
    summaries.push({ fileName, ...parsed });

    // Files that exist in storage but have no _meta.json entry (e.g. a .txt dropped
    // into the folder by hand, or from before groups existed) would otherwise be
    // invisible, since group membership is looked up by key in meta.items. Adopt
    // them into "Bez grupy" so every .txt file is always shown somewhere.
    if (!meta.items[fileName]) {
      meta.items[fileName] = {
        name: parsed.name,
        created: parsed.created,
        groupId: parsed.groupId,
        checked: parsed.items.map((i) => i.checked),
      };
      metaChanged = true;
    }
  }
  if (metaChanged) await writeMeta(meta);
  return summaries;
}

async function showHome() {
  homeEditMode = false;
  await renderHome();
  showScreen('home');
  syncFromServerOnLaunchOnce();
}

async function renderHome() {
  updateAppStatusLine();

  const listEl = document.getElementById('groups-list');
  const emptyEl = document.getElementById('empty-state');
  listEl.innerHTML = '';

  const editBtn = document.getElementById('home-edit-btn');
  editBtn.textContent = homeEditMode ? 'Gotowe' : 'Edytuj';
  editBtn.classList.toggle('active', homeEditMode);

  const meta = await readMeta();
  const summaries = await loadChecklistSummaries(meta);
  const byFileName = new Map(summaries.map((s) => [s.fileName, s]));
  const toChecklists = (fileNames) => fileNames.map((fn) => byFileName.get(fn)).filter(Boolean);

  const groups = meta.groups.map((g, idx) => ({
    id: g.id,
    name: g.name,
    icon: g.icon,
    isFirst: idx === 0,
    isLast: idx === meta.groups.length - 1,
    checklists: toChecklists(groupItemsOrder(meta.items, g.id)),
  }));
  const ungrouped = toChecklists(groupItemsOrder(meta.items, null));

  emptyEl.classList.toggle('hidden', groups.length > 0 || ungrouped.length > 0);

  for (const group of groups) {
    listEl.appendChild(renderFolderCard(group));
  }
  if (ungrouped.length > 0) {
    listEl.appendChild(renderFolderCard({ id: null, name: 'Bez grupy', checklists: ungrouped, isUngrouped: true }));
  }
}

function renderFolderCard(group) {
  const editable = homeEditMode && !group.isUngrouped;
  const card = document.createElement('div');
  card.className = 'folder-card';
  card.innerHTML = `
    <div class="folder-card-main">
      <span class="folder-icon${editable ? ' editable' : ''}">${getGroupIconSvg(group.icon)}</span>
      <div class="folder-info">
        ${editable ? '<input type="text" class="folder-name-input">' : '<div class="name"></div>'}
        <div class="meta"></div>
      </div>
    </div>
  `;
  card.querySelector('.meta').textContent =
    `${group.checklists.length} ${pluralChecklists(group.checklists.length)}`;
  card.querySelector('.folder-card-main').addEventListener('click', () => showGroup(group));

  if (editable) {
    const iconEl = card.querySelector('.folder-icon');
    iconEl.setAttribute('role', 'button');
    iconEl.setAttribute('aria-label', 'Zmień ikonę grupy');
    iconEl.addEventListener('click', (e) => {
      e.stopPropagation();
      openIconPicker(group.icon || 'folder', (iconId) => setGroupIcon(group.id, iconId));
    });
  }

  if (editable) {
    const input = card.querySelector('.folder-name-input');
    input.value = group.name;
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('change', () => renameGroup(group.id, input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
    });
  } else {
    card.querySelector('.name').textContent = group.name;
  }

  if (editable) {
    const controls = document.createElement('div');
    controls.className = 'folder-card-controls';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'btn icon small';
    upBtn.setAttribute('aria-label', 'Przesuń grupę w górę');
    upBtn.textContent = '↑';
    upBtn.disabled = group.isFirst;
    upBtn.addEventListener('click', () => moveGroup(group.id, 'up'));

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'btn icon small';
    downBtn.setAttribute('aria-label', 'Przesuń grupę w dół');
    downBtn.textContent = '↓';
    downBtn.disabled = group.isLast;
    downBtn.addEventListener('click', () => moveGroup(group.id, 'down'));

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn icon small danger';
    deleteBtn.setAttribute('aria-label', 'Usuń grupę');
    deleteBtn.innerHTML = TRASH_ICON;
    deleteBtn.addEventListener('click', () => deleteGroup(group.id));

    controls.append(upBtn, downBtn, deleteBtn);
    card.appendChild(controls);
  }

  return card;
}

async function renameGroup(groupId, newName) {
  const trimmed = newName.trim();
  if (!trimmed) return;
  const meta = await readMeta();
  const group = meta.groups.find((g) => g.id === groupId);
  if (!group || group.name === trimmed) return;
  group.name = trimmed;
  await writeMeta(meta);
}

async function deleteGroup(groupId) {
  const meta = await readMeta();
  if (groupItemsOrder(meta.items, groupId).length > 0) {
    alert('Ta grupa nie jest pusta. Usuń najpierw wszystkie checklisty z tej grupy, aby móc ją usunąć.');
    return;
  }
  meta.groups = meta.groups.filter((g) => g.id !== groupId);
  await writeMeta(meta);
  await renderHome();
  autoUploadAfterChange();
}

async function setHomeEditMode(on) {
  homeEditMode = on;
  await renderHome();
}

/* ---------- Group screen: checklists inside one group/folder ---------- */

async function showGroup(group) {
  currentGroupContext = { id: group.id, name: group.name, isUngrouped: !!group.isUngrouped };
  groupEditMode = false;
  await renderGroupScreen();
  showScreen('group');
}

async function renderGroupScreen() {
  document.getElementById('group-title').textContent = currentGroupContext.name;

  const editBtn = document.getElementById('group-edit-btn');
  editBtn.textContent = groupEditMode ? 'Gotowe' : 'Edytuj';
  editBtn.classList.toggle('active', groupEditMode);

  const meta = await readMeta();
  const summaries = await loadChecklistSummaries(meta);
  const byFileName = new Map(summaries.map((s) => [s.fileName, s]));
  const checklists = groupItemsOrder(meta.items, currentGroupContext.id)
    .map((fn) => byFileName.get(fn))
    .filter(Boolean);

  document.getElementById('group-subtitle').textContent =
    `${checklists.length} ${pluralChecklists(checklists.length)}`;

  const listEl = document.getElementById('group-checklist-list');
  const emptyEl = document.getElementById('group-empty-state');
  listEl.innerHTML = '';
  emptyEl.classList.toggle('hidden', checklists.length > 0);

  checklists.forEach((summary, idx) => {
    listEl.appendChild(
      renderChecklistRow(summary, idx === 0, idx === checklists.length - 1, meta.groups)
    );
  });
}

async function setGroupEditMode(on) {
  groupEditMode = on;
  await renderGroupScreen();
}

function renderChecklistRow(summary, isFirst, isLast, allGroups) {
  const checkedCount = summary.items.filter((i) => i.checked).length;
  const card = document.createElement('div');
  card.className = 'checklist-card';
  card.innerHTML = `
    <div class="checklist-card-main">
      <div class="name"></div>
      <div class="meta">
        <span class="date"></span>
        <span class="progress"></span>
      </div>
    </div>
  `;
  card.querySelector('.name').textContent = summary.name;
  card.querySelector('.date').textContent = 'Utworzono: ' + formatDate(summary.created);
  card.querySelector('.progress').textContent = `${checkedCount}/${summary.items.length}`;
  card
    .querySelector('.checklist-card-main')
    .addEventListener('click', () => openChecklist(summary.fileName));

  if (groupEditMode) {
    const controls = document.createElement('div');
    controls.className = 'checklist-card-controls';
    controls.innerHTML = `
      <button type="button" class="btn icon small move-up" aria-label="Przesuń w górę">↑</button>
      <button type="button" class="btn icon small move-down" aria-label="Przesuń w dół">↓</button>
      <select class="group-select" aria-label="Przenieś do grupy"></select>
      <button type="button" class="btn icon small danger delete-checklist" aria-label="Usuń checklistę">${TRASH_ICON}</button>
    `;

    const upBtn = controls.querySelector('.move-up');
    const downBtn = controls.querySelector('.move-down');
    upBtn.disabled = isFirst;
    downBtn.disabled = isLast;
    upBtn.addEventListener('click', () => moveChecklist(summary.fileName, 'up'));
    downBtn.addEventListener('click', () => moveChecklist(summary.fileName, 'down'));

    const select = controls.querySelector('.group-select');
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = 'Bez grupy';
    select.appendChild(noneOpt);
    for (const g of allGroups) {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = g.name;
      select.appendChild(opt);
    }
    select.value = summary.groupId || '';
    select.addEventListener('change', () => moveChecklistToGroup(summary.fileName, select.value || null));

    controls
      .querySelector('.delete-checklist')
      .addEventListener('click', () => deleteChecklist(summary.fileName, summary.name));

    card.appendChild(controls);
  }

  return card;
}

/* ---------- Groups ---------- */

async function createGroup(name, iconId) {
  const trimmed = name.trim();
  if (!trimmed) return;
  const meta = await readMeta();
  meta.groups.push({ id: genGroupId(), name: trimmed, icon: iconId || 'folder' });
  await writeMeta(meta);
  closeNewGroupDialog();
  await renderHome();
  autoUploadAfterChange();
}

async function moveGroup(groupId, direction) {
  const meta = await readMeta();
  const idx = meta.groups.findIndex((g) => g.id === groupId);
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (idx === -1 || swapIdx < 0 || swapIdx >= meta.groups.length) return;
  [meta.groups[idx], meta.groups[swapIdx]] = [meta.groups[swapIdx], meta.groups[idx]];
  await writeMeta(meta);
  await renderHome();
}

async function moveChecklist(fileName, direction) {
  const meta = await readMeta();
  const entry = meta.items[fileName];
  if (!entry) return;
  const groupKeys = groupItemsOrder(meta.items, entry.groupId);
  const idx = groupKeys.indexOf(fileName);
  const swapWith = direction === 'up' ? groupKeys[idx - 1] : groupKeys[idx + 1];
  if (!swapWith) return;

  const allKeys = Object.keys(meta.items);
  const i1 = allKeys.indexOf(fileName);
  const i2 = allKeys.indexOf(swapWith);
  [allKeys[i1], allKeys[i2]] = [allKeys[i2], allKeys[i1]];

  const reordered = {};
  for (const k of allKeys) reordered[k] = meta.items[k];
  meta.items = reordered;
  await writeMeta(meta);
  await renderGroupScreen();
}

async function moveChecklistToGroup(fileName, newGroupId) {
  const meta = await readMeta();
  const entry = meta.items[fileName];
  if (!entry) return;
  entry.groupId = newGroupId || null;
  delete meta.items[fileName];
  meta.items[fileName] = entry; // re-inserting moves the key to the end of its new group's order
  await writeMeta(meta);
  await renderGroupScreen();
}

let pendingNewGroupIconId = 'folder';

function openNewGroupDialog() {
  const dialog = document.getElementById('new-group-dialog');
  const input = document.getElementById('new-group-name');
  input.value = '';
  pendingNewGroupIconId = 'folder';
  document.getElementById('new-group-icon-btn').innerHTML = getGroupIconSvg(pendingNewGroupIconId);
  dialog.classList.remove('hidden');
  input.focus();
}

function closeNewGroupDialog() {
  document.getElementById('new-group-dialog').classList.add('hidden');
}

/* ---------- Icon picker (shared by "new group" and "change group icon") ---------- */

let iconPickerOnSelect = null;

function openIconPicker(currentIconId, onSelect) {
  iconPickerOnSelect = onSelect;
  const grid = document.getElementById('icon-picker-grid');
  grid.innerHTML = '';

  const categories = [...new Set(GROUP_ICONS.map((i) => i.category))];
  for (const category of categories) {
    const header = document.createElement('div');
    header.className = 'icon-picker-category';
    header.textContent = category;
    grid.appendChild(header);

    const row = document.createElement('div');
    row.className = 'icon-picker-row';
    for (const icon of GROUP_ICONS.filter((i) => i.category === category)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-picker-btn' + (icon.id === currentIconId ? ' selected' : '');
      btn.innerHTML = icon.svg;
      btn.title = icon.label;
      btn.setAttribute('aria-label', icon.label);
      btn.addEventListener('click', () => {
        closeIconPicker();
        iconPickerOnSelect(icon.id);
      });
      row.appendChild(btn);
    }
    grid.appendChild(row);
  }

  document.getElementById('icon-picker-dialog').classList.remove('hidden');
}

function closeIconPicker() {
  document.getElementById('icon-picker-dialog').classList.add('hidden');
}

async function setGroupIcon(groupId, iconId) {
  const meta = await readMeta();
  const group = meta.groups.find((g) => g.id === groupId);
  if (!group) return;
  group.icon = iconId;
  await writeMeta(meta);
  await renderHome();
}

/* ---------- Create checklist ---------- */

function openNewChecklistDialog() {
  const dialog = document.getElementById('new-checklist-dialog');
  const input = document.getElementById('new-checklist-name');
  input.value = '';
  dialog.classList.remove('hidden');
  input.focus();
}

function closeNewChecklistDialog() {
  document.getElementById('new-checklist-dialog').classList.add('hidden');
}

async function createChecklist(name, groupId) {
  const trimmed = name.trim();
  if (!trimmed) return;

  let fileName = sanitizeFileName(trimmed) + '.txt';
  const existingNames = new Set(
    (await storage.listTextFileNames()).map((n) => n.toLowerCase())
  );
  if (existingNames.has(fileName.toLowerCase())) {
    fileName = sanitizeFileName(trimmed) + '-' + Date.now() + '.txt';
  }

  await storage.writeFile(fileName, '');

  const meta = await readMeta();
  meta.items[fileName] = {
    name: trimmed,
    created: new Date().toISOString(),
    groupId: groupId || null,
    checked: [],
  };
  await writeMeta(meta);

  closeNewChecklistDialog();
  await openChecklist(fileName);
  setEditMode(true);
  autoUploadAfterChange();
}

async function deleteChecklist(fileName, name) {
  const ok = confirm(`Usunąć checklistę "${name}" na stałe? Tej operacji nie można cofnąć.`);
  if (!ok) return;

  const meta = await readMeta();
  delete meta.items[fileName];
  await writeMeta(meta);
  await storage.deleteFile(fileName);

  await renderGroupScreen();
  autoUploadAfterChange();
}

/* ---------- Checklist screen ---------- */

async function openChecklist(fileName) {
  currentFileName = fileName;
  const file = await storage.readFile(fileName);
  const meta = await readMeta();
  const fallbackCreated = new Date((file && file.lastModified) || Date.now()).toISOString();
  currentChecklist = buildChecklist(fileName, (file && file.text) || '', meta.items[fileName], fallbackCreated);
  setEditMode(false);
  showScreen('checklist');
}

function setEditMode(on) {
  editMode = on;
  const btn = document.getElementById('edit-mode-btn');
  btn.textContent = editMode ? 'Gotowe' : 'Edytuj listę';
  btn.classList.toggle('active', editMode);
  document.getElementById('add-item-form').classList.toggle('hidden', !editMode);
  renderChecklist();
}

function renderChecklist() {
  document.getElementById('checklist-title').textContent = currentChecklist.name;
  document.getElementById('checklist-date').textContent =
    'Utworzono: ' + formatDate(currentChecklist.created);

  const listEl = document.getElementById('item-list');
  listEl.innerHTML = '';

  const lastIndex = currentChecklist.items.length - 1;

  currentChecklist.items.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'item-row' + (item.checked ? ' checked' : '');
    const checkboxId = 'item-' + index;

    const textHtml = editMode
      ? `<input type="text" class="item-edit-input" value="">`
      : `<label for="${checkboxId}"></label>`;

    row.innerHTML = `
      <input type="checkbox" id="${checkboxId}" ${item.checked ? 'checked' : ''}>
      ${textHtml}
      ${editMode ? `
        <button type="button" class="btn icon small move-up" aria-label="Przesuń w górę">↑</button>
        <button type="button" class="btn icon small move-down" aria-label="Przesuń w dół">↓</button>
        <button type="button" class="btn icon danger" aria-label="Usuń pozycję">${TRASH_ICON}</button>
      ` : ''}
    `;

    row.querySelector('input[type="checkbox"]').addEventListener('change', () => toggleItem(index));

    if (editMode) {
      const textInput = row.querySelector('.item-edit-input');
      textInput.value = item.text;
      textInput.addEventListener('change', () => renameItem(index, textInput.value));
      textInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') textInput.blur();
      });

      const upBtn = row.querySelector('.move-up');
      const downBtn = row.querySelector('.move-down');
      upBtn.disabled = index === 0;
      downBtn.disabled = index === lastIndex;
      upBtn.addEventListener('click', () => moveItem(index, 'up'));
      downBtn.addEventListener('click', () => moveItem(index, 'down'));

      row.querySelector('.btn.icon.danger').addEventListener('click', () => removeItem(index));
    } else {
      row.querySelector('label').textContent = item.text;
    }

    listEl.appendChild(row);
  });
}

async function saveCurrentChecklist() {
  await storage.writeFile(currentFileName, serializeItems(currentChecklist.items));

  const meta = await readMeta();
  meta.items[currentFileName] = {
    name: currentChecklist.name,
    created: currentChecklist.created,
    groupId: currentChecklist.groupId || null,
    checked: currentChecklist.items.map((i) => i.checked),
  };
  await writeMeta(meta);
}

async function toggleItem(index) {
  currentChecklist.items[index].checked = !currentChecklist.items[index].checked;
  await saveCurrentChecklist();
  renderChecklist();
}

async function renameItem(index, newText) {
  const trimmed = newText.trim();
  if (!trimmed || trimmed === currentChecklist.items[index].text) return;
  currentChecklist.items[index].text = trimmed;
  await saveCurrentChecklist();
}

async function moveItem(index, direction) {
  const swapWith = direction === 'up' ? index - 1 : index + 1;
  if (swapWith < 0 || swapWith >= currentChecklist.items.length) return;
  const items = currentChecklist.items;
  [items[index], items[swapWith]] = [items[swapWith], items[index]];
  await saveCurrentChecklist();
  renderChecklist();
}

async function removeItem(index) {
  currentChecklist.items.splice(index, 1);
  await saveCurrentChecklist();
  renderChecklist();
  autoUploadAfterChange();
}

async function addItem(text) {
  const trimmed = text.trim();
  if (!trimmed) return;
  currentChecklist.items.push({ checked: false, text: trimmed });
  await saveCurrentChecklist();
  renderChecklist();
  autoUploadAfterChange();
}

async function resetChecklist() {
  currentChecklist.items.forEach((item) => (item.checked = false));
  await saveCurrentChecklist();
  renderChecklist();
}

/* ---------- Backup export / import ----------
   A single .json snapshot of every .txt file plus _meta.json. This is the
   bridge between the two storage backends: export on desktop (folder mode),
   import on a phone (IndexedDB mode) or vice versa, or just keep it as a
   backup. Groups are merged by id and items are merged by file name so
   importing never wipes out local checklists that aren't part of the backup.
*/

async function buildBackupPayload() {
  const meta = await readMeta();
  const fileNames = await storage.listTextFileNames();
  const files = {};
  for (const name of fileNames) {
    const file = await storage.readFile(name);
    files[name] = file ? file.text : '';
  }
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    meta: { groups: meta.groups, items: meta.items },
    files,
  };
}

async function exportBackup() {
  const payload = await buildBackupPayload();
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `checklisty-backup-${payload.exportedAt.slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function applyImportedBackupText(jsonText, options = {}) {
  const { silent = false } = options;
  let payload;
  try {
    payload = JSON.parse(jsonText);
  } catch {
    if (!silent) alert('Nie udało się odczytać kopii zapasowej — to nie jest poprawny plik JSON.');
    return;
  }
  if (!payload || typeof payload !== 'object' || !payload.files || !payload.meta || !Array.isArray(payload.meta.groups)) {
    if (!silent) alert('To nie wygląda na kopię zapasową z tej aplikacji.');
    return;
  }

  const fileNames = Object.keys(payload.files);

  if (!silent) {
    const ok = confirm(
      `Zaimportować kopię zapasową (${fileNames.length} ${pluralChecklists(fileNames.length)})? ` +
        'Checklisty o tych samych nazwach plików zostaną nadpisane treścią z kopii.'
    );
    if (!ok) return;
  }

  for (const name of fileNames) {
    await storage.writeFile(name, payload.files[name] || '');
  }

  const currentMeta = await readMeta();
  const mergedGroupsById = new Map(currentMeta.groups.map((g) => [g.id, g]));
  for (const g of payload.meta.groups) {
    mergedGroupsById.set(g.id, { id: g.id, name: g.name });
  }
  const mergedGroups = Array.from(mergedGroupsById.values());
  const mergedItems = { ...currentMeta.items, ...payload.meta.items };
  const validGroupIds = new Set(mergedGroups.map((g) => g.id));
  for (const item of Object.values(mergedItems)) {
    if (item.groupId && !validGroupIds.has(item.groupId)) item.groupId = null;
  }

  await writeMeta({ groups: mergedGroups, items: mergedItems });

  if (!silent) {
    await showHome();
    alert('Import zakończony.');
  }
}

async function importBackupFile(file) {
  await applyImportedBackupText(await file.text());
}

/* ---------- Backup server: Cloudflare Worker ----------
   Your own tiny serverless endpoint (see worker/backup-worker.js) — one URL
   plus one shared secret token, same idea as a classic backup.php but hosted
   for free on Cloudflare instead of needing PHP.
*/

const BACKUP_URL_KEY = 'backupServerUrl';
const BACKUP_TOKEN_KEY = 'backupServerToken';

function getBackupServerConfig() {
  return {
    url: localStorage.getItem(BACKUP_URL_KEY) || '',
    token: localStorage.getItem(BACKUP_TOKEN_KEY) || '',
  };
}

function saveBackupServerConfig(url, token) {
  localStorage.setItem(BACKUP_URL_KEY, url.trim());
  localStorage.setItem(BACKUP_TOKEN_KEY, token.trim());
}

function openSettingsDialog() {
  document.getElementById('settings-dialog').classList.remove('hidden');
}

function closeSettingsDialog() {
  document.getElementById('settings-dialog').classList.add('hidden');
}

function openBackupDialog() {
  const { url, token } = getBackupServerConfig();
  document.getElementById('backup-server-url').value = url;
  document.getElementById('backup-server-token').value = token;
  document.getElementById('backup-dialog').classList.remove('hidden');
}

function closeBackupDialog() {
  document.getElementById('backup-dialog').classList.add('hidden');
}

async function uploadBackupToServer(options = {}) {
  const { silent = false } = options;
  const { url, token } = getBackupServerConfig();
  if (!url) {
    if (!silent) alert('Najpierw wpisz i zapisz adres swojego Cloudflare Workera.');
    return;
  }
  try {
    const payload = await buildBackupPayload();
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Backup-Token': token },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error('serwer odpowiedział ' + res.status);
    recordSyncTimestamp();
    updateAppStatusLine();
    if (!silent) alert('Kopia zapasowa wysłana na serwer.');
  } catch (err) {
    if (!silent) alert('Nie udało się wysłać kopii zapasowej: ' + err.message);
  }
}

async function downloadBackupFromServer(options = {}) {
  const { silent = false } = options;
  const { url, token } = getBackupServerConfig();
  if (!url) {
    if (!silent) alert('Najpierw wpisz i zapisz adres swojego Cloudflare Workera.');
    return;
  }
  try {
    const res = await fetch(url, { headers: { 'X-Backup-Token': token } });
    if (!res.ok) throw new Error('serwer odpowiedział ' + res.status);
    recordSyncTimestamp();
    updateAppStatusLine();
    await applyImportedBackupText(await res.text(), { silent });
  } catch (err) {
    if (!silent) alert('Nie udało się pobrać kopii zapasowej: ' + err.message);
  }
}

/* Fire-and-forget upload after a structural change (add/remove group,
   checklist, or item). Never awaited by callers and never shows a popup —
   if it fails (offline, misconfigured), the next successful auto-upload
   will simply catch it up. */
function autoUploadAfterChange() {
  uploadBackupToServer({ silent: true });
}

let hasSyncedOnLaunch = false;

/* Fire-and-forget, one-shot-per-page-load silent pull from the configured
   server, triggered the first time the home screen is reached after launch.
   Refreshes the home screen afterwards if anything changed. */
function syncFromServerOnLaunchOnce() {
  if (hasSyncedOnLaunch) return;
  hasSyncedOnLaunch = true;
  downloadBackupFromServer({ silent: true }).then(() => {
    if (!screens.home.classList.contains('hidden')) renderHome();
  });
}

/* ---------- Wire up UI events ---------- */

function init() {
  document.getElementById('pick-folder-btn').addEventListener('click', pickFolder);
  document.getElementById('change-folder-btn').addEventListener('click', pickFolder);

  document.getElementById('settings-btn').innerHTML = getGroupIconSvg('gear');
  document.getElementById('settings-btn').addEventListener('click', openSettingsDialog);
  document.getElementById('settings-dialog-close').addEventListener('click', closeSettingsDialog);
  document.getElementById('settings-backup-btn').addEventListener('click', () => {
    closeSettingsDialog();
    openBackupDialog();
  });
  document.getElementById('settings-change-folder-btn').addEventListener('click', () => {
    closeSettingsDialog();
    pickFolder();
  });

  document.getElementById('new-checklist-cancel').addEventListener('click', closeNewChecklistDialog);
  document.getElementById('new-checklist-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const groupId = currentGroupContext ? currentGroupContext.id : null;
    createChecklist(document.getElementById('new-checklist-name').value, groupId);
  });

  document.getElementById('new-group-btn').addEventListener('click', () => openNewGroupDialog());
  document.getElementById('new-group-cancel').addEventListener('click', closeNewGroupDialog);
  document.getElementById('new-group-form').addEventListener('submit', (e) => {
    e.preventDefault();
    createGroup(document.getElementById('new-group-name').value, pendingNewGroupIconId);
  });
  document.getElementById('new-group-icon-btn').addEventListener('click', () => {
    openIconPicker(pendingNewGroupIconId, (iconId) => {
      pendingNewGroupIconId = iconId;
      document.getElementById('new-group-icon-btn').innerHTML = getGroupIconSvg(iconId);
    });
  });
  document.getElementById('icon-picker-close').addEventListener('click', closeIconPicker);
  document.getElementById('home-edit-btn').addEventListener('click', () => setHomeEditMode(!homeEditMode));

  document.getElementById('group-back-btn').addEventListener('click', showHome);
  document.getElementById('group-add-btn').addEventListener('click', () => openNewChecklistDialog());
  document.getElementById('group-edit-btn').addEventListener('click', () => setGroupEditMode(!groupEditMode));

  document.getElementById('back-btn').addEventListener('click', () => {
    if (currentGroupContext) showGroup(currentGroupContext);
    else showHome();
  });
  document.getElementById('reset-btn').addEventListener('click', resetChecklist);
  document.getElementById('edit-mode-btn').addEventListener('click', () => setEditMode(!editMode));

  document.getElementById('add-item-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('add-item-input');
    addItem(input.value);
    input.value = '';
    input.focus();
  });
  // Safety net for browsers where the on-screen keyboard doesn't shrink the
  // dynamic viewport (dvh) as expected — nudge the field into view manually.
  document.getElementById('add-item-input').addEventListener('focus', (e) => {
    setTimeout(() => e.target.scrollIntoView({ block: 'center', behavior: 'smooth' }), 250);
  });

  document.getElementById('backup-dialog-close').addEventListener('click', closeBackupDialog);

  document.getElementById('export-btn').addEventListener('click', exportBackup);
  const importInput = document.getElementById('import-file-input');
  document.getElementById('import-btn').addEventListener('click', () => importInput.click());
  importInput.addEventListener('change', () => {
    const file = importInput.files[0];
    importInput.value = '';
    if (file) importBackupFile(file);
  });

  document.getElementById('backup-server-save-btn').addEventListener('click', () => {
    saveBackupServerConfig(
      document.getElementById('backup-server-url').value,
      document.getElementById('backup-server-token').value
    );
    alert('Zapisano ustawienia.');
  });
  document.getElementById('backup-upload-btn').addEventListener('click', uploadBackupToServer);
  document.getElementById('backup-download-btn').addEventListener('click', downloadBackupFromServer);

  if (!('indexedDB' in window)) {
    showScreen('unsupported');
    return;
  }

  // Some Android Chrome builds expose `showDirectoryPicker` without actually
  // supporting real folder access (calls throw "not allowed by the user
  // agent"), so feature-detection alone is unreliable there. Force the
  // IndexedDB backend on Android regardless of what the API surface reports.
  const supportsFileSystemAccess = 'showDirectoryPicker' in window && !/Android/i.test(navigator.userAgent);

  if (supportsFileSystemAccess) {
    tryResumeSavedFolder();
  } else {
    storage = createIndexedDbStorage();
    document.getElementById('settings-change-folder-btn').classList.add('hidden');
    showHome();
  }
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

init();
