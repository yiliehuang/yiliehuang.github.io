import { useCallback, useEffect, useState } from 'react';
import type { Tier } from '../lib/shared';

export type Session = { demo: boolean; disposable?: boolean; emailAvailable?: boolean; status: 'guest' | 'closed' | 'active'; user?: Visitor };
export type Visitor = { name: string; email: string; owner: boolean; canOpenAdmin: boolean; models: Tier[]; defaultTier: Tier; web: boolean; canExportWord: boolean; attachmentLimit: number };
export const apiPath = '/api/assistant/';
export async function api<T>(route: string, value?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(apiPath + route, {
    method: value === undefined ? 'GET' : 'POST',
    headers: value === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: value === undefined ? undefined : JSON.stringify(value),
    cache: 'no-store', signal,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'The request could not be completed.');
  return data as T;
}
export const messageOf = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong.';
export const number = (value: number) => new Intl.NumberFormat('en-US').format(value);
export function formatDate(value: Date | string, time = false) {
  try { return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric',
    ...(time ? { hour: 'numeric', minute: '2-digit' as const } : {}), timeZone: 'Asia/Hong_Kong' }).format(new Date(value)); }
  catch { return ''; }
}
export function useData<T>(route: string | null, keepOnReload = false) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(n => n + 1), []);
  useEffect(() => {
    if (!route) return;
    const controller = new AbortController();
    setError('');
    if (!keepOnReload) setValue(null);
    api<T>(route, undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) setValue(value);
    }).catch(error => {
      if (!controller.signal.aborted) setError(messageOf(error));
    });
    return () => controller.abort();
  }, [route, revision, keepOnReload]);
  return { value, error, reload };
}
export type Destination = (view: string, extras?: Record<string, string>) => void;
