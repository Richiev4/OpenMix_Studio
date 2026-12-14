import { isSupportedAudioFile } from '../audio/analysis';
import { readAudioFileArtist } from '../audio/metadata';
import {
  getDesktopApi,
  mapDesktopFolderScanToFiles,
  resolveDesktopFilePath,
} from '../platform/desktopBridge';
import type {
  DjFolderDiffSummary,
  DjFolderSnapshot,
  FolderAudioFile,
  FolderFileSnapshotEntry,
  TrackAnalysisMeta,
} from '../types/audio';

const DB_NAME = 'obsidian-deck-studio';
const DB_VERSION = 2;
const STORE_HANDLES = 'handles';
const STORE_PROJECTS = 'projects';
const STORE_ANALYSIS_CACHE = 'trackAnalysisCache';
const DJ_FOLDER_KEY = 'dj-folder-handle';
const DJ_FOLDERS_KEY = 'dj-folder-handles-v2';
const DJ_FOLDER_SNAPSHOT_KEY = 'dj-folder-snapshot';
const DJ_FOLDER_SNAPSHOTS_KEY = 'dj-folder-snapshots-v2';
const LEGACY_DJ_FOLDER_ID = 'legacy-dj-folder';

export type FolderPermissionState = 'granted' | 'prompt' | 'denied';

/** Narrow interface for File System Access API permission methods that vary across TS DOM libs. */
export interface DirectoryHandleLike extends FileSystemDirectoryHandle {
  queryPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<FolderPermissionState>;
  requestPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<FolderPermissionState>;
}

/** Persisted entry stored in IndexedDB for each linked DJ Folder handle. */
export interface PersistedDjFolderHandle {
  id: string;
  name: string;
  handle: DirectoryHandleLike;
  addedAt: number;
}

/** Generates a unique identifier for a newly linked DJ Folder. */
export function createDjFolderId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `djf-${crypto.randomUUID()}`;
  }
  return `djf-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Returns a stable, folder-scoped key for a FolderAudioFile so files across folders never collide. */
export function getFolderFileKey(
  file: Pick<FolderAudioFile, 'folderId' | 'relativePath'>
): string {
  return file.folderId
    ? `${file.folderId}::${file.relativePath.toLowerCase()}`
    : file.relativePath.toLowerCase();
}

/** Checks whether two DirectoryHandles point to the same directory on disk. */
export async function isSameDirectoryHandle(
  a: DirectoryHandleLike,
  b: DirectoryHandleLike
): Promise<boolean> {
  try {
    if (typeof a.isSameEntry === 'function') {
      return await a.isSameEntry(b);
    }
  } catch {
    // Fall through if handle comparison fails
  }
  return false;
}

/** Error thrown when showDirectoryPicker is unavailable or blocked (e.g. iframe / Safari). */
export class DjFolderPickerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DjFolderPickerUnavailableError';
  }
}

export function isFileSystemAccessSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

/** Opens the shared IndexedDB database used for persisted folder handles and autosave manifests. */
export function openStudioDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser context.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES);
      }
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS);
      }
      if (!db.objectStoreNames.contains(STORE_ANALYSIS_CACHE)) {
        db.createObjectStore(STORE_ANALYSIS_CACHE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB.'));
  });
}

/** Builds a stable cache key for an audio file based on its name, byte size, and modified timestamp. */
export function getFolderFileCacheKey(
  file: Pick<FolderAudioFile, 'fileName' | 'fileSize' | 'lastModified'>
): string {
  return `v4::${file.fileName.toLowerCase()}::${file.fileSize}::${file.lastModified}`;
}

function getLegacyV3CacheKey(
  file: Pick<FolderAudioFile, 'fileName' | 'fileSize' | 'lastModified'>
): string {
  return `v3::${file.fileName.toLowerCase()}::${file.fileSize}::${file.lastModified}`;
}

function getFolderFileTagCacheKey(
  file: Pick<FolderAudioFile, 'fileName' | 'fileSize' | 'lastModified'>
): string {
  return `tag-v1::${file.fileName.toLowerCase()}::${file.fileSize}::${file.lastModified}`;
}

interface CachedTagMeta {
  artist: string;
}

async function loadCachedAnalysisAndTagMaps(): Promise<{
  analysis: Map<string, TrackAnalysisMeta>;
  tags: Map<string, CachedTagMeta>;
}> {
  const analysis = new Map<string, TrackAnalysisMeta>();
  const tags = new Map<string, CachedTagMeta>();
  try {
    const db = await openStudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_ANALYSIS_CACHE, 'readonly');
      const store = tx.objectStore(STORE_ANALYSIS_CACHE);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          if (typeof cursor.key === 'string' && cursor.value) {
            if (cursor.key.startsWith('tag-v1::')) {
              tags.set(cursor.key, cursor.value as CachedTagMeta);
            } else {
              analysis.set(cursor.key, cursor.value as TrackAnalysisMeta);
            }
          }
          cursor.continue();
        } else {
          resolve();
        }
      };
      req.onerror = () => reject(req.error);
    });
    db.close();
  } catch {
    // Non-fatal in private browsing or restricted contexts
  }
  return { analysis, tags };
}

async function saveCachedTagBatch(entries: Array<[string, CachedTagMeta]>): Promise<void> {
  if (entries.length === 0) return;
  try {
    const db = await openStudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_ANALYSIS_CACHE, 'readwrite');
      const store = tx.objectStore(STORE_ANALYSIS_CACHE);
      for (const [key, val] of entries) {
        store.put(val, key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

/** Loads all cached pre-analyzed track metadata entries from IndexedDB in a single read transaction. */
export async function loadCachedTrackAnalysisMap(): Promise<Map<string, TrackAnalysisMeta>> {
  const { analysis } = await loadCachedAnalysisAndTagMaps();
  return analysis;
}

/** Persists pre-analyzed BPM/Key/duration metadata for a single audio file in IndexedDB. */
export async function saveCachedTrackAnalysis(
  cacheKey: string,
  meta: TrackAnalysisMeta
): Promise<void> {
  try {
    const db = await openStudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_ANALYSIS_CACHE, 'readwrite');
      tx.objectStore(STORE_ANALYSIS_CACHE).put(meta, cacheKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

/** Attaches previously cached BPM/Key metadata and embedded Artist tags onto scanned FolderAudioFile entries. */
export async function hydrateFolderFilesWithCache(
  files: FolderAudioFile[]
): Promise<FolderAudioFile[]> {
  if (files.length === 0) return files;
  const { analysis: cache, tags: tagCache } = await loadCachedAnalysisAndTagMaps();

  const hydrated = files.map((item) => {
    let next = item;
    if (!next.analysis) {
      const cachedV4 = cache.get(getFolderFileCacheKey(item));
      if (cachedV4) {
        next = { ...next, analysis: cachedV4 };
      } else {
        const legacyV3 = cache.get(getLegacyV3CacheKey(item));
        if (legacyV3?.manualBeatgrid) {
          next = { ...next, analysis: legacyV3 };
        }
      }
    }

    if (next.artist === undefined) {
      const cachedTag = tagCache.get(getFolderFileTagCacheKey(item));
      if (cachedTag && cachedTag.artist) {
        next = { ...next, artist: cachedTag.artist };
      }
    }

    return next;
  });

  // Extract embedded Artist tags from uncached browser File objects in bounded parallel batches
  const uncachedTagIndices: number[] = [];
  for (let i = 0; i < hydrated.length; i++) {
    const item = hydrated[i];
    if (item.artist !== undefined || !item.file) continue;
    if (tagCache.has(getFolderFileTagCacheKey(item))) continue;
    uncachedTagIndices.push(i);
  }

  if (uncachedTagIndices.length > 0) {
    const newlyCached: Array<[string, CachedTagMeta]> = [];
    const concurrency = 8;
    let cursor = 0;

    const worker = async () => {
      while (cursor < uncachedTagIndices.length) {
        const idx = uncachedTagIndices[cursor++];
        const item = hydrated[idx];
        if (!item.file) continue;
        const artist = await readAudioFileArtist(item.file);
        newlyCached.push([getFolderFileTagCacheKey(item), { artist: artist ?? '' }]);
        if (artist) {
          hydrated[idx] = { ...item, artist };
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, uncachedTagIndices.length) }, () => worker())
    );
    await saveCachedTagBatch(newlyCached);
  }

  return hydrated;
}

/** Saves the full ordered list of persisted DJ folder handles to IndexedDB. */
export async function saveDjFolderHandles(entries: PersistedDjFolderHandle[]): Promise<void> {
  try {
    const db = await openStudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readwrite');
      const store = tx.objectStore(STORE_HANDLES);
      store.put(entries, DJ_FOLDERS_KEY);
      if (entries.length === 0) {
        store.delete(DJ_FOLDER_KEY);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Could not save folder handles.'));
    });
    db.close();
  } catch {
    // Non-fatal in private browsing or restricted contexts
  }
}

/**
 * Loads all persisted DJ folder handles from IndexedDB, automatically migrating
 * any legacy single-folder handle and snapshot into the multi-folder store.
 */
export async function loadDjFolderHandles(): Promise<PersistedDjFolderHandle[]> {
  try {
    const db = await openStudioDb();
    const { multi, legacy, legacySnapshot, existingSnapshots } = await new Promise<{
      multi: PersistedDjFolderHandle[] | undefined;
      legacy: DirectoryHandleLike | undefined;
      legacySnapshot: DjFolderSnapshot | undefined;
      existingSnapshots: Record<string, DjFolderSnapshot> | undefined;
    }>((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const store = tx.objectStore(STORE_HANDLES);
      const rMulti = store.get(DJ_FOLDERS_KEY);
      const rLegacy = store.get(DJ_FOLDER_KEY);
      const rLegacySnap = store.get(DJ_FOLDER_SNAPSHOT_KEY);
      const rMultiSnaps = store.get(DJ_FOLDER_SNAPSHOTS_KEY);
      tx.oncomplete = () =>
        resolve({
          multi: rMulti.result as PersistedDjFolderHandle[] | undefined,
          legacy: rLegacy.result as DirectoryHandleLike | undefined,
          legacySnapshot: rLegacySnap.result as DjFolderSnapshot | undefined,
          existingSnapshots: rMultiSnaps.result as Record<string, DjFolderSnapshot> | undefined,
        });
      tx.onerror = () => reject(tx.error);
    });

    if (Array.isArray(multi)) {
      db.close();
      return multi.filter((e) => Boolean(e && e.id && e.handle));
    }

    if (legacy) {
      const migrated: PersistedDjFolderHandle[] = [
        {
          id: LEGACY_DJ_FOLDER_ID,
          name: legacy.name,
          handle: legacy,
          addedAt: Date.now(),
        },
      ];
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_HANDLES, 'readwrite');
        const store = tx.objectStore(STORE_HANDLES);
        store.put(migrated, DJ_FOLDERS_KEY);
        if (legacySnapshot) {
          const nextSnaps: Record<string, DjFolderSnapshot> = {
            ...(existingSnapshots ?? {}),
            [LEGACY_DJ_FOLDER_ID]: legacySnapshot,
          };
          store.put(nextSnaps, DJ_FOLDER_SNAPSHOTS_KEY);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return migrated;
    }

    db.close();
    return [];
  } catch {
    return [];
  }
}

export async function saveDjFolderHandle(handle: DirectoryHandleLike): Promise<void> {
  const existing = await loadDjFolderHandles();
  for (const entry of existing) {
    if (await isSameDirectoryHandle(entry.handle, handle)) {
      return;
    }
  }
  await saveDjFolderHandles([
    ...existing,
    { id: createDjFolderId(), name: handle.name, handle, addedAt: Date.now() },
  ]);
}

export async function loadDjFolderHandle(): Promise<DirectoryHandleLike | null> {
  const entries = await loadDjFolderHandles();
  return entries[0]?.handle ?? null;
}

export async function clearDjFolderHandle(): Promise<void> {
  await saveDjFolderHandles([]);
}

/** Saves a lightweight snapshot of a specific DJ folder's contents to detect changes on next startup. */
export async function saveDjFolderSnapshotById(
  folderId: string,
  folderName: string,
  files: FolderAudioFile[]
): Promise<void> {
  const entries: FolderFileSnapshotEntry[] = files.map((f) => ({
    relativePath: f.relativePath,
    fileName: f.fileName,
    fileSize: f.fileSize,
    lastModified: f.lastModified,
  }));
  const snapshot: DjFolderSnapshot = {
    folderName,
    scannedAt: Date.now(),
    files: entries,
  };
  try {
    const db = await openStudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readwrite');
      const store = tx.objectStore(STORE_HANDLES);
      const req = store.get(DJ_FOLDER_SNAPSHOTS_KEY);
      req.onsuccess = () => {
        const current = (req.result as Record<string, DjFolderSnapshot> | undefined) ?? {};
        store.put({ ...current, [folderId]: snapshot }, DJ_FOLDER_SNAPSHOTS_KEY);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Could not save folder snapshot.'));
    });
    db.close();
  } catch {
    // Non-fatal in private browsing or restricted contexts
  }
}

/** Loads the previously persisted snapshot for a specific DJ folder from IndexedDB. */
export async function loadDjFolderSnapshotById(
  folderId: string
): Promise<DjFolderSnapshot | null> {
  try {
    const db = await openStudioDb();
    const snapshot = await new Promise<DjFolderSnapshot | null>((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const store = tx.objectStore(STORE_HANDLES);
      const req = store.get(DJ_FOLDER_SNAPSHOTS_KEY);
      req.onsuccess = () => {
        const map = req.result as Record<string, DjFolderSnapshot> | undefined;
        resolve(map?.[folderId] ?? null);
      };
      req.onerror = () => reject(req.error);
    });
    db.close();
    return snapshot;
  } catch {
    return null;
  }
}

/** Removes the persisted snapshot for a removed DJ folder. */
export async function deleteDjFolderSnapshotById(folderId: string): Promise<void> {
  try {
    const db = await openStudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readwrite');
      const store = tx.objectStore(STORE_HANDLES);
      const req = store.get(DJ_FOLDER_SNAPSHOTS_KEY);
      req.onsuccess = () => {
        const current = (req.result as Record<string, DjFolderSnapshot> | undefined) ?? {};
        if (folderId in current) {
          const next = { ...current };
          delete next[folderId];
          store.put(next, DJ_FOLDER_SNAPSHOTS_KEY);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore cleanup errors
  }
}

/** Legacy single-folder snapshot save wrapper. */
export async function saveDjFolderSnapshot(
  folderName: string,
  files: FolderAudioFile[]
): Promise<void> {
  await saveDjFolderSnapshotById(LEGACY_DJ_FOLDER_ID, folderName, files);
}

/** Legacy single-folder snapshot load wrapper. */
export async function loadDjFolderSnapshot(): Promise<DjFolderSnapshot | null> {
  return loadDjFolderSnapshotById(LEGACY_DJ_FOLDER_ID);
}

/** Compares a newly scanned file list against a previously stored folder snapshot. */
export function diffFolderSnapshots(
  previous: DjFolderSnapshot | null,
  currentFolderName: string,
  currentFiles: FolderAudioFile[],
  folderId?: string
): DjFolderDiffSummary {
  const scannedAt = Date.now();
  if (!previous || previous.folderName !== currentFolderName) {
    return {
      hasBaseline: false,
      addedPaths: [],
      modifiedPaths: [],
      removedPaths: [],
      scannedAt,
    };
  }

  const tagPath = (relPath: string) => (folderId ? `${folderId}::${relPath}` : relPath);

  const prevByPath = new Map<string, FolderFileSnapshotEntry>();
  for (const entry of previous.files) {
    prevByPath.set(entry.relativePath.toLowerCase(), entry);
  }

  const currByPath = new Map<string, FolderAudioFile>();
  const addedPaths: string[] = [];
  const modifiedPaths: string[] = [];
  const removedPaths: string[] = [];

  for (const file of currentFiles) {
    const key = file.relativePath.toLowerCase();
    currByPath.set(key, file);
    const prev = prevByPath.get(key);
    if (!prev) {
      addedPaths.push(tagPath(file.relativePath));
    } else if (prev.fileSize !== file.fileSize || prev.lastModified !== file.lastModified) {
      modifiedPaths.push(tagPath(file.relativePath));
    }
  }

  for (const [key, prev] of prevByPath) {
    if (!currByPath.has(key)) {
      removedPaths.push(tagPath(prev.relativePath));
    }
  }

  return {
    hasBaseline: true,
    addedPaths,
    modifiedPaths,
    removedPaths,
    scannedAt,
  };
}

/**
 * Prompts the user to pick a persistent "DJ Folder" via the File System Access API.
 * Throws DjFolderPickerUnavailableError if the browser or iframe blocks showDirectoryPicker,
 * allowing callers to fall back seamlessly to <input webkitdirectory>.
 */
export async function pickDjFolderHandle(): Promise<DirectoryHandleLike | null> {
  if (!isFileSystemAccessSupported()) {
    throw new DjFolderPickerUnavailableError(
      'File System Access API is not supported in this browser.'
    );
  }

  const showPicker = (
    window as unknown as {
      showDirectoryPicker: (opts?: {
        id?: string;
        mode?: 'read' | 'readwrite';
      }) => Promise<DirectoryHandleLike>;
    }
  ).showDirectoryPicker;

  try {
    const handle = await showPicker({ id: 'obsidian-dj-folder', mode: 'read' });
    return handle;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return null;
    }
    if (
      err instanceof DOMException &&
      (err.name === 'SecurityError' || err.name === 'NotAllowedError')
    ) {
      throw new DjFolderPickerUnavailableError(
        'Folder handle picker is blocked in this embedded context; falling back to local folder selection.'
      );
    }
    throw err;
  }
}

export async function verifyFolderPermission(
  handle: DirectoryHandleLike,
  requestIfNeeded: boolean
): Promise<FolderPermissionState> {
  try {
    const query = handle.queryPermission
      ? await handle.queryPermission({ mode: 'read' })
      : 'granted';
    if (query === 'granted') return 'granted';
    if (requestIfNeeded && handle.requestPermission) {
      return await handle.requestPermission({ mode: 'read' });
    }
    return query;
  } catch {
    return 'denied';
  }
}

/** Recursively indexes all supported audio files inside a DirectoryHandle. */
export async function scanDirectoryHandle(
  rootHandle: DirectoryHandleLike,
  folderMeta?: { folderId: string; folderName?: string }
): Promise<FolderAudioFile[]> {
  const results: FolderAudioFile[] = [];
  const folderId = folderMeta?.folderId;
  const folderName = folderMeta?.folderName ?? rootHandle.name;

  const walk = async (dir: DirectoryHandleLike, prefix: string) => {
    if (!dir.entries) return;
    for await (const [name, entry] of dir.entries()) {
      // Skip hidden OS/tool directories & dot-files
      if (name.startsWith('.')) continue;

      const relPath = prefix ? `${prefix}/${name}` : name;
      if (entry.kind === 'directory') {
        await walk(entry as DirectoryHandleLike, relPath);
      } else if (entry.kind === 'file') {
        const fileHandle = entry as FileSystemFileHandle;
        const file = await fileHandle.getFile();
        if (isSupportedAudioFile(file.name, file.type)) {
          results.push({
            file,
            fileName: file.name,
            relativePath: relPath,
            folderId,
            folderName,
            fileSize: file.size,
            lastModified: file.lastModified ?? 0,
          });
        }
      }
    }
  };

  await walk(rootHandle, '');
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return results;
}

/**
 * Normalizes files selected via <input type="file" webkitdirectory> into FolderAudioFile[],
 * stripping the outer folder name so relative paths match scanDirectoryHandle output.
 */
export function scanFileListFromDirectoryInput(
  fileList: FileList | File[],
  folderId?: string
): { folderName: string; files: FolderAudioFile[] } {
  const arr = Array.from(fileList);
  let detectedRoot = 'DJ Folder';
  const results: FolderAudioFile[] = [];

  for (const file of arr) {
    if (!isSupportedAudioFile(file.name, file.type)) continue;
    const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    let relativePath = file.name;

    if (rawRel.includes('/')) {
      const firstSlash = rawRel.indexOf('/');
      const root = rawRel.slice(0, firstSlash);
      if (root) detectedRoot = root;
      relativePath = rawRel.slice(firstSlash + 1) || file.name;
    }

    results.push({
      file,
      localFilePath: resolveDesktopFilePath(file),
      fileName: file.name,
      relativePath,
      folderId,
      folderName: detectedRoot,
      fileSize: file.size,
      lastModified: file.lastModified ?? 0,
    });
  }

  for (const item of results) {
    item.folderName = detectedRoot;
  }

  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { folderName: detectedRoot, files: results };
}

export interface DroppedFolderGroup {
  folderName: string;
  files: FolderAudioFile[];
}

/** Extracts audio files (including one or more nested directories) from a drag-and-drop DataTransfer. */
export async function extractDroppedAudioFiles(
  dataTransfer: DataTransfer
): Promise<{
  folderName: string | null;
  files: FolderAudioFile[];
  droppedFolders: DroppedFolderGroup[];
}> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries: FileSystemEntry[] = [];
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }

  if (entries.length === 0) {
    const plain = Array.from(dataTransfer.files ?? [])
      .filter((f) => isSupportedAudioFile(f.name, f.type))
      .map((f) => ({
        file: f,
        localFilePath: resolveDesktopFilePath(f),
        fileName: f.name,
        relativePath: f.name,
        fileSize: f.size,
        lastModified: f.lastModified ?? 0,
      }));
    return {
      folderName: null,
      files: plain,
      droppedFolders: plain.length > 0 ? [{ folderName: 'Dropped Files', files: plain }] : [],
    };
  }

  const readEntryInto = async (
    entry: FileSystemEntry,
    prefix: string,
    target: FolderAudioFile[]
  ): Promise<void> => {
    if (entry.name.startsWith('.')) return;

    if (entry.isFile) {
      const fileEntry = entry as FileSystemFileEntry;
      const file = await new Promise<File>((resolve, reject) => {
        fileEntry.file(resolve, reject);
      });
      if (isSupportedAudioFile(file.name, file.type)) {
        const relPath = prefix ? `${prefix}/${file.name}` : file.name;
        target.push({
          file,
          localFilePath: resolveDesktopFilePath(file),
          fileName: file.name,
          relativePath: relPath,
          fileSize: file.size,
          lastModified: file.lastModified ?? 0,
        });
      }
    } else if (entry.isDirectory) {
      const dirEntry = entry as FileSystemDirectoryEntry;
      const reader = dirEntry.createReader();
      // readEntries returns batches (often max 100 per call) until an empty array
      const allChildren: FileSystemEntry[] = [];
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
          reader.readEntries(resolve, reject);
        });
        if (batch.length === 0) break;
        allChildren.push(...batch);
      }
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      for (const child of allChildren) {
        await readEntryInto(child, nextPrefix, target);
      }
    }
  };

  const droppedFolders: DroppedFolderGroup[] = [];
  const looseFiles: FolderAudioFile[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory) {
      const dirEntry = entry as FileSystemDirectoryEntry;
      const reader = dirEntry.createReader();
      const allChildren: FileSystemEntry[] = [];
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
          reader.readEntries(resolve, reject);
        });
        if (batch.length === 0) break;
        allChildren.push(...batch);
      }
      const groupFiles: FolderAudioFile[] = [];
      for (const child of allChildren) {
        await readEntryInto(child, '', groupFiles);
      }
      groupFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      if (groupFiles.length > 0) {
        droppedFolders.push({ folderName: entry.name, files: groupFiles });
      }
    } else if (entry.isFile) {
      await readEntryInto(entry, '', looseFiles);
    }
  }

  if (looseFiles.length > 0) {
    looseFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    droppedFolders.push({ folderName: 'Dropped Files', files: looseFiles });
  }

  const droppedFolderName =
    droppedFolders.length === 1 && entries.length === 1 && entries[0].isDirectory
      ? droppedFolders[0].folderName
      : droppedFolders.length > 1
      ? droppedFolders.map((g) => g.folderName).join(', ')
      : null;

  const collected: FolderAudioFile[] =
    droppedFolders.length === 1
      ? droppedFolders[0].files
      : droppedFolders.flatMap((group) =>
          group.files.map((f) => ({
            ...f,
            folderName: group.folderName,
          }))
        );

  return { folderName: droppedFolderName, files: collected, droppedFolders };
}

/**
 * Scans a local DJ folder on disk via Electron's Node backend (no browser permission prompts
 * and instant hydration from the disk-based waveform/BPM cache).
 */
export async function scanDesktopDjFolder(folderPath: string): Promise<{
  folderPath: string;
  folderName: string;
  files: FolderAudioFile[];
} | null> {
  const api = getDesktopApi();
  if (!api) return null;
  const scan = await api.scanDjFolder(folderPath);
  return {
    folderPath: scan.folderPath,
    folderName: scan.folderName,
    files: mapDesktopFolderScanToFiles(scan),
  };
}
