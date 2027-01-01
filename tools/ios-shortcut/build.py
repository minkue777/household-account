"""iOS 27 단축어 원본 만들기. 공유 전 Mac에서 Apple 서명이 필요합니다."""

import argparse
import json
import plistlib
import re
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent
NAME = json.loads((ROOT / "../../web/src/features/payment-capture/application/sharedShortcut.json")
                  .read_text(encoding="utf-8"))["name"]
CODE = r"\Ahca-link\.v1\.[A-Za-z0-9_-]{43}\z"
CREDENTIAL = (r"\Ahca-shortcut\.v1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-"
              r"[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}\z")
AMOUNT = r"(?<![0-9])(?<![0-9][.,])(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)[ ]?원"
PRIVATE = (r"인\s*증|비밀\s*번호|일회용|본인\s*확인|(?:보안|확인|로그인|인가|접속|승인용)\s*(?:번호|코드)"
           r"|OTP|pass(?:word|code)|(?:verification|security|login|one[- ]time)\s*(?:code|pin)"
           r"|hca-(?:shortcut|link)\.v1\.")
# 앱 선택은 트리거 한 곳에서 관리합니다. 카카오톡 금액은 제목을 제외한 본문에서만 찾습니다.
NOTIFICATION = (r"(?is)(?<=\A[^\r\n]{1,255}\n)"
                r"(?:(?<!\A(?:com\.iwilab\.KakaoTalk|카카오톡|KakaoTalk)\n)"
                rf"|(?=\[카드알림\]\n[^\n]*\n.*{AMOUNT}))"
                rf"(?!.*(?:{PRIVATE}))\[카드알림\]\n(?=.*\S).+\z")


def identifier(label):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "household-account/shortcut/v2/" + label)).upper()


def output(label):
    return {"Type": "ActionOutput", "OutputUUID": identifier(label)}


def text(string, *variables):
    value = {"string": string}
    positions = [i for i, char in enumerate(string) if char == "\ufffc"]
    if positions:
        value["attachmentsByRange"] = {
            "{%d, 1}" % i: variable for i, variable in zip(positions, variables, strict=True)
        }
    return {"Value": value, "WFSerializationType": "WFTextTokenString"}


def notification_field(*properties):
    return {
        "Type": "TriggerOutput", "TriggerIdentifier": "WFNotificationTrigger",
        "Aggrandizements": [{"Type": "WFPropertyVariableAggrandizement", "PropertyName": prop}
                            for prop in properties],
    }


def fields(**entries):
    items = [{"WFKey": text(key), "WFItemType": 0, "WFValue": value} for key, value in entries.items()]
    return {"WFSerializationType": "WFDictionaryFieldValue", "Value": {"WFDictionaryFieldValueItems": items}}


def build(project):
    if not re.fullmatch(r"(?!demo-)[a-z][a-z0-9-]{4,28}[a-z0-9]", project):
        raise ValueError("Firebase 프로젝트 ID를 확인하세요.")
    workflow = json.loads((ROOT / "template.json").read_text(encoding="utf-8"))
    actions = workflow["WFWorkflowActions"] = []
    url = f"https://asia-northeast3-{project}.cloudfunctions.net/addExpenseFromMessage"
    storage = {"WFStoredContentKey": "paymentCapture." + project, "WFStoredContentGlobalValue": False}

    def action(name, label=None, **params):
        if label:
            params["UUID"] = identifier(label)
        actions.append({"WFWorkflowActionIdentifier": "is.workflow.actions." + name,
                        "WFWorkflowActionParameters": params})

    def branch(label, mode=0):
        params = {"GroupingIdentifier": identifier("if-" + label), "WFControlFlowMode": mode}
        if mode == 0:
            params["WFCondition"] = 100  # 값이 있음
            params["WFInput"] = {"Type": "Variable", "Variable": {
                "Value": output(label), "WFSerializationType": "WFTextTokenAttachment"}}
        action("conditional", "end-" + label if mode == 2 else None, **params)

    def post(label, bearer, contract, **body):
        action("downloadurl", label, WFURL=text(url), WFHTTPMethod="POST", WFHTTPBodyType="JSON",
               WFHTTPHeaders=fields(Authorization=text("Bearer \ufffc", output(bearer))),
               WFJSONValues=fields(contractVersion=text(contract), **body), ShowHeaders=True)

    def send_saved(label, message):
        action("getstoredcontent", label + "-saved", **storage)
        key = label + "-bearer"
        action("text.match", key, WFMatchTextPattern=CREDENTIAL,
               text=text("\ufffc", output(label + "-saved")))
        branch(key)
        post(label, key, "shortcut-payment.v1", message=message)
        branch(key, 2)

    # 외부 링크의 입력은 결제 본문이나 서버 주소로 사용하지 않습니다.
    action("text.match", "code", WFMatchTextPattern=CODE, text=text("\ufffc", {"Type": "ExtensionInput"}))
    branch("code")
    action("alert", WFAlertActionTitle="가계부 연결", WFAlertActionCancelButtonShown=True,
           WFAlertActionMessage=text("직접 가계부 설정에서 연결을 시작하셨을 때만 확인을 누르세요. 기존 연결이 있으면 교체됩니다."))
    post("exchange", "code", "shortcut-connection.v1")
    action("text.match", "key", WFMatchTextPattern=CREDENTIAL, text=text("\ufffc", output("exchange")))
    branch("key")
    action("setstoredcontent", WFInput=text("\ufffc", output("key")), **storage)
    send_saved("check", text("[가계부 연결 확인]"))
    branch("key", 1)
    action("alert", WFAlertActionTitle="연결하지 못했어요", WFAlertActionCancelButtonShown=False,
           WFAlertActionMessage=text("가계부에서 다시 연결해 주세요."))
    branch("key", 2)
    branch("code", 1)
    action("text.match", "notification", WFMatchTextPattern=NOTIFICATION, text=text(
        "\ufffc\n[카드알림]\n\ufffc\n\ufffc", notification_field("App", "Bundle Identifier"),
        notification_field("Title"), notification_field("Body")))
    branch("notification")
    send_saved("payment", text("\ufffc", output("notification")))
    branch("notification", 2)
    branch("code", 2)
    # 외부 호출 앱으로 인증 정보나 결제 결과를 돌려주지 않습니다.
    action("nothing")
    return workflow


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("project", help="Firebase 프로젝트 ID")
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    path = args.output / (NAME + ".shortcut")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(plistlib.dumps(build(args.project), fmt=plistlib.FMT_BINARY, sort_keys=False))
    print(path)
