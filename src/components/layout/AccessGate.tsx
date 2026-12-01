import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { CardSkeleton } from '@/components/ui/States';
import { areaForPath, usePermissions } from '@/lib/permissions';

/** Shows the page only when the signed-in user's role may open its area. Other pages are shown as normal. */
export function AccessGate({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { loading, error, errorMessage, canAccess, reload } = usePermissions();
  const area = areaForPath(pathname);

  if (!area) return <>{children}</>;
  if (loading) return <CardSkeleton rows={3} />;
  if (error) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold tracking-tight">Your access could not be loaded</h1>
        <div className="card flex flex-wrap items-center justify-between gap-3 p-6">
          <div className="space-y-1">
            <p className="text-sm">The connection to the database is slow or interrupted. Try again in a moment.</p>
            {errorMessage && <p className="font-mono text-xs text-muted-foreground">{errorMessage}</p>}
          </div>
          <button type="button" className="btn-primary" onClick={reload}>
            Try again
          </button>
        </div>
      </div>
    );
  }
  if (!canAccess(area)) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold tracking-tight">No access</h1>
        <div className="card p-6">
          <p className="text-sm">
            Your role does not include <strong>{area}</strong>. Ask an admin to change your access on the Team page.
          </p>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}
