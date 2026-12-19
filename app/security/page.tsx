import type { Metadata } from 'next';
import SecurityLog from '@/components/SecurityLog';
import './security.css';

export const metadata: Metadata = { title: "Security log · O'Brien Yard" };

export default function Page() {
  return <SecurityLog />;
}
