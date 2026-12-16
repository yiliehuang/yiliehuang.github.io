import { redirect } from 'next/navigation';
import { adminViews } from '../lib/shared';
import { Workspace } from './workspace';
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  if (typeof query.view === 'string' && [...adminViews, 'inbox'].includes(query.view)) {
    const destination = new URLSearchParams({ view: query.view });
    for (const key of ['thread', 'day']) if (typeof query[key] === 'string') destination.set(key, query[key]);
    redirect('/admin?' + destination);
  }
  return <Workspace portal="member" />;
}
