import type { Metadata, Viewport } from 'next'
import localFont from 'next/font/local'
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css'
import './globals.css'
import '@/components/winter/dialogs.css'
import AppProviders from '@/components/AppProviders'
import startupNight from '@/assets/startup-night.webp'
import startupTablet from '@/assets/startup-tablet.webp'
import startupWide from '@/assets/startup-wide.webp'
import { isFirebaseEmulatorSuiteConfigured } from '@/platform/firebase/firebaseEmulatorConfig'
import { firebaseConfig } from '@/platform/firebase/firebasePublicConfig'

const startupFont = localFont({
  src: '../assets/fonts/Jua-Regular.woff2',
  variable: '--font-startup-title',
  display: 'swap',
})

export const metadata: Metadata = {
  title: '모두의 가계부',
  description: '가족 지출 관리 앱',
  manifest: '/manifest.json',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: '모두의 가계부',
  },
  formatDetection: {
    telephone: false,
  },
  other: {
    // 기존 APK(v2.0.12 등)는 이 표식이 있어야 웹 로딩 중에 네이티브 화면을 내리지 않습니다.
    'household-native-startup': 'content-ready-v1',
  },
}

export const viewport: Viewport = {
  themeColor: [
    { media: '(display-mode: standalone)', color: '#061944' },
    { media: 'not all and (display-mode: standalone)', color: '#ffffff' },
  ],
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="ko" className={startupFont.variable}>
      <head>
        {/* 홈 빌드에서 이 짧은 규칙을 첫 리소스보다 앞에 둡니다. 본문이 열리면 기존 스타일이 이어받습니다. */}
        <style data-startup-base="" media="(display-mode: standalone)">{':where(html){background-color:#061944;color-scheme:dark}'}</style>
        {/* CSS가 도착하기 전에 현재 화면에 필요한 겨울 배경 한 장만 요청합니다. */}
        <link rel="preload" as="image" href={startupNight.src} media="(aspect-ratio < 2/3)" />
        <link rel="preload" as="image" href={startupTablet.src} media="(orientation: portrait) and (min-aspect-ratio: 2/3)" />
        <link rel="preload" as="image" href={startupWide.src} media="(orientation: landscape)" />
        <link rel="apple-touch-icon" sizes="180x180" href="/icons/household-pajamas-apple-touch.png" />
        <link rel="icon" type="image/png" sizes="192x192" href="/icons/household-pajamas-192.png" />
        {!isFirebaseEmulatorSuiteConfigured() && <>
          <link rel="preconnect" href="https://securetoken.googleapis.com" crossOrigin="anonymous" />
          <link rel="preconnect" href="https://firestore.googleapis.com" />
          <link rel="preconnect" href={`https://asia-northeast3-${firebaseConfig.projectId}.cloudfunctions.net`} crossOrigin="anonymous" />
        </>}
      </head>
      <body className="min-h-screen">
        <AppProviders>
          {children}
        </AppProviders>
      </body>
    </html>
  )
}
