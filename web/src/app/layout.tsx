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
  themeColor: '#ffffff',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
}

// iOS가 웹을 열기 전에는 기기별 공용 시작 화면을 사용합니다. 가구명은 기기에서만 읽습니다.
const iphoneScreens = [
  [320, 568, 2], [375, 667, 2], [414, 736, 3], [375, 812, 2], [375, 812, 3],
  [390, 844, 3], [393, 852, 3], [402, 874, 3], [414, 896, 2], [414, 896, 3],
  [420, 912, 3], [428, 926, 3], [430, 932, 3], [440, 956, 3],
].map(([width, height, scale]) => ({
  width, height,
  media: `(device-width: ${width}px) and (device-height: ${height}px) and (-webkit-device-pixel-ratio: ${scale}) and (orientation: portrait)`,
  href: `/launch/brand-v2-${width * scale}x${height * scale}.jpg`,
}))

// 시작 이미지와 같은 화면 규격으로 위치를 맞춥니다. WebKit의 첫 innerWidth가
// 0 또는 980이어도 창 크기가 확정될 때 CSS가 다시 평가됩니다.
const iphoneStartupStyles = iphoneScreens.map(({ width, height, media, href }) =>
  `@media ${media} and (width: ${width}px) and (min-height: ${Math.ceil(height * .88)}px) {` +
    `[data-startup-ios]{--startup-iphone-height:${height}px;--startup-poster:url("${href}");--startup-effect-layer:2}` +
    `[data-startup-ios] .startup-iphone-poster{display:block}` +
  `}`
).join('')

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="ko" className={startupFont.variable}>
      <head>
        {/* CSS가 도착하기 전에 현재 화면에 필요한 겨울 배경 한 장만 요청합니다. */}
        <link rel="preload" as="image" href={startupNight.src} media="(aspect-ratio < 2/3)" />
        <link rel="preload" as="image" href={startupTablet.src} media="(orientation: portrait) and (min-aspect-ratio: 2/3)" />
        <link rel="preload" as="image" href={startupWide.src} media="(orientation: landscape)" />
        <link rel="apple-touch-icon" sizes="180x180" href="/icons/household-pajamas-apple-touch.png" />
        <link rel="icon" type="image/png" sizes="192x192" href="/icons/household-pajamas-192.png" />
        <style dangerouslySetInnerHTML={{ __html: iphoneStartupStyles }} />
        {iphoneScreens.map(({ media, href }) => (
          <link key={href} rel="preload" as="image" href={href} media={`${media} and (display-mode: standalone)`} />
        ))}
        {iphoneScreens.map(({ media, href }) => (
          <link key={href} rel="apple-touch-startup-image" media={media} href={href} />
        ))}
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
