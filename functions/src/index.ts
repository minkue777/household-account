// CLI 탐색 시에는 전체를 공개하고, 실행 인스턴스에서는 해당 함수만 초기화합니다.
// 전용 codebase인 결제 수집과 Android WebView 세션은 여기서 공개하지 않습니다.
const target = process.env.FUNCTION_TARGET || process.env.FUNCTION_NAME;
const handlers = {
  dispatchBusinessSchedule: () => require("./bootstrap/firebaseBusinessTasks").dispatchBusinessSchedule,
  syncDevicePrivacy: () => require("./bootstrap/firebaseDevicePrivacy").syncDevicePrivacy,
  runAssetAutomationDaily: () => require("./bootstrap/firebaseAssetAutomationScheduledJob").runAssetAutomationDaily,
  runAssetValuationDaily: () => require("./bootstrap/firebaseAssetValuationScheduledJob").runAssetValuationDaily,
  runBillingCostRefresh: () => require("./bootstrap/firebaseBillingCostScheduledJob").runBillingCostRefresh,
  consumeNotificationOutbox: () => require("./bootstrap/firebaseNotificationOutbox").consumeNotificationOutbox,
  reconcileNotificationDeliveries: () => require("./bootstrap/firebaseNotificationOutbox").reconcileNotificationDeliveries,
  runDividendHourly: () => require("./bootstrap/firebaseDividendScheduledJob").runDividendHourly,
  executeAdminAccess: () => require("./bootstrap/firebaseAdminAccess").executeAdminAccess,
  executeHouseholdCommand: () => require("./bootstrap/firebaseHouseholdCommand").executeHouseholdCommand,
  executeHouseholdQuery: () => require("./bootstrap/firebaseHouseholdQuery").executeHouseholdQuery,
  submitNotificationDiagnostic: () => require("./bootstrap/firebaseNotificationDiagnostic").submitNotificationDiagnostic,
  runInstrumentCatalogDaily: () => require("./bootstrap/firebaseScheduledJobs").runInstrumentCatalogDaily,
  runRecurringDaily: () => require("./bootstrap/firebaseScheduledJobs").runRecurringDaily,
  scheduledJobMonitor: () => require("./bootstrap/firebaseScheduledJobs").scheduledJobMonitor,
};

for (const [name, load] of Object.entries(handlers)) {
  if (!target || target === name) exports[name] = load();
}

export {};
