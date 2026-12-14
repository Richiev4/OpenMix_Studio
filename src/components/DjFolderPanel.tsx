import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  Pause,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import {
  formatFileSize,
  formatTimecode,
  scoreTrackCompatibility,
} from '../audio/analysis';
import {
  type DroppedFolderGroup,
  extractDroppedAudioFiles,
  getFolderFileKey,
} from '../storage/djFolder';
import type {
  CompatibilityTier,
  DjFolderDiffSummary,
  FolderAudioFile,
  LinkedDjFolder,
  TrackAsset,
  TrackCompatibility,
} from '../types/audio';

interface DjFolderPanelProps {
  /** All currently linked DJ folders (persisted handles and session-dropped folders) */
  linkedFolders: LinkedDjFolder[];
  /** Combined indexed audio files discovered across all linked DJ folders */
  djFolderFiles: FolderAudioFile[];
  /** Current tracks already loaded in the playlist (used to show added state & reference matching) */
  playlistTracks: TrackAsset[];
  /** Current project master BPM used as fallback reference when playlist is empty or selected */
  masterBpm: number;
  /** Change summary detected when scanning assigned folders against their previous snapshots */
  folderDiffSummary?: DjFolderDiffSummary | null;
  /** Whether a startup or manual DJ Folder check/scan is currently running */
  isCheckingFolders?: boolean;
  /** Number of tracks currently decoding/analyzing for playlist import */
  importingCount: number;
  /** Whether background pre-analysis is currently scanning DJ folder tracks */
  isAnalyzingFolder: boolean;
  /** Progress counter for the current background scan batch */
  folderAnalysisProgress: { done: number; total: number } | null;
  /** Opens folder picker to link/add another DJ folder */
  onAddDjFolder: () => void;
  /** Unlinks/removes a single DJ folder by id */
  onRemoveDjFolder: (folderId: string) => void;
  /** Requests read permission on one or all pending persisted folder handles and scans them */
  onReconnectDjFolder?: (folderId?: string) => void;
  /** Dismisses the folder change summary banner */
  onDismissFolderDiff?: () => void;
  /** Rescans all linked DirectoryHandles for newly added/changed files */
  onSyncDjFolders: () => void;
  /** Starts background BPM & Key pre-analysis across uncached DJ folder files */
  onStartFolderAnalysis: () => void;
  /** Forces fresh BPM, beat phase & Key re-analysis across all DJ folder files */
  onRescanFolderAnalysis?: () => void;
  /** Stops/pauses an active background DJ folder scan */
  onStopFolderAnalysis: () => void;
  /** Adds selected folder audio files into the right-hand playlist */
  onAddFilesToPlaylist: (files: FolderAudioFile[], folderName?: string | null) => void;
  /** Indexes one or more folders dropped directly from the OS file manager */
  onDropFolders: (folders: DroppedFolderGroup[]) => void;
  /** Dynamic width in pixels when expanded alongside the playlist */
  widthPx?: number;
  /** Whether the DJ Folder panel is currently collapsed */
  isCollapsed?: boolean;
  /** True when both top library panels are collapsed into a compact top bar */
  bothCollapsed?: boolean;
  /** Expands DJ Folder to fill available width when the playlist panel is collapsed */
  expandFullWidth?: boolean;
  /** Toggles collapsed state of the DJ Folder panel */
  onToggleCollapse?: () => void;
}

const ALL_FOLDERS_KEY = '__ALL__';
const ROOT_FOLDER_KEY = '__ROOT__';
const REF_LAST_PLAYLIST = '__LAST_TRACK__';
const REF_MASTER_BPM = '__MASTER_BPM__';

type FolderSortKey = 'trackNo' | 'title' | 'artist' | 'bpm' | 'key' | 'length' | 'fit';
type SortDirection = 'asc' | 'desc';

/** Extracts the directory path portion of a relative file path. */
function getParentFolderPath(relativePath: string): string {
  const lastSlash = relativePath.lastIndexOf('/');
  if (lastSlash <= 0) return ROOT_FOLDER_KEY;
  return relativePath.slice(0, lastSlash);
}

/** Formats a subfolder key into a human-readable label. */
function formatSubfolderLabel(folderKey: string, rootName: string | null): string {
  if (folderKey === ALL_FOLDERS_KEY) return rootName ?? 'All Tracks';
  if (folderKey === ROOT_FOLDER_KEY) return rootName ? `${rootName} (Root)` : 'Root Folder';
  return folderKey;
}

/** Converts Camelot string (e.g. "8A", "12B") into a sortable numeric index. */
function camelotSortOrder(code: string): number {
  const match = code.trim().toUpperCase().match(/^(\d{1,2})([AB])$/);
  if (!match) return 999;
  return parseInt(match[1], 10) * 2 + (match[2] === 'B' ? 1 : 0);
}

/** Returns subtle hardware-toned styling for each compatibility tier. */
function getCompatibilityBadgeStyle(tier: CompatibilityTier): string {
  switch (tier) {
    case 'perfect':
      return 'bg-om-positive/15 text-om-positive-bright border border-om-positive/30';
    case 'great':
      return 'bg-om-secondary/15 text-om-secondary-bright border border-om-secondary/30';
    case 'good':
      return 'bg-om-accent/15 text-om-accent-bright border border-om-accent/30';
    case 'stretch':
      return 'bg-om-text-muted/10 text-om-text-muted border border-white/[0.08]';
    case 'clash':
    default:
      return 'bg-om-danger/10 text-om-danger-bright/80 border border-om-danger/20';
  }
}

export const DjFolderPanel: React.FC<DjFolderPanelProps> = ({
  linkedFolders,
  djFolderFiles,
  playlistTracks,
  masterBpm,
  folderDiffSummary = null,
  isCheckingFolders = false,
  importingCount,
  isAnalyzingFolder,
  folderAnalysisProgress,
  onAddDjFolder,
  onRemoveDjFolder,
  onReconnectDjFolder,
  onDismissFolderDiff,
  onSyncDjFolders,
  onStartFolderAnalysis,
  onRescanFolderAnalysis,
  onStopFolderAnalysis,
  onAddFilesToPlaylist,
  onDropFolders,
  widthPx,
  isCollapsed = false,
  bothCollapsed = false,
  expandFullWidth = false,
  onToggleCollapse,
}) => {
  const [selectedRootId, setSelectedRootId] = useState<string>(ALL_FOLDERS_KEY);
  const [selectedSubfolder, setSelectedSubfolder] = useState<string>(ALL_FOLDERS_KEY);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortKey, setSortKey] = useState<FolderSortKey>('trackNo');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [compatibleOnly, setCompatibleOnly] = useState(false);
  const [referenceSelection, setReferenceSelection] = useState<string>(REF_LAST_PLAYLIST);
  const [isDragOver, setIsDragOver] = useState(false);

  const hasLinkedFolders = linkedFolders.length > 0;
  const canSyncAnyFolder = useMemo(
    () => linkedFolders.some((f) => f.hasHandle),
    [linkedFolders]
  );
  const pendingPermissionFolders = useMemo(
    () => linkedFolders.filter((f) => f.needsPermission),
    [linkedFolders]
  );

  // Keep selectedRootId valid when folders are added or removed
  const activeRootId = useMemo(() => {
    if (linkedFolders.length === 1) return linkedFolders[0].id;
    if (selectedRootId !== ALL_FOLDERS_KEY && linkedFolders.some((f) => f.id === selectedRootId)) {
      return selectedRootId;
    }
    return ALL_FOLDERS_KEY;
  }, [linkedFolders, selectedRootId]);

  const activeRootFolder = useMemo(
    () => (activeRootId === ALL_FOLDERS_KEY ? null : linkedFolders.find((f) => f.id === activeRootId) ?? null),
    [activeRootId, linkedFolders]
  );

  const headerTitle = useMemo(() => {
    if (linkedFolders.length === 0) return 'DJ Folders';
    if (linkedFolders.length === 1) return `DJ Folder · ${linkedFolders[0].name}`;
    return `DJ Folders (${linkedFolders.length})`;
  }, [linkedFolders]);

  const activeScopeName = useMemo(() => {
    if (activeRootFolder) return activeRootFolder.name;
    if (linkedFolders.length === 1) return linkedFolders[0].name;
    if (linkedFolders.length > 1) return `${linkedFolders.length} DJ Folders`;
    return null;
  }, [activeRootFolder, linkedFolders]);

  const handleSortHeaderClick = (column: Exclude<FolderSortKey, 'fit'>) => {
    if (sortKey === column) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(column);
      setSortDirection('asc');
    }
  };

  const addedPathSet = useMemo(
    () => new Set((folderDiffSummary?.addedPaths ?? []).map((p) => p.toLowerCase())),
    [folderDiffSummary]
  );
  const modifiedPathSet = useMemo(
    () => new Set((folderDiffSummary?.modifiedPaths ?? []).map((p) => p.toLowerCase())),
    [folderDiffSummary]
  );
  const folderDiffParts = useMemo(() => {
    if (!folderDiffSummary || !folderDiffSummary.hasBaseline) return [];
    const parts: string[] = [];
    if (folderDiffSummary.addedPaths.length > 0) {
      parts.push(`+${folderDiffSummary.addedPaths.length} added`);
    }
    if (folderDiffSummary.modifiedPaths.length > 0) {
      parts.push(`${folderDiffSummary.modifiedPaths.length} modified`);
    }
    if (folderDiffSummary.removedPaths.length > 0) {
      parts.push(`${folderDiffSummary.removedPaths.length} removed`);
    }
    return parts;
  }, [folderDiffSummary]);

  // Build fast lookup sets to indicate which DJ folder files are already in the playlist
  const playlistMap = useMemo(() => {
    const byRel = new Map<string, TrackAsset>();
    const byNameSize = new Map<string, TrackAsset>();
    for (const track of playlistTracks) {
      if (track.relativePath) {
        byRel.set(track.relativePath.toLowerCase(), track);
      }
      byNameSize.set(`${track.fileName.toLowerCase()}::${track.fileSize}`, track);
    }
    return { byRel, byNameSize };
  }, [playlistTracks]);

  const findPlaylistMatch = (file: FolderAudioFile): TrackAsset | undefined => {
    return (
      playlistMap.byNameSize.get(`${file.fileName.toLowerCase()}::${file.fileSize}`) ??
      playlistMap.byRel.get(file.relativePath.toLowerCase())
    );
  };

  // Resolve the active reference track (or timeline BPM) to score compatibility against
  const activeReference = useMemo(() => {
    if (referenceSelection === REF_MASTER_BPM || playlistTracks.length === 0) {
      return {
        label: `Timeline ${masterBpm.toFixed(1)} BPM`,
        bpm: masterBpm,
        camelotCode: null as string | null,
      };
    }

    const chosenTrack =
      referenceSelection === REF_LAST_PLAYLIST
        ? playlistTracks[playlistTracks.length - 1]
        : playlistTracks.find((t) => t.id === referenceSelection) ??
          playlistTracks[playlistTracks.length - 1];

    return {
      label: `${chosenTrack.name} (${chosenTrack.bpm.toFixed(0)} · ${chosenTrack.camelotCode})`,
      bpm: chosenTrack.bpm,
      camelotCode: chosenTrack.camelotCode,
    };
  }, [masterBpm, playlistTracks, referenceSelection]);

  // Count analyzed vs unanalyzed files across all linked DJ folders
  const analysisStats = useMemo(() => {
    let analyzed = 0;
    let pending = 0;
    for (const file of djFolderFiles) {
      const playlistTrack = findPlaylistMatch(file);
      if (file.analysis || playlistTrack) {
        analyzed += 1;
      } else if (!file.analysisError) {
        pending += 1;
      }
    }
    return { analyzed, pending, total: djFolderFiles.length };
  }, [djFolderFiles, playlistMap]);

  // Scope files to the selected root DJ folder (or all linked folders)
  const rootScopedFiles = useMemo(() => {
    if (activeRootId === ALL_FOLDERS_KEY) return djFolderFiles;
    return djFolderFiles.filter((file) => file.folderId === activeRootId);
  }, [djFolderFiles, activeRootId]);

  // Group file counts by subfolder path when inspecting a single root folder
  const subfolderEntries = useMemo(() => {
    if (activeRootId === ALL_FOLDERS_KEY && linkedFolders.length > 1) {
      return [];
    }
    const counts = new Map<string, number>();
    for (const file of rootScopedFiles) {
      const folder = getParentFolderPath(file.relativePath);
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }

    const sortedKeys = Array.from(counts.keys()).sort((a, b) => {
      if (a === ROOT_FOLDER_KEY) return -1;
      if (b === ROOT_FOLDER_KEY) return 1;
      return a.localeCompare(b);
    });

    return [
      { key: ALL_FOLDERS_KEY, label: 'All Tracks', count: rootScopedFiles.length },
      ...sortedKeys.map((key) => ({
        key,
        label: key === ROOT_FOLDER_KEY ? 'Root' : key,
        count: counts.get(key) ?? 0,
      })),
    ];
  }, [activeRootId, linkedFolders.length, rootScopedFiles]);

  // Keep selectedSubfolder valid when root folder or contents change
  const activeSubfolderKey = subfolderEntries.some((f) => f.key === selectedSubfolder)
    ? selectedSubfolder
    : ALL_FOLDERS_KEY;

  const hasSubfolders = subfolderEntries.length > 2;

  // Enrich visible files with stable track numbers, effective metadata & compatibility score
  const visibleRows = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    interface EnrichedRow {
      trackNo: number;
      displayName: string;
      artist: string;
      file: FolderAudioFile;
      inPlaylist: boolean;
      meta: {
        bpm: number;
        musicalKey: string;
        camelotCode: string;
        duration: number;
      } | null;
      compat: TrackCompatibility | null;
    }

    const folderScopedFiles = rootScopedFiles
      .filter(
        (file) =>
          activeSubfolderKey === ALL_FOLDERS_KEY ||
          getParentFolderPath(file.relativePath) === activeSubfolderKey
      )
      .slice()
      .sort((a, b) => {
        const folderCmp = (a.folderName ?? '').localeCompare(b.folderName ?? '');
        if (folderCmp !== 0) return folderCmp;
        return a.relativePath.localeCompare(b.relativePath);
      });

    const rows: EnrichedRow[] = [];

    folderScopedFiles.forEach((file, idx) => {
      const playlistTrack = findPlaylistMatch(file);
      const inPlaylist = Boolean(playlistTrack);
      const meta = playlistTrack
        ? {
            bpm: playlistTrack.bpm,
            musicalKey: playlistTrack.musicalKey,
            camelotCode: playlistTrack.camelotCode,
            duration: playlistTrack.duration,
          }
        : file.analysis
        ? {
            bpm: file.analysis.bpm,
            musicalKey: file.analysis.musicalKey,
            camelotCode: file.analysis.camelotCode,
            duration: file.analysis.duration,
          }
        : null;

      if (query) {
        const matchesText =
          file.fileName.toLowerCase().includes(query) ||
          (file.artist?.toLowerCase().includes(query) ?? false) ||
          file.relativePath.toLowerCase().includes(query) ||
          (file.folderName?.toLowerCase().includes(query) ?? false) ||
          (meta
            ? meta.musicalKey.toLowerCase().includes(query) ||
              meta.camelotCode.toLowerCase().includes(query) ||
              meta.bpm.toFixed(1).includes(query)
            : false);
        if (!matchesText) return;
      }

      const compat = meta
        ? scoreTrackCompatibility(
            { bpm: meta.bpm, camelotCode: meta.camelotCode },
            { bpm: activeReference.bpm, camelotCode: activeReference.camelotCode }
          )
        : null;

      if (compatibleOnly) {
        if (!compat || (compat.tier !== 'perfect' && compat.tier !== 'great' && compat.tier !== 'good')) {
          return;
        }
      }

      rows.push({
        trackNo: idx + 1,
        displayName: file.fileName.replace(/\.[^/.]+$/, ''),
        artist: file.artist?.trim() ?? '',
        file,
        inPlaylist,
        meta,
        compat,
      });
    });

    const dir = sortDirection === 'asc' ? 1 : -1;

    // Apply selected column sort ordering (unscanned rows always stay at bottom for metadata sorts)
    rows.sort((a, b) => {
      if (sortKey === 'trackNo') {
        if (a.trackNo !== b.trackNo) return (a.trackNo - b.trackNo) * dir;
      } else if (sortKey === 'title') {
        const cmp = a.displayName.localeCompare(b.displayName, undefined, {
          numeric: true,
          sensitivity: 'base',
        });
        if (cmp !== 0) return cmp * dir;
      } else if (sortKey === 'artist') {
        const hasA = a.artist.length > 0;
        const hasB = b.artist.length > 0;
        if (hasA !== hasB) return hasA ? -1 : 1;
        if (hasA && hasB) {
          const cmp = a.artist.localeCompare(b.artist, undefined, {
            numeric: true,
            sensitivity: 'base',
          });
          if (cmp !== 0) return cmp * dir;
        }
      } else if (sortKey === 'bpm') {
        const hasA = a.meta !== null;
        const hasB = b.meta !== null;
        if (hasA !== hasB) return hasA ? -1 : 1;
        if (hasA && hasB && a.meta!.bpm !== b.meta!.bpm) {
          return (a.meta!.bpm - b.meta!.bpm) * dir;
        }
      } else if (sortKey === 'key') {
        const hasA = a.meta !== null;
        const hasB = b.meta !== null;
        if (hasA !== hasB) return hasA ? -1 : 1;
        if (hasA && hasB) {
          const ca = camelotSortOrder(a.meta!.camelotCode);
          const cb = camelotSortOrder(b.meta!.camelotCode);
          if (ca !== cb) return (ca - cb) * dir;
          const kcmp = a.meta!.musicalKey.localeCompare(b.meta!.musicalKey);
          if (kcmp !== 0) return kcmp * dir;
        }
      } else if (sortKey === 'length') {
        const hasA = a.meta !== null;
        const hasB = b.meta !== null;
        if (hasA !== hasB) return hasA ? -1 : 1;
        if (hasA && hasB && a.meta!.duration !== b.meta!.duration) {
          return (a.meta!.duration - b.meta!.duration) * dir;
        }
      } else if (sortKey === 'fit') {
        const hasA = a.compat !== null;
        const hasB = b.compat !== null;
        if (hasA !== hasB) return hasA ? -1 : 1;
        if (hasA && hasB && a.compat!.score !== b.compat!.score) {
          return (a.compat!.score - b.compat!.score) * dir;
        }
      }
      return a.trackNo - b.trackNo;
    });

    return rows;
  }, [
    rootScopedFiles,
    activeSubfolderKey,
    searchQuery,
    playlistMap,
    activeReference,
    compatibleOnly,
    sortKey,
    sortDirection,
  ]);

  // Count visible files not yet loaded into the current playlist
  const pendingInView = useMemo(
    () => visibleRows.filter((row) => !row.inPlaylist).map((row) => row.file),
    [visibleRows]
  );

  const handleDrop = async (e: React.DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    const { droppedFolders } = await extractDroppedAudioFiles(e.dataTransfer);
    if (droppedFolders.length > 0) {
      onDropFolders(droppedFolders);
    }
  };

  if (isCollapsed && bothCollapsed) {
    return (
      <section
        aria-label="DJ Folders List (Collapsed)"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setIsDragOver(true);
          }
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={handleDrop}
        className={`flex-1 min-w-0 h-10 bg-om-panel border-r border-white/[0.08] px-3 flex items-center justify-between gap-2 select-none transition-colors ${
          isDragOver ? 'bg-om-elevated ring-1 ring-inset ring-om-accent/60' : ''
        }`}
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          title="Expand DJ Folders"
          className="min-w-0 flex-1 flex items-center gap-2 text-left cursor-pointer group"
        >
          {isCheckingFolders ? (
            <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-om-accent" />
          ) : (
            <FolderOpen
              className={`w-3.5 h-3.5 shrink-0 ${
                hasLinkedFolders ? 'text-om-accent' : 'text-om-text-faint'
              }`}
            />
          )}
          <span className="font-display text-xs font-semibold text-om-text group-hover:text-om-accent transition-colors truncate">
            {headerTitle}
          </span>
          {isCheckingFolders ? (
            <span className="text-[10px] font-mono text-om-accent-bright shrink-0">
              DJ Folder Check is running...
            </span>
          ) : (
            djFolderFiles.length > 0 && (
              <span className="text-[10px] font-mono tabular-nums text-om-text-faint shrink-0">
                ({djFolderFiles.length})
              </span>
            )
          )}
        </button>
        {onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            title="Expand DJ Folders"
            aria-label="Expand DJ Folders"
            className="p-1 rounded bg-om-control hover:bg-om-control-hover text-om-text-muted hover:text-om-text border border-white/[0.08] transition-colors shrink-0 cursor-pointer"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        )}
      </section>
    );
  }

  if (isCollapsed) {
    return (
      <section
        aria-label="DJ Folders List (Collapsed)"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setIsDragOver(true);
          }
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={handleDrop}
        className={`w-10 shrink-0 h-full bg-om-panel border-r border-white/[0.08] py-2.5 flex flex-col items-center gap-3 select-none transition-colors ${
          isDragOver ? 'bg-om-elevated ring-1 ring-inset ring-om-accent/60' : ''
        }`}
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          title="Expand DJ Folders"
          aria-label="Expand DJ Folders"
          className="p-1 rounded bg-om-control hover:bg-om-control-hover text-om-text-muted hover:text-om-text border border-white/[0.08] transition-colors cursor-pointer"
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={onToggleCollapse}
          title="Expand DJ Folders"
          className="flex-1 w-full flex flex-col items-center justify-start gap-2 pt-1 cursor-pointer group overflow-hidden"
        >
          {isCheckingFolders ? (
            <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-om-accent" />
          ) : (
            <FolderOpen
              className={`w-3.5 h-3.5 shrink-0 ${
                hasLinkedFolders ? 'text-om-accent' : 'text-om-text-faint'
              }`}
            />
          )}
          <span
            style={{ writingMode: 'vertical-rl' }}
            className="rotate-180 text-[11px] font-display font-semibold tracking-wide text-om-text-muted group-hover:text-om-text transition-colors whitespace-nowrap"
          >
            {isCheckingFolders
              ? 'DJ Folder Check is running...'
              : `DJ Folders${djFolderFiles.length > 0 ? ` (${djFolderFiles.length})` : ''}`}
          </span>
        </button>
      </section>
    );
  }

  const renderSortIcon = (column: Exclude<FolderSortKey, 'fit'>) => {
    if (sortKey !== column) {
      return <ArrowUpDown className="w-2.5 h-2.5 opacity-35 group-hover/col:opacity-80 shrink-0" />;
    }
    return sortDirection === 'asc' ? (
      <ArrowUp className="w-2.5 h-2.5 text-om-accent-bright shrink-0" />
    ) : (
      <ArrowDown className="w-2.5 h-2.5 text-om-accent-bright shrink-0" />
    );
  };

  return (
    <section
      aria-label="DJ Folders List"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setIsDragOver(true);
        }
      }}
      onDragLeave={() => setIsDragOver(false)}
      onDrop={handleDrop}
      style={
        !expandFullWidth && widthPx !== undefined
          ? { width: widthPx, maxWidth: 'calc(100% - 260px)' }
          : undefined
      }
      className={`${
        expandFullWidth
          ? 'flex-1 min-w-0'
          : widthPx !== undefined
          ? 'min-w-[260px] shrink-0'
          : 'w-[380px] lg:w-[460px] xl:w-[510px] shrink-0'
      } h-full bg-om-panel border-r border-white/[0.08] flex flex-col select-none transition-colors ${
        isDragOver ? 'bg-om-elevated ring-1 ring-inset ring-om-accent/60' : ''
      }`}
    >
      {/* DJ Folders Header */}
      <div className="px-4 py-2.5 border-b border-white/[0.08] flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0 flex items-center gap-2">
          <FolderOpen
            className={`w-4 h-4 shrink-0 ${
              hasLinkedFolders ? 'text-om-accent' : 'text-om-text-faint'
            }`}
          />
          <div className="min-w-0">
            <h2
              className="font-display text-sm font-semibold text-om-text tracking-tight truncate"
              title={linkedFolders.map((f) => f.name).join(', ') || undefined}
            >
              {headerTitle}
            </h2>
            <p className="text-[11px] text-om-text-faint font-mono tabular-nums truncate">
              {isCheckingFolders && djFolderFiles.length === 0 ? (
                <span className="text-om-accent-bright">DJ Folder Check is running...</span>
              ) : (
                <>
                  {djFolderFiles.length > 0
                    ? `${analysisStats.analyzed}/${analysisStats.total} BPM/Key scanned`
                    : pendingPermissionFolders.length > 0
                    ? `${pendingPermissionFolders.length} ${
                        pendingPermissionFolders.length === 1 ? 'folder needs' : 'folders need'
                      } access`
                    : hasLinkedFolders
                    ? '0 audio files found'
                    : 'No folders linked'}
                  {pendingPermissionFolders.length > 0 && djFolderFiles.length > 0
                    ? ` · ${pendingPermissionFolders.length} needs access`
                    : ''}
                  {importingCount > 0 ? ` · Importing ${importingCount}...` : ''}
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {djFolderFiles.length > 0 &&
            (isAnalyzingFolder || analysisStats.pending > 0 || onRescanFolderAnalysis) && (
              <button
                type="button"
                onClick={
                  isAnalyzingFolder
                    ? onStopFolderAnalysis
                    : analysisStats.pending > 0
                    ? onStartFolderAnalysis
                    : onRescanFolderAnalysis
                }
                title={
                  isAnalyzingFolder
                    ? 'Pause background BPM & Key analysis'
                    : analysisStats.pending > 0
                    ? `Pre-analyze BPM & Key for ${analysisStats.pending} uncached folder tracks`
                    : `Re-scan BPM, beat grid & Key for all ${djFolderFiles.length} folder tracks`
                }
                className={`px-2.5 py-1.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer border ${
                  isAnalyzingFolder
                    ? 'bg-om-accent/15 border-om-accent/40 text-om-accent-bright hover:bg-om-accent/25'
                    : 'bg-om-control hover:bg-om-control-hover border-white/[0.08] text-om-text'
                }`}
              >
                {isAnalyzingFolder ? (
                  <>
                    <Pause className="w-3 h-3" />
                    {folderAnalysisProgress
                      ? `${folderAnalysisProgress.done}/${folderAnalysisProgress.total}`
                      : 'Pause'}
                  </>
                ) : analysisStats.pending > 0 ? (
                  <>
                    <Activity className="w-3.5 h-3.5 text-om-accent" />
                    Scan BPM/Key
                  </>
                ) : (
                  <>
                    <Activity className="w-3.5 h-3.5 text-om-accent" />
                    Re-scan BPM/Key
                  </>
                )}
              </button>
            )}
          {canSyncAnyFolder && hasLinkedFolders && (
            <button
              type="button"
              onClick={onSyncDjFolders}
              disabled={isCheckingFolders}
              title={
                isCheckingFolders
                  ? 'DJ Folder Check is running...'
                  : pendingPermissionFolders.length > 0
                  ? 'Reconnect & rescan all linked DJ Folders'
                  : 'Rescan all linked DJ Folders for changes'
              }
              className={`p-1.5 rounded-md border transition-colors ${
                isCheckingFolders
                  ? 'bg-om-accent/15 text-om-accent-bright border-om-accent/40 cursor-wait'
                  : pendingPermissionFolders.length > 0
                  ? 'bg-om-accent/15 hover:bg-om-accent/25 text-om-accent-bright border-om-accent/40 cursor-pointer'
                  : 'bg-om-control hover:bg-om-control-hover text-om-text-muted hover:text-om-text border-white/[0.08] cursor-pointer'
              }`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isCheckingFolders ? 'animate-spin' : ''}`} />
            </button>
          )}
          {hasLinkedFolders && (
            <button
              type="button"
              onClick={onAddDjFolder}
              title={`Add another DJ Folder. Your browser may say "Upload" on the next screen. Please be assured that this only "Uploads/Indexes" data to this app's local database — everything stays local.`}
              className="px-2.5 py-1.5 rounded-md bg-om-control hover:bg-om-control-hover border border-white/[0.08] text-om-text text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FolderPlus className="w-3.5 h-3.5 text-om-accent" />
              <span>Add Folder</span>
            </button>
          )}
          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              title="Collapse DJ Folders"
              aria-label="Collapse DJ Folders"
              className="p-1.5 rounded-md bg-om-control hover:bg-om-control-hover text-om-text-muted hover:text-om-text border border-white/[0.08] transition-colors cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Linked Folders Strip (manage, filter, reconnect, or remove individual folders) */}
      {hasLinkedFolders && (
        <div className="px-3 py-1.5 border-b border-white/[0.06] bg-om-well/70 flex items-center gap-1.5 overflow-x-auto shrink-0">
          {linkedFolders.length > 1 && (
            <button
              type="button"
              onClick={() => {
                setSelectedRootId(ALL_FOLDERS_KEY);
                setSelectedSubfolder(ALL_FOLDERS_KEY);
              }}
              className={`px-2 py-1 rounded text-[11px] font-medium inline-flex items-center gap-1.5 border transition-colors shrink-0 cursor-pointer ${
                activeRootId === ALL_FOLDERS_KEY
                  ? 'bg-om-accent/15 border-om-accent/45 text-om-accent-bright'
                  : 'bg-om-control border-white/[0.08] text-om-text-secondary hover:bg-om-control-hover hover:text-om-text'
              }`}
            >
              <span>All Folders</span>
              <span className="text-[10px] font-mono tabular-nums opacity-75">
                {djFolderFiles.length}
              </span>
            </button>
          )}

          {linkedFolders.map((folder) => {
            const isSelected = linkedFolders.length > 1 && activeRootId === folder.id;
            return (
              <div
                key={folder.id}
                className={`inline-flex items-center rounded border text-[11px] shrink-0 max-w-[200px] transition-colors ${
                  folder.needsPermission
                    ? 'bg-amber-500/10 border-amber-400/35 text-amber-200'
                    : isSelected
                    ? 'bg-om-accent/15 border-om-accent/45 text-om-accent-bright'
                    : 'bg-om-control border-white/[0.08] text-om-text-secondary hover:border-white/[0.16]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (folder.needsPermission && onReconnectDjFolder) {
                      onReconnectDjFolder(folder.id);
                      return;
                    }
                    if (linkedFolders.length > 1) {
                      setSelectedRootId(folder.id);
                      setSelectedSubfolder(ALL_FOLDERS_KEY);
                    }
                  }}
                  title={
                    folder.needsPermission
                      ? `Click to reconnect "${folder.name}" and grant read access`
                      : `${folder.name} (${folder.fileCount} ${folder.fileCount === 1 ? 'track' : 'tracks'})`
                  }
                  className="pl-2 pr-1.5 py-1 inline-flex items-center gap-1.5 min-w-0 cursor-pointer"
                >
                  {folder.needsPermission ? (
                    <AlertCircle className="w-3 h-3 text-amber-400 shrink-0" />
                  ) : (
                    <Folder className="w-3 h-3 shrink-0 opacity-80" />
                  )}
                  <span className="truncate font-medium">{folder.name}</span>
                  <span className="text-[10px] font-mono tabular-nums opacity-75 shrink-0">
                    {folder.needsPermission ? 'Reconnect' : folder.fileCount}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveDjFolder(folder.id);
                  }}
                  title={`Remove "${folder.name}" from DJ Folders`}
                  aria-label={`Remove ${folder.name}`}
                  className="px-1 py-1 text-current opacity-60 hover:opacity-100 hover:bg-white/10 rounded-r transition-colors shrink-0 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Filter, Match Reference, Sort & Bulk Add Toolbar */}
      {djFolderFiles.length > 0 && (
        <div className="px-3 py-2 border-b border-white/[0.06] bg-om-sub space-y-1.5 shrink-0">
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-om-text-icon absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search title, artist, folder, BPM, key (e.g. 8A, Am)..."
                className="w-full bg-om-base border border-white/[0.08] rounded pl-8 pr-2.5 py-1 text-xs text-om-text placeholder-om-text-icon focus:outline-none focus:border-om-accent/60"
              />
            </div>
            <button
              type="button"
              disabled={pendingInView.length === 0}
              onClick={() => onAddFilesToPlaylist(pendingInView, activeScopeName)}
              title={
                pendingInView.length > 0
                  ? `Add ${pendingInView.length} tracks from "${formatSubfolderLabel(
                      activeSubfolderKey,
                      activeScopeName
                    )}" to playlist`
                  : 'All tracks in this view are already in the playlist'
              }
              className="px-2.5 py-1 rounded bg-om-control-alt hover:bg-om-accent text-om-text hover:text-om-accent-ink disabled:opacity-40 disabled:hover:bg-om-control-alt disabled:hover:text-om-text text-[11px] font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3 h-3" />
              Add All ({pendingInView.length})
            </button>
          </div>

          {/* Match Reference & Sort Controls (shown once any track is analyzed) */}
          {analysisStats.analyzed > 0 && (
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                <span className="text-om-text-faint shrink-0">Fit vs:</span>
                <select
                  aria-label="Compatibility reference track"
                  value={
                    referenceSelection !== REF_LAST_PLAYLIST &&
                    referenceSelection !== REF_MASTER_BPM &&
                    !playlistTracks.some((t) => t.id === referenceSelection)
                      ? REF_LAST_PLAYLIST
                      : referenceSelection
                  }
                  onChange={(e) => setReferenceSelection(e.target.value)}
                  className="min-w-0 max-w-[180px] bg-om-base border border-white/[0.08] rounded px-1.5 py-0.5 text-[11px] font-mono text-om-text-secondary focus:outline-none focus:border-om-accent/60 truncate"
                >
                  {playlistTracks.length > 0 && (
                    <option value={REF_LAST_PLAYLIST}>
                      Last Playlist ({playlistTracks[playlistTracks.length - 1].bpm.toFixed(0)} ·{' '}
                      {playlistTracks[playlistTracks.length - 1].camelotCode})
                    </option>
                  )}
                  <option value={REF_MASTER_BPM}>
                    Timeline BPM ({masterBpm.toFixed(1)})
                  </option>
                  {playlistTracks.map((t, idx) => (
                    <option key={t.id} value={t.id}>
                      #{idx + 1} {t.name} ({t.bpm.toFixed(0)} · {t.camelotCode})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setCompatibleOnly((v) => !v)}
                  title="Show only harmonically & tempo compatible tracks"
                  className={`px-2 py-0.5 rounded text-[10px] font-mono inline-flex items-center gap-1 border transition-colors cursor-pointer ${
                    compatibleOnly
                      ? 'bg-om-positive/15 text-om-positive-bright border-om-positive/40'
                      : 'bg-om-base text-om-text-dim border-white/[0.08] hover:text-om-text'
                  }`}
                >
                  <Sparkles className="w-2.5 h-2.5" />
                  Fit Only
                </button>
                <select
                  aria-label="Sort folder tracks"
                  value={sortKey}
                  onChange={(e) => {
                    const nextKey = e.target.value as FolderSortKey;
                    setSortKey(nextKey);
                    setSortDirection(nextKey === 'fit' ? 'desc' : 'asc');
                  }}
                  className="bg-om-base border border-white/[0.08] rounded px-1.5 py-0.5 text-[10px] font-mono text-om-text-secondary focus:outline-none focus:border-om-accent/60"
                >
                  <option value="trackNo">Sort: Track No</option>
                  <option value="title">Sort: Title</option>
                  <option value="artist">Sort: Artist</option>
                  <option value="fit">Sort: Best Fit</option>
                  <option value="bpm">Sort: BPM</option>
                  <option value="key">Sort: Key</option>
                  <option value="length">Sort: Length</option>
                </select>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Active DJ Folder Check Indicator (when files are already listed) */}
      {isCheckingFolders && djFolderFiles.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="px-3 py-1.5 border-b border-om-accent/25 bg-om-accent/10 text-om-accent-bright text-[11px] flex items-center gap-2 shrink-0"
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          <span className="truncate font-medium">DJ Folder Check is running...</span>
        </div>
      )}

      {/* Startup / Resync Folder Change Indicator */}
      {!isCheckingFolders && djFolderFiles.length > 0 && folderDiffSummary?.hasBaseline && (
        <div
          className={`px-3 py-1.5 border-b text-[11px] flex items-center justify-between gap-2 shrink-0 ${
            folderDiffParts.length > 0
              ? 'bg-om-accent/10 border-om-accent/25 text-om-accent-soft'
              : 'bg-om-positive/10 border-om-positive/20 text-om-positive-soft'
          }`}
        >
          <span className="truncate font-mono">
            {folderDiffParts.length > 0
              ? `Folders updated: ${folderDiffParts.join(' · ')}`
              : 'Folders scanned: up to date'}
          </span>
          {onDismissFolderDiff && (
            <button
              type="button"
              onClick={onDismissFolderDiff}
              aria-label="Dismiss folder scan notice"
              className="p-0.5 rounded hover:bg-white/10 text-current opacity-80 hover:opacity-100 shrink-0 cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      )}

      {/* Main DJ Folder Body: Empty State or Subfolder + File Browser */}
      {djFolderFiles.length === 0 ? (
        isCheckingFolders ? (
          <div className="flex-1 min-h-0 flex flex-col items-center p-3 text-center overflow-y-auto">
            <div
              role="status"
              aria-live="polite"
              className="w-full my-auto rounded-lg border border-om-accent/30 bg-om-well px-4 py-5 flex flex-col items-center justify-center gap-2.5"
            >
              <div className="w-9 h-9 rounded-md bg-om-accent/10 border border-om-accent/30 flex items-center justify-center text-om-accent shrink-0">
                <Loader2 className="w-4 h-4 animate-spin" />
              </div>
              <div className="w-full max-w-[440px] space-y-1">
                <p className="text-xs font-semibold text-om-text">
                  DJ Folder Check is running...
                </p>
                <p className="text-[11px] text-om-text-subtle leading-snug">
                  Scanning your linked DJ {linkedFolders.length === 1 ? 'Folder' : 'Folders'} for
                  audio tracks and updates. Your files will appear here automatically once finished.
                </p>
              </div>
            </div>
          </div>
        ) : (
        <div className="flex-1 min-h-0 flex flex-col items-center p-3 text-center overflow-y-auto">
          <div
            onClick={
              pendingPermissionFolders.length > 0 && onReconnectDjFolder
                ? () => onReconnectDjFolder()
                : onAddDjFolder
            }
            className="w-full my-auto rounded-lg border border-dashed border-white/[0.16] hover:border-om-accent/60 bg-om-well px-3.5 py-3 flex flex-col items-center justify-center gap-2 cursor-pointer transition-colors"
          >
            <div className="w-8 h-8 rounded-md bg-om-card border border-white/[0.08] flex items-center justify-center text-om-accent shrink-0">
              <FolderOpen className="w-4 h-4" />
            </div>
            <div className="w-full max-w-[520px] space-y-1">
              <p className="text-xs font-medium text-om-text">
                {pendingPermissionFolders.length > 0
                  ? pendingPermissionFolders.length === 1
                    ? `Scan "${pendingPermissionFolders[0].name}" for changes`
                    : `Scan ${pendingPermissionFolders.length} linked DJ Folders for changes`
                  : hasLinkedFolders
                  ? 'Add another DJ Folder or drop folders here'
                  : 'Link or drop one or more DJ Folders here'}
              </p>
              <p className="text-[11px] text-om-text-subtle leading-snug">
                {pendingPermissionFolders.length > 0
                  ? 'Grant read access to rescan your linked folders on startup and update track info.'
                  : 'Add multiple local music folders to pre-scan BPM & Key and find harmonic matches across all crates. Files stay 100% local in your browser.'}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="px-3 py-1 rounded bg-om-accent text-om-accent-ink text-xs font-semibold">
                {pendingPermissionFolders.length > 0
                  ? pendingPermissionFolders.length === 1
                    ? 'Reconnect & Scan'
                    : `Reconnect All (${pendingPermissionFolders.length})`
                  : hasLinkedFolders
                  ? 'Add Folder'
                  : 'Link DJ Folder'}
              </span>
              {pendingPermissionFolders.length > 0 && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onAddDjFolder();
                  }}
                  title={`Add another DJ Folder. Your browser may say "Upload" on the next screen. Please be assured that this only "Uploads/Indexes" data to this app's local database — everything stays local.`}
                  className="px-2.5 py-1 rounded bg-om-control hover:bg-om-control-hover border border-white/[0.08] text-om-text-secondary text-xs font-medium cursor-pointer"
                >
                  Add Folder
                </button>
              )}
            </div>
            {/* Clarify browser native webkitdirectory "Upload" dialog wording */}
            <p className="w-full max-w-[540px] text-[10px] text-om-text-faint leading-snug">
              Your browser may say{' '}
              <span className="font-medium text-om-text-secondary">&ldquo;Upload&rdquo;</span> on
              the next screen. Please be assured that this only{' '}
              <span className="font-medium text-om-text-secondary">
                &ldquo;Uploads/Indexes&rdquo;
              </span>{' '}
              data to this app&rsquo;s local database &mdash; everything stays local.
            </p>
          </div>
        </div>
        )
      ) : (
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Subfolder List (shown when inspecting a single root folder with nested subfolders) */}
          {hasSubfolders && (
            <div className="w-[136px] lg:w-[152px] shrink-0 border-r border-white/[0.06] bg-om-sub overflow-y-auto divide-y divide-white/[0.04]">
              {subfolderEntries.map((entry) => {
                const isSelected = activeSubfolderKey === entry.key;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    onClick={() => setSelectedSubfolder(entry.key)}
                    title={entry.label}
                    className={`w-full px-2.5 py-2 text-left flex items-center justify-between gap-1.5 transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-om-control text-om-accent'
                        : 'text-om-text-muted hover:bg-om-elevated hover:text-om-text'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 min-w-0 text-[11px] font-medium truncate">
                      <Folder className="w-3 h-3 shrink-0" />
                      <span className="truncate">{entry.label}</span>
                    </span>
                    <span className="text-[10px] font-mono tabular-nums text-om-text-faint shrink-0">
                      {entry.count}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Audio Files Table inside Selected DJ Folder(s) */}
          <div className="flex-1 min-w-0 overflow-auto">
            <div className="min-w-[514px]">
              {/* Sticky Highlighted Sortable Column Headers */}
              <div
                role="row"
                className="sticky top-0 z-10 grid grid-cols-[44px_minmax(130px,1.2fr)_minmax(100px,0.85fr)_56px_74px_54px_56px] items-stretch bg-om-elevated/95 backdrop-blur-sm border-b border-white/[0.1] text-[10px] font-mono uppercase tracking-wider"
              >
                <button
                  type="button"
                  onClick={() => handleSortHeaderClick('trackNo')}
                  title="Sort by Track No"
                  aria-sort={
                    sortKey === 'trackNo'
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                  }
                  className={`group/col px-2 py-1.5 flex items-center justify-center gap-0.5 border-r border-white/[0.06] transition-colors cursor-pointer ${
                    sortKey === 'trackNo'
                      ? 'bg-om-accent/15 text-om-accent-bright border-b-2 border-b-om-accent'
                      : 'bg-white/[0.02] text-om-text-secondary hover:bg-white/[0.06] hover:text-om-text'
                  }`}
                >
                  <span>#</span>
                  {renderSortIcon('trackNo')}
                </button>

                <button
                  type="button"
                  onClick={() => handleSortHeaderClick('title')}
                  title="Sort by Title"
                  aria-sort={
                    sortKey === 'title'
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                  }
                  className={`group/col px-2.5 py-1.5 flex items-center gap-1 text-left border-r border-white/[0.06] transition-colors cursor-pointer ${
                    sortKey === 'title'
                      ? 'bg-om-accent/15 text-om-accent-bright border-b-2 border-b-om-accent'
                      : 'bg-white/[0.02] text-om-text-secondary hover:bg-white/[0.06] hover:text-om-text'
                  }`}
                >
                  <span className="truncate">Title</span>
                  {renderSortIcon('title')}
                </button>

                <button
                  type="button"
                  onClick={() => handleSortHeaderClick('artist')}
                  title="Sort by Artist"
                  aria-sort={
                    sortKey === 'artist'
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                  }
                  className={`group/col px-2.5 py-1.5 flex items-center gap-1 text-left border-r border-white/[0.06] transition-colors cursor-pointer ${
                    sortKey === 'artist'
                      ? 'bg-om-accent/15 text-om-accent-bright border-b-2 border-b-om-accent'
                      : 'bg-white/[0.02] text-om-text-secondary hover:bg-white/[0.06] hover:text-om-text'
                  }`}
                >
                  <span className="truncate">Artist</span>
                  {renderSortIcon('artist')}
                </button>

                <button
                  type="button"
                  onClick={() => handleSortHeaderClick('bpm')}
                  title="Sort by BPM"
                  aria-sort={
                    sortKey === 'bpm'
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                  }
                  className={`group/col px-1.5 py-1.5 flex items-center justify-end gap-0.5 border-r border-white/[0.06] transition-colors cursor-pointer ${
                    sortKey === 'bpm'
                      ? 'bg-om-accent/15 text-om-accent-bright border-b-2 border-b-om-accent'
                      : 'bg-om-accent/[0.05] text-om-accent-soft hover:bg-om-accent/10'
                  }`}
                >
                  <span>BPM</span>
                  {renderSortIcon('bpm')}
                </button>

                <button
                  type="button"
                  onClick={() => handleSortHeaderClick('key')}
                  title="Sort by Key (Camelot)"
                  aria-sort={
                    sortKey === 'key'
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                  }
                  className={`group/col px-1.5 py-1.5 flex items-center justify-center gap-0.5 border-r border-white/[0.06] transition-colors cursor-pointer ${
                    sortKey === 'key'
                      ? 'bg-om-accent/15 text-om-accent-bright border-b-2 border-b-om-accent'
                      : 'bg-om-secondary/[0.05] text-om-secondary-bright hover:bg-om-secondary/10'
                  }`}
                >
                  <span>Key</span>
                  {renderSortIcon('key')}
                </button>

                <button
                  type="button"
                  onClick={() => handleSortHeaderClick('length')}
                  title="Sort by Length"
                  aria-sort={
                    sortKey === 'length'
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                  }
                  className={`group/col px-1.5 py-1.5 flex items-center justify-end gap-0.5 border-r border-white/[0.06] transition-colors cursor-pointer ${
                    sortKey === 'length'
                      ? 'bg-om-accent/15 text-om-accent-bright border-b-2 border-b-om-accent'
                      : 'bg-white/[0.03] text-om-text-secondary hover:bg-white/[0.06] hover:text-om-text'
                  }`}
                >
                  <span>Len</span>
                  {renderSortIcon('length')}
                </button>

                <div className="px-1.5 py-1.5 flex items-center justify-center text-om-text-faint">
                  Add
                </div>
              </div>

              {visibleRows.length === 0 ? (
                <div className="h-36 flex items-center justify-center p-4 text-center text-xs text-om-text-faint">
                  {compatibleOnly
                    ? 'No scanned tracks in this folder match the current reference key/BPM.'
                    : searchQuery.trim()
                    ? `No audio files match "${searchQuery}".`
                    : 'No audio files in this folder.'}
                </div>
              ) : (
                <div className="divide-y divide-white/[0.05]">
                  {visibleRows.map(({ trackNo, displayName, artist, file, inPlaylist, meta, compat }) => {
                    const parentDir = getParentFolderPath(file.relativePath);
                    const fileKey = getFolderFileKey(file);
                    const relLower = file.relativePath.toLowerCase();
                    const isAdded = addedPathSet.has(fileKey) || addedPathSet.has(relLower);
                    const isModified = modifiedPathSet.has(fileKey) || modifiedPathSet.has(relLower);
                    const showFolderLocation =
                      (activeRootId === ALL_FOLDERS_KEY && linkedFolders.length > 1) ||
                      (activeSubfolderKey === ALL_FOLDERS_KEY && parentDir !== ROOT_FOLDER_KEY);
                    const locationLabel =
                      activeRootId === ALL_FOLDERS_KEY && linkedFolders.length > 1
                        ? parentDir !== ROOT_FOLDER_KEY
                          ? `${file.folderName ?? 'Folder'} / ${parentDir}`
                          : file.folderName ?? ''
                        : parentDir !== ROOT_FOLDER_KEY
                        ? parentDir
                        : '';

                    return (
                      <div
                        key={fileKey}
                        onDoubleClick={() => {
                          if (!inPlaylist) {
                            onAddFilesToPlaylist([file], file.folderName ?? activeScopeName);
                          }
                        }}
                        className="group grid grid-cols-[44px_minmax(130px,1.2fr)_minmax(100px,0.85fr)_56px_74px_54px_56px] items-stretch hover:bg-om-hover transition-colors"
                      >
                        {/* Track No */}
                        <div
                          className={`px-2 py-2 flex items-center justify-center text-[11px] font-mono tabular-nums border-r border-white/[0.04] ${
                            sortKey === 'trackNo'
                              ? 'bg-om-accent/[0.06] text-om-accent-bright font-semibold'
                              : 'text-om-text-dim'
                          }`}
                        >
                          {String(trackNo).padStart(2, '0')}
                        </div>

                        {/* Title + Badges */}
                        <div
                          className={`min-w-0 px-2.5 py-2 flex flex-col justify-center border-r border-white/[0.04] ${
                            sortKey === 'title' ? 'bg-om-accent/[0.05]' : ''
                          }`}
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <p
                              className="text-xs font-medium text-om-text truncate"
                              title={
                                file.folderName
                                  ? `${file.folderName}/${file.relativePath}`
                                  : file.relativePath
                              }
                            >
                              {displayName}
                            </p>
                            {isAdded && (
                              <span className="px-1 py-0.2 rounded text-[9px] font-mono font-semibold bg-om-accent/15 text-om-accent-bright border border-om-accent/30 shrink-0">
                                NEW
                              </span>
                            )}
                            {isModified && (
                              <span className="px-1 py-0.2 rounded text-[9px] font-mono font-semibold bg-om-secondary/15 text-om-secondary-bright border border-om-secondary/30 shrink-0">
                                UPDATED
                              </span>
                            )}
                            {compat && (
                              <span
                                title={`Fit vs ${activeReference.label}: ${compat.score}% (${compat.keyRelation}, ${
                                  compat.bpmDiffPct >= 0 ? '+' : ''
                                }${compat.bpmDiffPct}% BPM${
                                  compat.isHalfOrDoubleTime ? ' via ½×/2×' : ''
                                })`}
                                className={`px-1 py-0.2 rounded text-[9px] font-mono tabular-nums shrink-0 ${getCompatibilityBadgeStyle(
                                  compat.tier
                                )}`}
                              >
                                {compat.score}%
                              </span>
                            )}
                          </div>
                          {(file.analysisError ||
                            (!meta && file.fileSize > 0) ||
                            (showFolderLocation && locationLabel)) && (
                            <div className="flex items-center gap-1.5 text-[10px] font-mono text-om-text-faint truncate mt-0.5">
                              {file.analysisError ? (
                                <span className="text-om-danger-bright/80">Could not decode</span>
                              ) : !meta ? (
                                <span>{formatFileSize(file.fileSize)}</span>
                              ) : null}
                              {showFolderLocation && locationLabel && (
                                <span className="truncate">{locationLabel}</span>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Artist */}
                        <div
                          className={`min-w-0 px-2.5 py-2 flex items-center text-xs border-r border-white/[0.04] ${
                            sortKey === 'artist'
                              ? 'bg-om-accent/[0.06] text-om-accent-bright font-medium'
                              : artist
                              ? 'text-om-text-secondary'
                              : 'text-om-text-faint'
                          }`}
                          title={artist || undefined}
                        >
                          <span className="truncate">{artist || '—'}</span>
                        </div>

                        {/* BPM */}
                        <div
                          className={`px-1.5 py-2 flex items-center justify-end text-[11px] font-mono tabular-nums border-r border-white/[0.04] ${
                            sortKey === 'bpm'
                              ? 'bg-om-accent/[0.1] text-om-accent-bright font-semibold'
                              : 'bg-om-accent/[0.03] text-om-accent-soft'
                          }`}
                        >
                          {meta ? meta.bpm.toFixed(1) : '—'}
                        </div>

                        {/* Key */}
                        <div
                          className={`px-1.5 py-2 flex items-center justify-center text-[10px] font-mono tabular-nums border-r border-white/[0.04] truncate ${
                            sortKey === 'key'
                              ? 'bg-om-accent/[0.1] text-om-accent-bright font-semibold'
                              : 'bg-om-secondary/[0.03] text-om-secondary-bright'
                          }`}
                          title={meta ? `${meta.musicalKey} (${meta.camelotCode})` : undefined}
                        >
                          {meta ? `${meta.camelotCode} · ${meta.musicalKey}` : '—'}
                        </div>

                        {/* Length */}
                        <div
                          className={`px-1.5 py-2 flex items-center justify-end text-[11px] font-mono tabular-nums border-r border-white/[0.04] ${
                            sortKey === 'length'
                              ? 'bg-om-accent/[0.08] text-om-accent-bright font-semibold'
                              : 'bg-white/[0.015] text-om-text-secondary'
                          }`}
                        >
                          {meta ? formatTimecode(meta.duration) : '—'}
                        </div>

                        {/* Add to Playlist Action */}
                        <div className="px-1.5 py-1.5 flex items-center justify-center">
                          <button
                            type="button"
                            disabled={inPlaylist}
                            onClick={() =>
                              onAddFilesToPlaylist([file], file.folderName ?? activeScopeName)
                            }
                            title={
                              inPlaylist
                                ? 'Already in current playlist'
                                : 'Decode and add track to current playlist'
                            }
                            className={`px-1.5 py-1 rounded text-[10px] font-mono font-medium inline-flex items-center justify-center gap-0.5 transition-colors whitespace-nowrap shrink-0 ${
                              inPlaylist
                                ? 'bg-om-positive/10 text-om-positive cursor-default'
                                : 'bg-om-control-alt text-om-text-secondary hover:bg-om-accent hover:text-om-accent-ink cursor-pointer'
                            }`}
                          >
                            {inPlaylist ? (
                              <Check className="w-3 h-3" />
                            ) : (
                              <>
                                <Plus className="w-3 h-3" />
                                <span>Add</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
