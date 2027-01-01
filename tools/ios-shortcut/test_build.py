import json
import plistlib
import unittest

from build import build


class ShortcutTemplateTest(unittest.TestCase):
    def setUp(self):
        self.workflow = plistlib.loads(plistlib.dumps(build("family-app"), fmt=plistlib.FMT_BINARY))
        self.actions = self.workflow["WFWorkflowActions"]

    def params(self, name):
        return [a["WFWorkflowActionParameters"] for a in self.actions
                if a["WFWorkflowActionIdentifier"] == "is.workflow.actions." + name]

    def test_only_app_notifications(self):
        trigger, = self.workflow["WFWorkflowTriggers"]
        self.assertEqual(trigger["WFTriggerIdentifier"], "WFNotificationTrigger")
        selected = trigger["WFTriggerSerializedParameters"]["SelectedApps"]
        apps = {a["BundleIdentifier"]: a.get("TeamIdentifier") for a in selected}
        self.assertEqual(len(apps), len(selected))
        self.assertEqual(apps["com.bizplay.seoul.pay.dis"], "NSWJNWC9FS")
        self.assertTrue({"gov.gyeonggi.ggcard", "com.iwilab.KakaoTalk"} <= apps.keys())
        for bundle, team in apps.items():
            with self.subTest(bundle=bundle):
                self.assertRegex(team or "", r"^[A-Z0-9]{10}$")
        self.assertEqual(self.workflow["WFWorkflowImportQuestions"], [])
        serialized = json.dumps(self.workflow)
        for excluded in ("WFMessageTrigger", "clipboard", "SETUP"):
            self.assertNotIn(excluded, serialized)

    def test_storage_and_requests(self):
        store, = self.params("setstoredcontent")
        reads = self.params("getstoredcontent")
        self.assertEqual(len(reads), 2)
        for action in [store, *reads]:
            self.assertIs(action["WFStoredContentGlobalValue"], False)
            self.assertEqual(action["WFStoredContentKey"], "paymentCapture.family-app")
        bodies = []
        for action in self.params("downloadurl"):
            self.assertEqual(action["WFHTTPMethod"], "POST")
            self.assertEqual(action["WFURL"]["Value"], {
                "string": "https://asia-northeast3-family-app.cloudfunctions.net/addExpenseFromMessage"})
            pairs = action["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
            bodies.append({item["WFKey"]["Value"]["string"]: item["WFValue"]["Value"]["string"] for item in pairs})
        self.assertEqual(bodies, [
            {"contractVersion": "shortcut-connection.v1"},
            {"contractVersion": "shortcut-payment.v1", "message": "[가계부 연결 확인]"},
            {"contractVersion": "shortcut-payment.v1", "message": "\ufffc"},
        ])
        self.assertEqual(self.actions[-1]["WFWorkflowActionIdentifier"], "is.workflow.actions.nothing")

    def test_action_references_and_branches(self):
        previous = set()
        groups = []
        for action in self.actions:
            args = action["WFWorkflowActionParameters"]
            if "WFControlFlowMode" in args:
                group = args["GroupingIdentifier"]
                if args["WFControlFlowMode"] == 0:
                    groups.append(group)
                else:
                    self.assertEqual(groups[-1], group)
                    if args["WFControlFlowMode"] == 2:
                        groups.pop()
            def check_ref(obj):
                if "OutputUUID" in obj:
                    self.assertIn(obj["OutputUUID"], previous)
            json.loads(json.dumps(args), object_hook=check_ref)
            if "UUID" in args:
                self.assertNotIn(args["UUID"], previous)
                previous.add(args["UUID"])
        self.assertFalse(groups)


if __name__ == "__main__":
    unittest.main()
