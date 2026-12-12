import { useEffect, useState } from 'react';
import {
  getActivity,
  getActivitySummary,
  type ActivityItem,
  type ActivityPage,
  type ActivityType,
  type AuthUser,
  type UserSummary,
} from '../api';

/**
 * Activity history: logins, searches (queries, areas, leads found), exports and
 * imports. Admins see everyone (with a per-user summary); users see their own.
 */

const PAGE_SIZE = 30;

const TYPE_LABEL: Record<ActivityType, string> = {
  search: 'Search',
  export: 'Export',
  import: 'Import',
  login: 'Login',
};

const TYPE_STYLE: Record<ActivityType, string> = {
  search: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300',
  export: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300',
  import: 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300',
  login: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
};

function when(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function duration(from: string, to?: string | null): string | null {
  if (!to) return null;
  const s = Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function Chips({ items, tone = 'gray' }: { items?: string[]; tone?: 'gray' | 'indigo' }) {
  if (!items?.length) return null;
  const cls =
    tone === 'indigo'
      ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300'
      : 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300';
  return (
    <div className="flex flex-wrap gap-1">
      {items.map((x) => (
        <span key={x} className={`rounded px-1.5 py-0.5 text-[11px] ${cls}`}>
          {x}
        </span>
      ))}
    </div>
  );
}

function Details({ a }: { a: ActivityItem }) {
  if (a.type === 'search') {
    const areaCounts = Object.entries(a.leadsByArea ?? {}).sort((x, y) => y[1] - x[1]);
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start gap-2">
          <span className="w-14 shrink-0 text-[11px] uppercase text-gray-400">Queries</span>
          <Chips items={a.queries} tone="indigo" />
        </div>
        <div className="flex items-start gap-2">
          <span className="w-14 shrink-0 text-[11px] uppercase text-gray-400">Areas</span>
          <Chips items={a.areas} />
        </div>
        {a.sources?.length ? (
          <div className="flex items-start gap-2">
            <span className="w-14 shrink-0 text-[11px] uppercase text-gray-400">Sources</span>
            <span className="text-xs text-gray-500">{a.sources.join(', ')}</span>
          </div>
        ) : null}
        {areaCounts.length > 0 && (
          <div className="flex items-start gap-2">
            <span className="w-14 shrink-0 text-[11px] uppercase text-gray-400">Found in</span>
            <span className="text-xs text-gray-600 dark:text-gray-300">
              {areaCounts.map(([city, n]) => `${city}: ${n}`).join(' · ')}
            </span>
          </div>
        )}
      </div>
    );
  }
  if (a.type === 'export') {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-xs text-gray-600 dark:text-gray-300">
          {a.scope === 'selected' ? 'Selected rows' : 'All rows'} as {a.format?.toUpperCase()}
        </span>
        {a.queries?.length ? <Chips items={a.queries} tone="indigo" /> : null}
        {a.areas?.length ? <Chips items={a.areas} /> : null}
      </div>
    );
  }
  if (a.type === 'import') {
    return (
      <span className="text-xs text-gray-600 dark:text-gray-300">
        Avito file <b>{a.fileName}</b> · city {a.areas?.join(', ')}
      </span>
    );
  }
  return <span className="text-xs text-gray-500">Signed in</span>;
}

function Result({ a }: { a: ActivityItem }) {
  if (a.type === 'search') {
    const running = a.status === 'running';
    const dur = duration(a.at, a.finishedAt);
    return (
      <div className="text-right">
        <div className="text-lg font-bold leading-none">{a.leadsFound ?? 0}</div>
        <div className="text-[11px] text-gray-400">leads</div>
        <div
          className={`mt-1 text-[11px] ${
            running ? 'text-indigo-500' : a.status === 'error' ? 'text-red-500' : 'text-gray-400'
          }`}
        >
          {running ? 'running…' : a.status}
          {dur ? ` · ${dur}` : ''}
        </div>
      </div>
    );
  }
  if (a.type === 'export') {
    return (
      <div className="text-right">
        <div className="text-lg font-bold leading-none">{a.count ?? 0}</div>
        <div className="text-[11px] text-gray-400">exported</div>
      </div>
    );
  }
  if (a.type === 'import') {
    return (
      <div className="text-right">
        <div className="text-lg font-bold leading-none">{a.inserted ?? 0}</div>
        <div className="text-[11px] text-gray-400">new of {a.parsed ?? 0}</div>
      </div>
    );
  }
  return null;
}

export default function History({
  user,
  onOpenJob,
}: {
  user: AuthUser;
  onOpenJob: (jobId: string) => void;
}) {
  const isAdmin = user.role === 'admin';
  const [type, setType] = useState<ActivityType | ''>('');
  const [userFilter, setUserFilter] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ActivityPage | null>(null);
  const [summary, setSummary] = useState<UserSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    getActivitySummary().then(setSummary).catch(() => undefined);
  }, [isAdmin]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const t = window.setTimeout(() => {
      getActivity({ page, pageSize: PAGE_SIZE, type, user: userFilter, q })
        .then((d) => {
          if (!cancelled) {
            setData(d);
            setError(null);
          }
        })
        .catch((e: Error) => !cancelled && setError(e.message))
        .finally(() => !cancelled && setLoading(false));
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [page, type, userFilter, q]);

  const card =
    'rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900';
  const input =
    'rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-sm focus:border-indigo-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800';

  return (
    <div className="flex flex-col gap-4">
      {isAdmin && summary.length > 0 && (
        <div className={card}>
          <div className="border-b border-gray-100 px-4 py-3 text-sm font-semibold dark:border-gray-800">
            Team activity
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[11px] uppercase tracking-wide text-gray-400">
                <tr>
                  <th className="px-4 py-2 font-medium">User</th>
                  <th className="px-4 py-2 text-right font-medium">Searches</th>
                  <th className="px-4 py-2 text-right font-medium">Leads found</th>
                  <th className="px-4 py-2 text-right font-medium">Exports</th>
                  <th className="px-4 py-2 text-right font-medium">Leads exported</th>
                  <th className="px-4 py-2 font-medium">Last active</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {summary.map((u) => (
                  <tr
                    key={u.email}
                    onClick={() => {
                      setUserFilter(userFilter === u.email ? '' : u.email);
                      setPage(1);
                    }}
                    className={`cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800/50 ${
                      userFilter === u.email ? 'bg-indigo-50/60 dark:bg-indigo-950/30' : ''
                    }`}
                  >
                    <td className="px-4 py-2">
                      <div className="font-medium">
                        {u.name || u.email}
                        {u.role === 'admin' && (
                          <span className="ml-1.5 rounded bg-gray-100 px-1 py-0.5 text-[10px] uppercase text-gray-500 dark:bg-gray-800">
                            admin
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-gray-400">{u.email}</div>
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">{u.searches}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{u.leadsFound}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{u.exports}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{u.leadsExported}</td>
                    <td className="px-4 py-2 text-xs text-gray-500">{when(u.lastActive)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className={`${card} flex flex-wrap items-center gap-2 p-3`}>
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(1);
          }}
          placeholder="Search queries, areas, users…"
          className={`${input} w-64`}
        />
        <select
          value={type}
          onChange={(e) => {
            setType(e.target.value as ActivityType | '');
            setPage(1);
          }}
          className={input}
        >
          <option value="">All activity</option>
          <option value="search">Searches</option>
          <option value="export">Exports</option>
          <option value="import">Imports</option>
          <option value="login">Logins</option>
        </select>
        {isAdmin && (
          <select
            value={userFilter}
            onChange={(e) => {
              setUserFilter(e.target.value);
              setPage(1);
            }}
            className={input}
          >
            <option value="">All users</option>
            {summary.map((u) => (
              <option key={u.email} value={u.email}>
                {u.name ? `${u.name} (${u.email})` : u.email}
              </option>
            ))}
          </select>
        )}
        <span className="ml-auto text-xs text-gray-400">
          {loading ? 'Loading…' : data ? `${data.total} entries` : ''}
        </span>
      </div>

      {error && (
        <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
          {error}
        </div>
      )}

      <div className={`${card} divide-y divide-gray-100 dark:divide-gray-800`}>
        {data?.items.length === 0 && (
          <div className="p-10 text-center text-sm text-gray-400">No activity yet.</div>
        )}
        {data?.items.map((a) => (
          <div key={a.id} className="flex gap-4 px-4 py-3">
            <div className="w-36 shrink-0">
              <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${TYPE_STYLE[a.type]}`}>
                {TYPE_LABEL[a.type]}
              </span>
              <div className="mt-1.5 text-xs text-gray-500">{when(a.at)}</div>
              {isAdmin && (
                <div className="mt-0.5 truncate text-xs font-medium text-gray-700 dark:text-gray-300" title={a.userEmail}>
                  {a.userName || a.userEmail}
                </div>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <Details a={a} />
            </div>
            <div className="flex w-28 shrink-0 flex-col items-end gap-2">
              <Result a={a} />
              {a.jobId && (a.type === 'search' || a.type === 'import') && (
                <button
                  onClick={() => onOpenJob(a.jobId!)}
                  className="rounded-lg border border-gray-300 px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
                >
                  View leads →
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {data && data.totalPages > 1 && (
        <div className="flex items-center justify-center gap-3 text-sm">
          <button
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page <= 1}
            className="rounded border border-gray-300 px-3 py-1 disabled:opacity-40 dark:border-gray-600"
          >
            Prev
          </button>
          <span className="text-gray-500">
            Page {page} / {data.totalPages}
          </span>
          <button
            onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
            disabled={page >= data.totalPages}
            className="rounded border border-gray-300 px-3 py-1 disabled:opacity-40 dark:border-gray-600"
          >
            Next
          </button>
        </div>
      )}
    </div>
  );
}
