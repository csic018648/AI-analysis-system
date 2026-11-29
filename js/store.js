// Settings (localStorage) and history (IndexedDB).
import { PROVIDERS } from './providers.js';

const SKEY = 'truthlens.settings.v1';
const KKEY = 'truthlens.keys.v1';

export function defaultSettings() {
  const providers = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    providers[id] = { enabled: false, model: p.defaultModel, baseUrl: p.defaultBaseUrl || '', key: '', models: [] };
  }
  const nav = (navigator.language || 'zh-TW').toLowerCase();
  const lang = nav.startsWith('zh') ? (/(cn|sg|hans)/.test(nav) ? 'zh-CN' : 'zh-TW') : 'en';
  return { providers, frames: 12, res: 1024, geminiVideo: true, remember: true, lang, selected: [], search: false, fetcherUrl: '', fetcherToken: '' };
}

export function loadSettings() {
  const d = defaultSettings();
  try {
    const s = JSON.parse(localStorage.getItem(SKEY) || '{}');
    Object.assign(d, { ...s, providers: d.providers });
    for (const id of Object.keys(d.providers)) Object.assign(d.providers[id], s.providers?.[id] || {});
    const keys = JSON.parse(localStorage.getItem(KKEY) || sessionStorage.getItem(KKEY) || '{}');
    for (const id of Object.keys(d.providers)) d.providers[id].key = keys[id] || '';
    d.fetcherToken = keys._fetcherToken || '';
  } catch { /* corrupted -> defaults */ }
  return d;
}

export function saveSettings(s) {
  const copy = JSON.parse(JSON.stringify(s));
  const keys = {};
  for (const [id, p] of Object.entries(copy.providers)) { keys[id] = p.key || ''; delete p.key; }
  keys._fetcherToken = copy.fetcherToken || ''; delete copy.fetcherToken;
  localStorage.setItem(SKEY, JSON.stringify(copy));
  if (s.remember) { localStorage.setItem(KKEY, JSON.stringify(keys)); sessionStorage.removeItem(KKEY); }
  else { sessionStorage.setItem(KKEY, JSON.stringify(keys)); localStorage.removeItem(KKEY); }
}

export function isConfigured(id, p) {
  if (!p.enabled) return false;
  if (id === 'custom') return !!(p.baseUrl && p.model);
  return !!p.key;
}

/* ------------------------------ History ------------------------------ */

const DB = 'truthlens';
const STORE = 'reports';

function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const st = t.objectStore(STORE);
    const out = fn(st);
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
  });
}

export async function saveReport(rep) {
  try { await tx('readwrite', st => st.put(rep)); } catch (e) { console.warn('history save failed', e); }
}
export async function listReports() {
  try {
    const all = await tx('readonly', st => st.getAll());
    return (all || []).sort((a, b) => b.createdAt - a.createdAt);
  } catch { return []; }
}
export async function getReport(id) { return tx('readonly', st => st.get(id)); }
export async function deleteReport(id) { return tx('readwrite', st => st.delete(id)); }
export async function clearReports() { return tx('readwrite', st => st.clear()); }
