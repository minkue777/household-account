import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

// iOS가 웹을 열기 전에는 기기별 공용 시작 화면을 사용합니다. 가구명은 기기에서만 읽습니다.
const iphoneScreens = [
  [320, 568, 2], [375, 667, 2], [414, 736, 3], [375, 812, 2], [375, 812, 3],
  [390, 844, 3], [393, 852, 3], [402, 874, 3], [414, 896, 2], [414, 896, 3],
  [420, 912, 3], [428, 926, 3], [430, 932, 3], [440, 956, 3],
].map(([width, height, scale]) => ({
  height,
  media: `(device-width: ${width}px) and (device-height: ${height}px) and (-webkit-device-pixel-ratio: ${scale}) and (orientation: portrait)`,
  href: `/launch/brand-v3-${width * scale}x${height * scale}.jpg`,
}))

// 외부 CSS가 없어도 하늘과 이름을 같은 위치에 그리도록 작은 미리보기만 포함합니다.
const startupPreview = readFileSync(join(process.cwd(), 'src/assets/startup-night-preview.webp')).toString('base64')
const startupCanvas = readFileSync(join(process.cwd(), 'src/app/iphone-startup.css'), 'utf8')

// 같은 화면에서 확인한 상단 여백이 있으면 창 하단이 움직여도 그림을 옮기지 않습니다.
// 첫 실행에만 전체 높이와 창 높이 차이를 사용합니다. 지원 규격 밖에서는 웹 배치를 유지합니다.
const iphoneStartupStyles = startupCanvas +
  `:where([data-startup-screen]){--startup-preview:url("data:image/webp;base64,${startupPreview}")}` +
  iphoneScreens.map(({ height, media, href }) =>
    `@media ${media} {` +
      `[data-startup-ios]{--startup-iphone-height:${height}px;--startup-top:var(--startup-last-top,calc(100dvh - ${height}px));` +
        `--startup-poster:url("${href}");--startup-effect-layer:2}` +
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
        {/* 홈 빌드에서 이 짧은 규칙을 첫 리소스보다 앞에 둡니다. 본문이 열리면 기존 스타일이 이어받습니다. */}
        <style data-startup-base="" media="(display-mode: standalone)">{':where(html){background-color:#061944;color-scheme:dark}'}</style>
        {iphoneScreens.map(({ media, href }) => (
          <link key={href} rel="preload" as="image" fetchPriority="high" href={href} media={`${media} and (display-mode: standalone)`} />
        ))}
        {/* CSS가 도착하기 전에 현재 화면에 필요한 겨울 배경 한 장만 요청합니다. */}
        <link rel="preload" as="image" href={startupNight.src} media="(aspect-ratio < 2/3)" />
        <link rel="preload" as="image" href={startupTablet.src} media="(orientation: portrait) and (min-aspect-ratio: 2/3)" />
        <link rel="preload" as="image" href={startupWide.src} media="(orientation: landscape)" />
        <link rel="apple-touch-icon" sizes="180x180" href="/icons/household-pajamas-apple-touch.png" />
        <link rel="icon" type="image/png" sizes="192x192" href="/icons/household-pajamas-192.png" />
        <style dangerouslySetInnerHTML={{ __html: iphoneStartupStyles }} />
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
