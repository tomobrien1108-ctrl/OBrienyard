import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: "O'Brien Yard",
  description: 'Live container movement board',
  manifest: '/manifest.webmanifest',
  icons: { icon: '/icon.svg', apple: '/apple-touch-icon.png' },
  appleWebApp: { capable: true, title: 'Yard', statusBarStyle: 'black-translucent' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0b0b0b',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-AU" suppressHydrationWarning>
      <head>
        {/* Pick up the saved theme before first paint, so sunlight mode doesn't flash dark. */}
        <script dangerouslySetInnerHTML={{ __html: "try{if(localStorage.getItem('yard-theme')==='sun')document.documentElement.dataset.theme='sun';if(localStorage.getItem('yard-look')==='split')document.documentElement.dataset.look='split'}catch(e){}" }} />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Lato:wght@400;700;900&display=swap" />
      </head>
      <body>{children}</body>
    </html>
  );
}
