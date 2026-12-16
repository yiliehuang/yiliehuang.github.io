import type { Metadata } from 'next';
import 'katex/dist/katex.min.css';
import './styles.css';

export const metadata: Metadata = {
  title: 'Ask Me',
  description: 'You’re welcome to ask about anything you’re curious about.',
  robots: { index: false, follow: false },
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
