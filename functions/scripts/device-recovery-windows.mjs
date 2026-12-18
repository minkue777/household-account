import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { readProjectConfig } from "./project-config.cjs";

// 코드는 인자, 환경 변수, 터미널, 평문 파일로 전달하지 않습니다.
function dpapi(action, input) {
  const ps = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$source=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$out=[Security.Cryptography.ProtectedData]::" + action + "($source,$null,'CurrentUser')",
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join(";");
  const child = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: input.toString("base64"), windowsHide: true, timeout: 15000,
  });
  if (child.status !== 0 || !child.stdout?.length) throw new Error();
  try { return Buffer.from(child.stdout.toString("ascii"), "base64"); }
  finally { child.stdout.fill(0); }
}

async function run() {
  const [, , action, arg] = process.argv;
  if (process.platform !== "win32" || !isAbsolute(process.env.LOCALAPPDATA)) throw new Error();
  if (action === "self-test") {
    const input = randomBytes(32);
    const sealed = dpapi("Protect", input);
    const opened = dpapi("Unprotect", sealed);
    if (sealed.includes(input) || !timingSafeEqual(input, opened)) throw new Error();
    input.fill(0);
    opened.fill(0);
    console.log("DPAPI_OK");
    return;
  }
  const keepAccount = action === "stage-inbox" && process.argv[4] === "--keep-kms-account";
  if (!arg || process.argv.length !== (keepAccount ? 5 : 4) ||
      !["prepare", "verify", "stage-inbox"].includes(action)) throw new Error();
  // 배포용 환경변수가 남아 있어도 명시적으로 선택한 경우에만 한 계정을 제외합니다.
  const kmsAccountHash = keepAccount ? process.env.DEVICE_KMS_ACCOUNT_HASH : undefined;
  if (keepAccount && !kmsAccountHash) throw new Error("RECOVERY_KMS_ACCOUNT_REQUIRED");
  const id = action === "prepare" ? randomUUID() : arg;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new Error();
  const base = join(await realpath(process.env.LOCALAPPDATA), "Household-account");
  const root = join(base, "recovery");
  const directory = join(root, id);
  const keys = join(base, "private");
  const secretPath = join(keys, id + ".dpapi");
  const { prepareRecovery, verifyRecovery, stageDeviceInbox } = await import("./device-recovery.mjs");
  const prepare = action === "prepare";
  if (prepare) {
    for (const dir of [base, root, keys, directory]) {
      await mkdir(dir, { recursive: dir !== directory });
      if ((await realpath(dir)).toLowerCase() !== dir.toLowerCase()) throw new Error();
    }
    const { projectId } = readProjectConfig();
    const code = randomBytes(32);
    try {
      await writeFile(secretPath, dpapi("Protect", code), { flag: "wx", flush: true });
      const roundTrip = dpapi("Unprotect", await readFile(secretPath));
      try {
        if (!timingSafeEqual(code, roundTrip)) throw new Error();
      } finally { roundTrip.fill(0); }
      await prepareRecovery({ projectId, householdName: arg, directory, code });
    } finally { code.fill(0); }
  }
  const code = dpapi("Unprotect", await readFile(secretPath));
  try {
    const result = await verifyRecovery({ directory, code });
    if (result.verified !== true || !result.counts.categoryCatalog) throw new Error("RECOVERY_CATALOG_REQUIRED");
    if (action === "stage-inbox") {
      const { projectId } = readProjectConfig();
      console.log(JSON.stringify(await stageDeviceInbox({ projectId, directory, code, kmsAccountHash })));
      return;
    }
    if (prepare) {
      const ui = await readFile(new URL("show-recovery.ps1", import.meta.url), "utf8");
      await writeFile(join(directory, "show-recovery.ps1"), "\uFEFF" + ui.replace(/^\uFEFF/, ""), { flag: "wx" });
      await writeFile(join(directory, "open-recovery.cmd"),
        '@echo off\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -STA -File "%~dp0show-recovery.ps1"\r\n',
        { flag: "wx" });
    }
    console.log(JSON.stringify({ id, verified: true, documents: result.documents, encryptedFields: result.encryptedFields }));
  } finally { code.fill(0); }
}

run().catch(error => {
  console.error(/^RECOVERY_[A-Z_]+$/.test(error?.message) ? error.message : "RECOVERY_LOCAL_FAILURE");
  process.exitCode = 1;
});
