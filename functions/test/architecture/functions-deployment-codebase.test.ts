import { readFileSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../..");
const { functions } = JSON.parse(
  readFileSync(resolve(root, "firebase.json"), "utf8"),
) as {
  functions: Array<{
    source: string;
    codebase: string;
    ignore: string[];
    predeploy?: readonly string[];
  }>;
};

function exportedNames(path: string): readonly string[] {
  const source = readFileSync(resolve(root, path), "utf8");
  return [...source.matchAll(/exports\.([A-Za-z][A-Za-z0-9]*)\s*=/gu)]
    .map((match) => match[1])
    .sort();
}

describe("Functions 대화형 배포 codebase 경계", () => {
  it("결제 수집과 Android 최초 세션 교환을 일반·예약 작업 graph와 분리한다", () => {
    expect(functions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "functions", codebase: "default" }),
        expect.objectContaining({
          source: "functions-payment-capture",
          codebase: "payment-capture",
        }),
        expect.objectContaining({
          source: "functions-access-session",
          codebase: "access-session",
        }),
      ]),
    );

    expect(exportedNames("functions-payment-capture/index.js")).toEqual([
      "addExpenseFromMessage",
      "submitAndroidRawNotification",
      "submitCaptureEnvelope",
    ]);
    expect(exportedNames("functions-access-session/index.js")).toEqual([
      "createWebViewSessionToken",
    ]);

    const defaultIndex = readFileSync(
      resolve(root, "functions/src/index.ts"),
      "utf8",
    );
    for (const interactive of [
      "addExpenseFromMessage",
      "submitAndroidRawNotification",
      "submitCaptureEnvelope",
      "createWebViewSessionToken",
    ]) {
      expect(defaultIndex).not.toContain(interactive);
    }
  });

  it.each(functions)("$codebase 배포에 실행 파일을 남기고 로컬 파일을 제외한다", ({ codebase, source, ignore }) => {
    // Firebase CLI는 디렉터리를 내려갈 때마다 이름에 ignore 패턴을 적용한다.
    const ignored = (path: string) =>
      path.split("/").some(name => ignore.some(pattern => matchesGlob(name, pattern)));
    const excluded = [
      "node_modules", ".git", "firebase-debug.log", "firebase-debug.1.log", "firestore-debug.log",
      ".env", ".env.example-project", ".secret.local", ".secret.local.run.lock",
      "private", "device.gk1", "key.dpapi", "household.backup",
    ];
    if (codebase === "default") {
      excluded.push(
        "src", "scripts", "test", "coverage", "tsconfig.json", "tsconfig.test.json",
        "vitest.config.ts", "tsconfig.tsbuildinfo", "quality-functions.json", "quality-firebase-integration.json",
      );
    }
    const lib = codebase === "default" ? "lib" : "lib/core";
    const { main } = JSON.parse(readFileSync(resolve(root, source, "package.json"), "utf8"));
    const included = [
      "package.json", "package-lock.json", main, `${lib}/index.js`, `${lib}/index.js.map`,
      `${lib}/bootstrap/deployment-marker.json`,
      `${lib}/contracts/operations/scheduled-job-definitions.v1.json`,
      `${lib}/contracts/operations/scheduled-jobs.v1.json`,
    ];
    expect(excluded.filter(path => !ignored(path))).toEqual([]);
    expect(included.filter(ignored)).toEqual([]);
  });

  it("[T-REL-001][REL-001] 각 Functions 배포 진입점은 승인 artifact guard를 거친다", () => {
    expect(functions).not.toHaveLength(0);
    for (const deployment of functions) {
      expect(deployment.predeploy?.some(command =>
        command.includes('deploy-firebase.mjs') && command.includes('--guard'))).toBe(true);
    }
  });
});
