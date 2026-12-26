import type { Metadata } from 'next';
import TabletSetup from '@/components/TabletSetup';

export const metadata: Metadata = { title: "Set up a yard tablet · O'Brien Yard", robots: { index: false, follow: false } };

export default function Page() {
  return <TabletSetup />;
}
