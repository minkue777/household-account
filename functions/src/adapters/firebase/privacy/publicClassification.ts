import type { DocumentData, Firestore } from "firebase-admin/firestore";
import { categoryCatalogReference, categoryOptions, readCategoryCatalogDocument } from "../categories/categoryCatalogDocument";
import { invalidateCaptureConfigurationProjection } from "../payment-capture/firebaseCaptureConfigurationProjection";
import { isDeviceOnlyHousehold } from "./deviceOnly";
import { matchesDevicePilot } from "./devicePilot";
import { deviceWorkFor } from "./deviceWork";

function checkRule(rule: DocumentData) {
  const keyword = rule.keyword ?? rule.merchantKeyword;
  const { mapping, normalizedKeywords } = rule;
  if (typeof keyword !== "string" || keyword.split(",").some(token => !token.trim()) ||
      ["keyword", "merchantKeyword", "category", "categoryId", "lifecycle"].some(key =>
        rule[key] !== undefined && typeof rule[key] !== "string") ||
      (rule.exactMatch !== undefined && typeof rule.exactMatch !== "boolean") ||
      (normalizedKeywords !== undefined && (!Array.isArray(normalizedKeywords) ||
        normalizedKeywords.some(value => typeof value !== "string"))) ||
      (mapping !== undefined && (!mapping || typeof mapping !== "object" || Array.isArray(mapping) ||
        Object.entries(mapping).some(([name, value]) =>
          !["merchant", "categoryId", "category", "memo"].includes(name) || typeof value !== "string")))) {
    throw new Error("MERCHANT_RULE_INVALID");
  }
}

// 전체 문서를 쓰는 경우에만 저장 형식을 바꿉니다. 부분 갱신으로 이전 암호문과 평문이 공존하면 안 됩니다.
export function classificationStorage(path: string, data: DocumentData, full: boolean) {
  if (!path.startsWith("households/")) return data;
  const [, id, collection, doc, extra] = path.split("/");
  if (extra || !doc || !["merchantRules", "merchantRuleClaims", "runtimeProjections"].includes(collection)) return data;
  if (!full || !isDeviceOnlyHousehold(id)) {
    if ("publicRuleVersion" in data) throw new Error("MERCHANT_RULE_SCOPE_INVALID");
    return data;
  }
  if (collection === "runtimeProjections" && doc !== "payment-capture-configuration-v1") return data;
  if (data.householdId !== id) throw new Error("MERCHANT_RULE_SCOPE_INVALID");
  if (collection === "merchantRules") checkRule(data);
  if (collection === "merchantRuleClaims" && data.token !== undefined && typeof data.token !== "string") {
    throw new Error("MERCHANT_RULE_INVALID");
  }
  if (collection === "runtimeProjections") {
    for (const rule of data.merchantRules) {
      if (Object.keys(rule).some(key => !["ruleId", "keyword", "matchType", "priority", "active", "mapping"].includes(key))) {
        throw new Error("MERCHANT_RULE_INVALID");
      }
      checkRule(rule);
    }
  }
  return { ...data, publicRuleVersion: 1 };
}

// 이전 규칙 조회에서는 선택 항목의 null을 미입력으로 해석했습니다.
// 알 수 없는 필드나 잘못된 값은 그대로 두어 저장 검증을 우회하지 않습니다.
function legacyRule(data: DocumentData) {
  const rule = { ...data };
  for (const field of ["keyword", "merchantKeyword", "category", "categoryId", "lifecycle", "exactMatch", "normalizedKeywords", "mapping"]) {
    if (rule[field] === null) delete rule[field];
  }
  if (typeof rule.keyword === "string" && !rule.keyword.trim() && rule.merchantKeyword) delete rule.keyword;
  if (rule.mapping && Object.getPrototypeOf(rule.mapping) === Object.prototype) {
    rule.mapping = { ...rule.mapping };
    for (const field of ["merchant", "categoryId", "category", "memo"]) {
      if (rule.mapping[field] === null) delete rule.mapping[field];
    }
  }
  return rule;
}

/** 현재 버전의 등록 기기가 직접 연 설정만 전환합니다. 예산이 든 기존 암호문은 건드리지 않습니다. */
export async function publishClassification(db: Firestore, id: string) {
  const session = deviceWorkFor(id);
  if (!isDeviceOnlyHousehold(id) || !session) throw new Error("DEVICE_VISIT_REQUIRED");
  if (session.publicClassificationReady) return;
  const home = db.doc("households/" + id);
  const config = db.doc("operations/devicePrivacyPilot");
  const catalog = categoryCatalogReference(db, id);
  await db.runTransaction(async tx => {
    const policy = (await tx.get(config)).data();
    if (!matchesDevicePilot(id, policy, (await tx.get(home)).data()) || policy?.inboxReady !== true) {
      throw new Error("DEVICE_VISIT_REQUIRED");
    }
    if (policy.publicClassificationReady === true) return;
    const [current, rules, claims, balances] = await Promise.all([
      tx.get(catalog), tx.get(home.collection("merchantRules")), tx.get(home.collection("merchantRuleClaims")),
      tx.get(home.collection("localCurrencyBalances").select("observedAt", "updatedAt", "balanceVersion", "displayName")),
    ]);
    if (!current.exists) throw new Error("CATEGORY_CATALOG_INVALID");
    const { categories, catalogVersion } = readCategoryCatalogDocument(current.data(), id);
    tx.update(catalog, { categoryOptions: categoryOptions(categories), categoryOptionsVersion: catalogVersion });
    for (const doc of balances.docs) {
      const { observedAt, updatedAt, balanceVersion, displayName } = doc.data();
      if (displayName === undefined && Number.isSafeInteger(balanceVersion) && balanceVersion > 0 &&
          typeof observedAt === "string" && Date.parse(observedAt) <= updatedAt?.toMillis?.()) {
        tx.update(doc.ref, { observationBoundVersion: balanceVersion });
      }
    }
    // 경로로만 소유자를 표시한 과거 문서에만 보완합니다. 명시된 소유자가 다르면 저장을 거부합니다.
    for (const doc of rules.docs) tx.set(doc.ref, { householdId: id, ...legacyRule(doc.data()) });
    for (const doc of claims.docs) tx.set(doc.ref, { householdId: id, ...doc.data() });
    invalidateCaptureConfigurationProjection(tx, db, id);
    tx.update(config, { publicClassificationReady: true });
  });
}
