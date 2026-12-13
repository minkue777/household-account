const nextJest = require('next/jest');

// Unit tests are independent of the developer's Firebase project and build files.
const { projectId, web: example } = require('../config/project.example.json');
const web = { ...example, apiKey: 'AI' + 'za' + 't'.repeat(35) };
const vapidPublicKey = require('node:crypto').createECDH('prime256v1').generateKeys('base64url');
process.env.HOUSEHOLD_WEB_CONFIG = JSON.stringify({ projectId, web, vapidPublicKey });
process.env.NEXT_PUBLIC_FIREBASE_EMULATOR_SUITE = 'false';
process.env.NEXT_PUBLIC_FIREBASE_CONFIG = JSON.stringify(web);
process.env.NEXT_PUBLIC_WEB_PUSH_KEY = vapidPublicKey;

const createJestConfig = nextJest({
  // Next.js 앱의 경로
  dir: './',
});

/** @type {import('jest').Config} */
const customJestConfig = {
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  testEnvironment: 'jest-environment-jsdom',
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
  testPathIgnorePatterns: [
    '<rootDir>/node_modules/',
    '<rootDir>/.next/',
    '<rootDir>/e2e/',
    '<rootDir>/e2e-pwa/', // 실제 production worker는 test:e2e:pwa(Playwright)에서 실행합니다.
    '<rootDir>/e2e-performance/', // 반복 성능 측정은 test:performance:playwright에서 실행합니다.
  ],
  collectCoverageFrom: [
    'src/**/*.{js,jsx,ts,tsx}',
    '!src/**/*.d.ts',
    '!src/app/**', // 페이지는 E2E 테스트로
    '!src/components/**', // 컴포넌트는 별도 설정 필요
    '!src/data/**', // 샘플 데이터
  ],
  coverageThreshold: {
    global: {
      branches: 70,
      functions: 70,
      lines: 70,
      statements: 70,
    },
  },
};

module.exports = createJestConfig(customJestConfig);
