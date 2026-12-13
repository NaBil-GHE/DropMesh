import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DropMesh — Encrypted Peer-to-Peer File Transfer',
  description:
    'Transfer files, folders, and clipboard snippets directly between devices over encrypted WebRTC DataChannels with zero server storage.',
  manifest: '/manifest.json',
  icons: {
    icon: '/icon.svg',
    apple: '/icon.svg',
  },
};

export const viewport: Viewport = {
  themeColor: '#0d1117',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <body className="dm-grid-bg min-h-screen flex flex-col">
        {children}
      </body>
    </html>
  );
}
