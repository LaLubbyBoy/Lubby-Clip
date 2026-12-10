import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  Film,
  Layers,
  LayoutDashboard,
  Menu,
  Moon,
  Package,
  Plus,
  Settings,
  Sliders,
  Sun,
  X,
} from 'lucide-react';
import type {
  BrandKitConfig,
  ExportQualityPreset,
  GeneratedClip,
  IngestionJobState,
  ScheduledPost,
  VideoProject,
} from './types';
import {
  CREATOR_AVATAR_URL,
  DEFAULT_BRAND_KIT,
} from './data/seedProjects';
import { DashboardView } from './components/DashboardView';
import { ClipsGalleryView } from './components/ClipsGalleryView';
import { CreateImportView } from './components/CreateImportView';
import { ProcessingQueueView } from './components/ProcessingQueueView';
import { VideoEditorView } from './components/VideoEditorView';
import { BatchExportsView } from './components/BatchExportsView';
import { ProjectsAndBrandView } from './components/ProjectsAndBrandView';
import { SchedulerView } from './components/SchedulerView';

type NavSection =
  | 'dashboard'
  | 'create'
  | 'queue'
  | 'clips'
  | 'editor'
  | 'scheduler'
  | 'exports'
  | 'settings';

const BRAND_LOGO_URL = '/assets/aistudio/Gemini_Generated_Image_1xsx2t1xsx2t1xsx_4e430cd3.jpg';
const STORAGE_PROJECTS_KEY = 'lalubbyclipper_projects_v2';
const STORAGE_ACTIVE_PROJECT_KEY = 'lalubbyclipper_active_project_v1';
const STORAGE_BRAND_KEY = 'lalubbyclipper_brand_v1';
const STORAGE_THEME_KEY = 'lalubbyclipper_theme_v1';
const STORAGE_EXPORT_QUALITY_KEY = 'lalubbyclipper_export_quality_v1';

interface ServerJobListSummary extends IngestionJobState {
  hasProject?: boolean;
  projectId?: string;
  projectTitle?: string;
  projectClipCount?: number;
}

function isVerifiedSourceProject(p: VideoProject): boolean {
  return Boolean(
    p &&
      p.sourceId &&
      Array.isArray(p.clips) &&
      p.clips.length > 0 &&
      p.clips.every((c) =>
        Boolean(c && c.sourceId && c.verifiedSourceIntegrity && (c.playbackUrl || c.clipVideoUrl))
      )
  );
}

export default function App() {
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_THEME_KEY);
      return saved ? saved === 'dark' : true;
    } catch {
      return true;
    }
  });

  const [projects, setProjects] = useState<VideoProject[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_PROJECTS_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as VideoProject[];
        if (Array.isArray(parsed)) {
          return parsed.filter(isVerifiedSourceProject);
        }
      }
    } catch {
      // ignore storage errors
    }
    return [];
  });

  const [brandKit, setBrandKit] = useState<BrandKitConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_BRAND_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as BrandKitConfig;
        if ((parsed.defaultPlatform as string) === 'YouTube Shorts') {
          return { ...parsed, defaultPlatform: 'TikTok' };
        }
        return parsed;
      }
    } catch {
      // ignore
    }
    return DEFAULT_BRAND_KIT;
  });

  const [defaultExportQuality, setDefaultExportQuality] = useState<ExportQualityPreset>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_EXPORT_QUALITY_KEY) as ExportQualityPreset | null;
      if (saved === 'original' || saved === '1080p' || saved === '720p' || saved === '480p') {
        return saved;
      }
    } catch {
      // ignore
    }
    return 'original';
  });

  const [activeProjectId, setActiveProjectId] = useState<string>(() => {
    try {
      const savedActive = localStorage.getItem(STORAGE_ACTIVE_PROJECT_KEY);
      if (savedActive && projects.some((p) => p.id === savedActive)) {
        return savedActive;
      }
    } catch {
      // ignore
    }
    return projects[0]?.id || '';
  });

  const [activeNav, setActiveNav] = useState<NavSection>(() => {
    try {
      if (
        sessionStorage.getItem('lalubby_active_job_id') ||
        localStorage.getItem('lalubby_active_job_id')
      ) {
        return 'create';
      }
    } catch {
      // ignore
    }
    return projects.length > 0 ? 'dashboard' : 'create';
  });

  const [jobs, setJobs] = useState<ServerJobListSummary[]>([]);
  const [isRefreshingJobs, setIsRefreshingJobs] = useState(false);
  const [editingClipId, setEditingClipId] = useState<string | null>(null);
  const [pendingScheduleClipId, setPendingScheduleClipId] = useState<string | null>(null);
  const [scheduledPosts, setScheduledPosts] = useState<ScheduledPost[]>([]);
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [pendingAutoUrl, setPendingAutoUrl] = useState<string | null>(null);

  const hydratedJobIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem(STORAGE_THEME_KEY, darkMode ? 'dark' : 'light');
    } catch {
      // ignore
    }
  }, [darkMode]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_PROJECTS_KEY, JSON.stringify(projects));
    } catch {
      // ignore
    }
  }, [projects]);

  useEffect(() => {
    try {
      if (activeProjectId) {
        localStorage.setItem(STORAGE_ACTIVE_PROJECT_KEY, activeProjectId);
      } else {
        localStorage.removeItem(STORAGE_ACTIVE_PROJECT_KEY);
      }
    } catch {
      // ignore
    }
  }, [activeProjectId]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_BRAND_KEY, JSON.stringify(brandKit));
    } catch {
      // ignore
    }
  }, [brandKit]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_EXPORT_QUALITY_KEY, defaultExportQuality);
    } catch {
      // ignore
    }
  }, [defaultExportQuality]);

  const hydrateCompletedJobProject = useCallback(async (jobId: string) => {
    if (hydratedJobIdsRef.current.has(jobId)) return;
    hydratedJobIdsRef.current.add(jobId);
    try {
      const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
      if (!resp.ok) return;
      const fullJob = (await resp.json()) as IngestionJobState;
      const loadedProject = fullJob.project;
      if (!loadedProject || !isVerifiedSourceProject(loadedProject)) return;
      setProjects((prev) => {
        if (prev.some((p) => p.id === loadedProject.id)) return prev;
        return [loadedProject, ...prev];
      });
      setActiveProjectId((prevId) => prevId || loadedProject.id);
    } catch {
      hydratedJobIdsRef.current.delete(jobId);
    }
  }, []);

  const fetchJobsList = useCallback(
    async (showSpinner = false) => {
      if (showSpinner) setIsRefreshingJobs(true);
      try {
        const resp = await fetch('/api/jobs?limit=50');
        if (!resp.ok) return;
        const data = (await resp.json()) as { jobs?: ServerJobListSummary[] };
        const list = Array.isArray(data.jobs) ? data.jobs : [];
        setJobs(list);

        for (const j of list) {
          if (
            j.status === 'completed' &&
            j.hasProject &&
            j.projectId &&
            !hydratedJobIdsRef.current.has(j.jobId)
          ) {
            void hydrateCompletedJobProject(j.jobId);
          }
        }
      } catch {
        // ignore transient network glitches
      } finally {
        if (showSpinner) setIsRefreshingJobs(false);
      }
    },
    [hydrateCompletedJobProject]
  );

  const hasActiveJobs = useMemo(
    () => jobs.some((j) => j.status === 'queued' || j.status === 'processing'),
    [jobs]
  );

  useEffect(() => {
    void fetchJobsList(false);
  }, [fetchJobsList]);

  useEffect(() => {
    const fetchSchedulesSummary = async () => {
      try {
        const resp = await fetch('/api/schedules');
        if (!resp.ok) return;
        const data = (await resp.json()) as { schedules?: ScheduledPost[] };
        if (Array.isArray(data.schedules)) {
          setScheduledPosts(data.schedules);
        }
      } catch {
        // ignore transient errors
      }
    };
    void fetchSchedulesSummary();
    const timer = window.setInterval(() => void fetchSchedulesSummary(), 20000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!hasActiveJobs && activeNav !== 'queue' && activeNav !== 'dashboard' && activeNav !== 'create') {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchJobsList(false);
    }, hasActiveJobs ? 2200 : 8000);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs, activeNav, fetchJobsList]);

  const activeProject = useMemo<VideoProject | null>(() => {
    if (projects.length === 0) return null;
    return projects.find((p) => p.id === activeProjectId) || projects[0] || null;
  }, [projects, activeProjectId]);

  const editingClip = useMemo(() => {
    if (!activeProject) return null;
    if (editingClipId) {
      const found = activeProject.clips.find((c) => c.id === editingClipId);
      if (found) return found;
    }
    return activeProject.clips[0] || null;
  }, [activeProject, editingClipId]);

  const existingProjectUrls = useMemo(() => {
    const urls = new Set<string>();
    for (const p of projects) {
      if (p.sourceUrl) urls.add(p.sourceUrl);
    }
    for (const j of jobs) {
      if (j.status === 'queued' || j.status === 'processing') {
        if (j.url) urls.add(j.url);
      }
    }
    return Array.from(urls);
  }, [projects, jobs]);

  const handleProjectCreated = (newProject: VideoProject) => {
    setProjects((prev) => [newProject, ...prev.filter((p) => p.id !== newProject.id)]);
    setActiveProjectId(newProject.id);
    setSelectedClipIds(newProject.clips.map((c) => c.id));
    setEditingClipId(newProject.clips[0]?.id || null);
    setActiveNav('clips');
    void fetchJobsList(false);
  };

  const handleUpdateClip = (updatedClip: GeneratedClip) => {
    setProjects((prev) =>
      prev.map((p) => {
        if (p.id !== updatedClip.projectId) return p;
        return {
          ...p,
          clips: p.clips.map((c) => (c.id === updatedClip.id ? updatedClip : c)),
        };
      })
    );
  };

  const handleToggleSelectClip = (clipId: string) => {
    setSelectedClipIds((prev) =>
      prev.includes(clipId)
        ? prev.filter((id) => id !== clipId)
        : [...prev, clipId]
    );
  };

  const handleSelectAllClips = () => {
    if (!activeProject) return;
    setSelectedClipIds(activeProject.clips.map((c) => c.id));
  };

  const handleClearSelection = () => {
    setSelectedClipIds([]);
  };

  const handleDeleteProject = (projectId: string) => {
    setProjects((prev) => {
      const next = prev.filter((p) => p.id !== projectId);
      if (activeProjectId === projectId) {
        setActiveProjectId(next[0]?.id || '');
      }
      if (next.length === 0 && activeNav === 'clips') {
        setActiveNav('create');
      }
      return next;
    });
  };

  const handleRetryJob = async (jobId: string) => {
    const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/retry`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (resp.ok) {
      await fetchJobsList(false);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (resp.ok) {
      await fetchJobsList(false);
    }
  };

  const handleOpenJobProject = async (jobId: string) => {
    const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
    if (!resp.ok) return;
    const fullJob = (await resp.json()) as IngestionJobState;
    if (fullJob.project && fullJob.project.clips?.length > 0) {
      setProjects((prev) => {
        const exists = prev.some((p) => p.id === fullJob.project!.id);
        return exists
          ? prev.map((p) => (p.id === fullJob.project!.id ? fullJob.project! : p))
          : [fullJob.project!, ...prev];
      });
      setActiveProjectId(fullJob.project.id);
      setSelectedClipIds(fullJob.project.clips.map((c) => c.id));
      setEditingClipId(fullJob.project.clips[0]?.id || null);
      setActiveNav('clips');
    }
  };

  const activeJobsCount = useMemo(
    () => jobs.filter((j) => j.status === 'queued' || j.status === 'processing').length,
    [jobs]
  );

  const activeScheduledCount = useMemo(
    () => scheduledPosts.filter((s) => s.status === 'Scheduled' || s.status === 'Publishing').length,
    [scheduledPosts]
  );

  const dueScheduledCount = useMemo(
    () => scheduledPosts.filter((s) => s.status === 'Scheduled' && s.dueReached).length,
    [scheduledPosts]
  );

  const navItems: Array<{
    id: NavSection;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'create', label: 'Create & Import', icon: Plus },
    { id: 'queue', label: 'Processing Queue', icon: Layers },
    { id: 'clips', label: 'Generated Clips', icon: Film },
    { id: 'editor', label: 'Video Editor', icon: Sliders },
    { id: 'scheduler', label: 'Posting Scheduler', icon: CalendarClock },
    { id: 'exports', label: 'Batch Exports', icon: Package },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  const breadcrumbLabel =
    navItems.find((item) => item.id === activeNav)?.label || 'Studio';

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 lg:sticky lg:top-0 lg:h-screen border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="h-16 px-5 flex items-center gap-2.5 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <img
            src={BRAND_LOGO_URL}
            alt="LALUBBYCLIPPER logo"
            className="w-8 h-8 rounded-lg object-cover shrink-0 border border-slate-200 dark:border-slate-700"
          />
          <span className="font-display font-extrabold text-base tracking-tight text-slate-900 dark:text-white whitespace-nowrap">
            LALUBBYCLIPPER
          </span>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveNav(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </span>
                {item.id === 'clips' && (
                  <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {activeProject?.clips.length ?? 0}
                  </span>
                )}
                {item.id === 'queue' && activeJobsCount > 0 && (
                  <span className="text-xs font-mono tabular-nums text-amber-600 dark:text-amber-400 font-semibold">
                    {activeJobsCount}
                  </span>
                )}
                {item.id === 'scheduler' && activeScheduledCount > 0 && (
                  <span
                    className={`text-xs font-mono tabular-nums font-semibold ${
                      dueScheduledCount > 0
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {activeScheduledCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Active Project Quick Switcher */}
        <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-2">
          <label
            htmlFor="sidebar-project-select"
            className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
          >
            Active Source Video
          </label>
          <select
            id="sidebar-project-select"
            value={activeProject?.id || ''}
            disabled={projects.length === 0}
            onChange={(e) => {
              setActiveProjectId(e.target.value);
              setSelectedClipIds([]);
            }}
            className="w-full px-2.5 py-2 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white truncate disabled:opacity-50"
          >
            {projects.length === 0 ? (
              <option value="">No source video yet</option>
            ) : (
              projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))
            )}
          </select>

          <div className="pt-2 flex items-center gap-2.5">
            <img
              src={CREATOR_AVATAR_URL}
              alt="Creator studio profile"
              referrerPolicy="no-referrer"
              className="w-8 h-8 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0"
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                {brandKit.brandName}
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {projects.length} {projects.length === 1 ? 'project' : 'projects'} saved
              </p>
            </div>
          </div>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/50"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative w-64 max-w-[80vw] bg-white dark:bg-slate-900 h-full border-r border-slate-200 dark:border-slate-800 flex flex-col p-4">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2.5">
                <img
                  src={BRAND_LOGO_URL}
                  alt="LALUBBYCLIPPER logo"
                  className="w-7 h-7 rounded-lg object-cover shrink-0 border border-slate-200 dark:border-slate-700"
                />
                <span className="font-display font-extrabold text-base text-slate-900 dark:text-white">
                  LALUBBYCLIPPER
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close menu"
                className="p-1.5 rounded-lg text-slate-500"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="mt-4 space-y-1 flex-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = activeNav === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveNav(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium ${
                      active
                        ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 font-semibold'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2.5">
                      <Icon className="w-4 h-4" />
                      <span>{item.label}</span>
                    </span>
                    {item.id === 'queue' && activeJobsCount > 0 && (
                      <span className="text-xs font-mono tabular-nums text-amber-600 dark:text-amber-400 font-semibold">
                        {activeJobsCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar (sticky across desktop, tablet, mobile) */}
        <header className="sticky top-0 z-40 h-16 px-4 sm:px-6 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xs flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200"
            >
              <Menu className="w-4 h-4" />
            </button>

            <div className="flex items-center gap-2 text-xs sm:text-sm text-slate-500 dark:text-slate-400 min-w-0">
              <div className="flex items-center gap-2 lg:hidden shrink-0">
                <img
                  src={BRAND_LOGO_URL}
                  alt="LALUBBYCLIPPER logo"
                  className="w-6 h-6 rounded-md object-cover border border-slate-200 dark:border-slate-700"
                />
                <span className="font-display font-bold text-slate-900 dark:text-white whitespace-nowrap">
                  LALUBBYCLIPPER
                </span>
              </div>
              <span className="hidden lg:inline whitespace-nowrap">Workspace</span>
              <span aria-hidden="true">/</span>
              <span className="font-medium text-slate-900 dark:text-white whitespace-nowrap">
                {breadcrumbLabel}
              </span>
              {activeProject && activeNav === 'clips' && (
                <>
                  <span aria-hidden="true" className="hidden md:inline">/</span>
                  <span className="hidden md:inline truncate max-w-[260px]">
                    {activeProject.title}
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setDarkMode((d) => !d)}
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 transition-colors"
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={() => setActiveNav('create')}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
              New Clip Job
            </button>
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 p-4 sm:p-6">
          {activeNav === 'dashboard' && (
            <DashboardView
              projects={projects}
              jobs={jobs}
              onQuickSubmitUrl={(url) => {
                setPendingAutoUrl(url);
                setActiveNav('create');
              }}
              onOpenProject={(projId) => {
                setActiveProjectId(projId);
                setSelectedClipIds([]);
                setActiveNav('clips');
              }}
              onNavigate={(section) => setActiveNav(section)}
            />
          )}

          {activeNav === 'queue' && (
            <ProcessingQueueView
              jobs={jobs}
              isRefreshing={isRefreshingJobs}
              onRefresh={() => void fetchJobsList(true)}
              onRetryJob={handleRetryJob}
              onCancelJob={handleCancelJob}
              onOpenJobProject={handleOpenJobProject}
              onGoToCreate={() => setActiveNav('create')}
            />
          )}

          {activeNav === 'clips' && (
            activeProject ? (
              <ClipsGalleryView
                project={activeProject}
                brandKit={brandKit}
                selectedClipIds={selectedClipIds}
                onToggleSelectClip={handleToggleSelectClip}
                onSelectAllClips={handleSelectAllClips}
                onClearSelection={handleClearSelection}
                onUpdateClip={handleUpdateClip}
                onQuickPasteUrl={(url) => {
                  setPendingAutoUrl(url);
                  setActiveNav('create');
                }}
                onBackToWorkspace={() => setActiveNav('create')}
                onOpenEditor={(clip) => {
                  setEditingClipId(clip.id);
                  setActiveNav('editor');
                }}
                onScheduleClip={(clip) => {
                  setPendingScheduleClipId(clip.id);
                  setActiveNav('scheduler');
                }}
              />
            ) : (
              <div className="max-w-2xl mx-auto py-16 text-center space-y-4">
                <h2 className="text-xl font-bold text-slate-900 dark:text-white">
                  No Source Video Clipped Yet
                </h2>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  Upload a video file or paste an accessible video link to extract real, playable clips from your exact source footage.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveNav('create')}
                  className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  Import Source Video
                </button>
              </div>
            )
          )}

          {activeNav === 'create' && (
            <CreateImportView
              onProjectCreated={handleProjectCreated}
              defaultPlatform={brandKit.defaultPlatform}
              defaultSubtitlePreset={brandKit.defaultSubtitlePreset}
              existingProjectUrls={existingProjectUrls}
              onBatchQueued={() => {
                void fetchJobsList(true);
                setActiveNav('queue');
              }}
              pendingAutoUrl={pendingAutoUrl}
              onConsumedPendingUrl={() => setPendingAutoUrl(null)}
            />
          )}

          {activeNav === 'editor' && (
            editingClip ? (
              <VideoEditorView
                clip={editingClip}
                brandKit={brandKit}
                onUpdateClip={handleUpdateClip}
                onBackToClips={() => setActiveNav('clips')}
              />
            ) : (
              <div className="max-w-2xl mx-auto py-16 text-center space-y-4">
                <h2 className="text-xl font-bold text-slate-900 dark:text-white">
                  No Clip Selected For Editing
                </h2>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  Generate clips from a submitted source video first, then open any clip in the editor.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveNav('create')}
                  className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-bold rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  Import Source Video
                </button>
              </div>
            )
          )}

          {activeNav === 'scheduler' && (
            <SchedulerView
              projects={projects}
              initialClipId={pendingScheduleClipId}
              onConsumedInitialClip={() => setPendingScheduleClipId(null)}
              onGoToCreate={() => setActiveNav('create')}
              onSchedulesChanged={setScheduledPosts}
            />
          )}

          {activeNav === 'exports' && (
            <BatchExportsView
              projects={projects}
              defaultQuality={defaultExportQuality}
              onGoToCreate={() => setActiveNav('create')}
            />
          )}

          {activeNav === 'settings' && (
            <ProjectsAndBrandView
              mode="settings"
              projects={projects}
              activeProjectId={activeProject?.id || ''}
              brandKit={brandKit}
              defaultExportQuality={defaultExportQuality}
              onUpdateExportQuality={setDefaultExportQuality}
              onSelectProject={(projId) => {
                setActiveProjectId(projId);
                setSelectedClipIds([]);
                setActiveNav('clips');
              }}
              onDeleteProject={handleDeleteProject}
              onUpdateBrandKit={setBrandKit}
              onGoToCreate={() => setActiveNav('create')}
            />
          )}
        </main>
      </div>
    </div>
  );
}

