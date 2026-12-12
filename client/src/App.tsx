import { useCallback, useEffect, useRef, useState } from 'react';
import type { Country, JobEvent, Lead, SourceInfo } from './types';
import {
  getSources,
  getCountries,
  createJob,
  cancelJob,
  getLeads,
  subscribeJob,
  getToken,
  getMe,
  logout,
  setUnauthorizedHandler,
  type AuthUser,
} from './api';
import SourcePanel, { type SearchConfig } from './components/SourcePanel';
import ProgressLog, { type LogLine } from './components/ProgressLog';
import ResultsTable from './components/ResultsTable';
import ExportBar from './components/ExportBar';
import AvitoImport from './components/AvitoImport';
import Login from './components/Login';
import History from './components/History';

// Queries are written in plain English; the server auto-translates them into
// the selected country's search language (e.g. Russian for Russia) before
// scraping, so these work for any country.
const DEFAULT_QUERIES = [
  'computer store',
  'system integrator',
  'computer repair service',
  'computer components wholesale',
  'mining equipment',
].join('\n');

const PAGE_SIZE = 50;

export default function App() {
  // --- Auth gate ------------------------------------------------------------
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecking, setAuthChecking] = useState(true);

  // On mount: route server 401s back to the login screen, then validate any
  // stored token so a returning user isn't forced to log in again.
  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null));
    if (!getToken()) {
      setAuthChecking(false);
      return;
    }
    getMe()
      .then(setUser)
      .catch(() => setUser(null))
      .finally(() => setAuthChecking(false));
    return () => setUnauthorizedHandler(null);
  }, []);

  const signOut = () => {
    logout();
    setUser(null);
  };

  const [tab, setTab] = useState<'collect' | 'history'>('collect');

  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [countries, setCountries] = useState<Country[]>([]);
  const [config, setConfig] = useState<SearchConfig>({
    sources: [],
    // No locations pre-selected — the user adds their own.
    targets: [],
    queries: DEFAULT_QUERIES,
    // Always collect the maximum available per keyword/place (no UI cap).
    limitPerQuery: 1_000_000,
    enrichEmail: true,
    delayMs: 0,
  });

  const [jobId, setJobId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [leadCount, setLeadCount] = useState(0);

  const [leads, setLeads] = useState<Lead[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  // Show everything — no individual/ИП filtering.
  const excludeIndividuals = false;
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const unsubRef = useRef<(() => void) | null>(null);
  const refetchTimer = useRef<number | null>(null);

  // Load available sources + regions once logged in; default-select enabled sources.
  useEffect(() => {
    if (!user) return;
    getSources()
      .then((s) => {
        setSources(s);
        // Default-check only the two strong, phone-rich map scrapers. The others
        // (OSM, Bing, Google Search, 2GIS) stay available but off by default —
        // tick them when you want extra coverage.
        const DEFAULT_ON = ['yandex', 'google'];
        const enabled = s.filter((x) => x.enabled && DEFAULT_ON.includes(x.id)).map((x) => x.id);
        setConfig((c) => ({ ...c, sources: enabled }));
      })
      .catch(() => undefined);
    getCountries().then(setCountries).catch(() => undefined);
  }, [user]);

  const refreshLeads = useCallback(
    async (id: string, p = page) => {
      try {
        const res = await getLeads(id, { page: p, pageSize: PAGE_SIZE, search, excludeIndividuals });
        setLeads(res.leads);
        setTotal(res.total);
      } catch {
        /* ignore transient */
      }
    },
    [page, search, excludeIndividuals],
  );

  // Re-fetch leads when filters/page change for the active job.
  useEffect(() => {
    if (jobId) void refreshLeads(jobId, page);
  }, [jobId, page, search, excludeIndividuals, refreshLeads]);

  const scheduleRefetch = useCallback(
    (id: string) => {
      if (refetchTimer.current) return; // throttle to ~1/s
      refetchTimer.current = window.setTimeout(() => {
        refetchTimer.current = null;
        void refreshLeads(id, 1);
      }, 1000);
    },
    [refreshLeads],
  );

  const onEvent = useCallback(
    (id: string, e: JobEvent) => {
      if (e.type === 'progress') {
        setProgress({ done: e.done, total: e.total });
        setLeadCount(e.counts.total);
        scheduleRefetch(id);
      } else if (e.type === 'log') {
        setLogs((prev) => [...prev.slice(-200), { level: e.level, message: e.message }]);
      } else if (e.type === 'lead') {
        setLeadCount((n) => n + 1);
        scheduleRefetch(id);
      } else if (e.type === 'done') {
        setLeadCount(e.counts.total);
        setRunning(false);
        setProgress((p) => ({ done: p.total || p.done, total: p.total || p.done }));
        void refreshLeads(id, 1);
        setPage(1);
      } else if (e.type === 'error') {
        setLogs((prev) => [...prev, { level: 'error', message: e.message }]);
        setRunning(false);
      }
    },
    [refreshLeads, scheduleRefetch],
  );

  const start = async () => {
    unsubRef.current?.();
    const queries = config.queries
      .split('\n')
      .map((q) => q.trim())
      .filter(Boolean);
    if (queries.length === 0) return;

    setLogs([]);
    setLeads([]);
    setTotal(0);
    setLeadCount(0);
    setProgress({ done: 0, total: 0 });
    setSelected(new Set());
    setPage(1);
    setRunning(true);

    try {
      const { id } = await createJob({
        sources: config.sources,
        queries,
        targets: config.targets,
        limitPerQuery: config.limitPerQuery,
        enrichEmail: config.enrichEmail,
        delayMs: config.delayMs,
      });
      setJobId(id);
      unsubRef.current = subscribeJob(id, (e) => onEvent(id, e));
    } catch (e) {
      setLogs([{ level: 'error', message: (e as Error).message }]);
      setRunning(false);
    }
  };

  const cancel = async () => {
    if (jobId) await cancelJob(jobId);
    setRunning(false);
  };

  const onAvitoImported = (id: string, inserted: number, parsed: number) => {
    setJobId(id);
    setRunning(false);
    setLogs((prev) => [
      ...prev,
      { level: 'info', message: `Avito import: ${inserted} inserted / ${parsed} parsed` },
    ]);
    setPage(1);
    void refreshLeads(id, 1);
  };

  /** Open a past run (from History) in the results view. */
  const openJob = (id: string) => {
    unsubRef.current?.();
    setLogs([{ level: 'info', message: `Showing results of a previous run (${id})` }]);
    setLeads([]);
    setTotal(0);
    setSelected(new Set());
    setSearch('');
    setPage(1);
    setRunning(false);
    setProgress({ done: 0, total: 0 });
    setJobId(id);
    setTab('collect');
    // Still running? This stream keeps the view live; if finished it just ends.
    unsubRef.current = subscribeJob(id, (e) => onEvent(id, e));
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // Auth gate: show a spinner while validating, then the login screen if needed.
  if (authChecking) {
    return (
      <div className="flex min-h-full items-center justify-center bg-gray-50 text-sm text-gray-400 dark:bg-gray-950">
        Loading…
      </div>
    );
  }
  if (!user) {
    return <Login onLoggedIn={setUser} />;
  }

  return (
    <div className="min-h-full bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b border-gray-200 bg-white/90 px-4 py-3 backdrop-blur dark:border-gray-800 dark:bg-gray-900/90">
        <div className="mx-auto flex max-w-7xl items-center justify-between">
          <div className="flex items-center gap-5">
            <div className="flex items-baseline gap-2.5">
              <span className="text-xl font-bold tracking-tight">
                Grab<span className="text-indigo-600 dark:text-indigo-400">Leads</span>
              </span>
              <span className="hidden text-xs text-gray-400 lg:inline">
                Russian B2B lead finder · for grabatoz.ae
              </span>
            </div>
            <nav className="flex gap-1 rounded-lg bg-gray-100 p-0.5 text-sm dark:bg-gray-800">
              {(
                [
                  ['collect', 'Collect'],
                  ['history', user.role === 'admin' ? 'Activity' : 'My history'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  className={`rounded-md px-3 py-1 font-medium ${
                    tab === key
                      ? 'bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-gray-100'
                      : 'text-gray-500 hover:text-gray-800 dark:hover:text-gray-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </nav>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden rounded-full border border-gray-200 px-2.5 py-0.5 text-[11px] text-gray-500 sm:inline dark:border-gray-700 dark:text-gray-400">
              All results · no filtering
            </span>
            <span className="text-xs text-gray-500 dark:text-gray-400" title={user.email}>
              {user.name || user.email}
              {user.role === 'admin' && (
                <span className="ml-1.5 rounded bg-gray-100 px-1 py-0.5 text-[10px] uppercase dark:bg-gray-800">
                  admin
                </span>
              )}
            </span>
            <button
              onClick={signOut}
              className="rounded-lg border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      {tab === 'history' && (
        <main className="mx-auto max-w-7xl p-4">
          <History user={user} onOpenJob={openJob} />
        </main>
      )}

      <main
        className={`mx-auto grid max-w-7xl grid-cols-1 gap-5 p-4 lg:grid-cols-[320px_minmax(0,1fr)] ${
          tab === 'collect' ? '' : 'hidden'
        }`}
      >
        {/* Left: controls */}
        <aside className="flex flex-col gap-5">
          <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-800 dark:bg-gray-900">
            <SourcePanel
              sources={sources}
              countries={countries}
              config={config}
              onChange={setConfig}
              onStart={start}
              running={running}
              onCancel={cancel}
            />
          </div>
          <AvitoImport onImported={onAvitoImported} />
        </aside>

        {/* Right: progress + results */}
        <section className="flex flex-col gap-4">
          <ProgressLog
            done={progress.done}
            total={progress.total}
            running={running}
            logs={logs}
            leadCount={leadCount}
          />

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white p-3 shadow-sm dark:border-gray-800 dark:bg-gray-900">
            <div className="flex flex-1 items-center gap-3">
              <div className="relative">
                <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400">
                  ⌕
                </span>
                <input
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Search leads…"
                  className="w-56 rounded-lg border border-gray-300 bg-white py-1.5 pl-7 pr-3 text-sm focus:border-indigo-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800"
                />
              </div>
            </div>
            <ExportBar
              jobId={jobId}
              selectedIds={[...selected]}
              excludeIndividuals={excludeIndividuals}
              totalLeads={total}
              onExported={() => {
                // Exported leads are consumed — clear selection and refetch so
                // they drop out of the table and counts.
                setSelected(new Set());
                setPage(1);
                if (jobId) void refreshLeads(jobId, 1);
              }}
            />
          </div>

          <ResultsTable leads={leads} selected={selected} onSelectedChange={setSelected} />

          {/* Pagination */}
          {total > PAGE_SIZE && (
            <div className="flex items-center justify-center gap-3 text-sm">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="rounded border border-gray-300 px-3 py-1 disabled:opacity-40 dark:border-gray-600"
              >
                Prev
              </button>
              <span className="text-gray-500">
                Page {page} / {totalPages} · {total} leads
              </span>
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages}
                className="rounded border border-gray-300 px-3 py-1 disabled:opacity-40 dark:border-gray-600"
              >
                Next
              </button>
            </div>
          )}
        </section>
      </main>

      <footer className="mx-auto max-w-7xl px-4 py-6 text-center text-xs text-gray-400">
        GrabLeads collects business contact data for outreach. Scraped sources are subject to their
        own Terms of Service — use responsibly. No captcha-solving, no personal-data harvesting.
      </footer>
    </div>
  );
}
