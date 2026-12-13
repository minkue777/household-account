import { resolvePaymentOccurrenceYear } from "../../intake/public";
import type {
  ParseShortcutCardMessageInput,
  ShortcutCardMessageParseResult,
} from "../domain/model/shortcutCardMessage";
import { parseShortcutCardMessage } from "../domain/policies/parseShortcutCardMessage";
import {
  isShortcutNotification,
  parseShortcutNotification,
} from "../domain/policies/shortcutNotification";
import type { ShortcutCardMessageParserInputPort } from "./ports/in/shortcutCardMessageParserInputPort";

class DefaultShortcutCardMessageParserApplication
  implements ShortcutCardMessageParserInputPort
{
  parse(
    input: ParseShortcutCardMessageInput,
  ): ShortcutCardMessageParseResult {
    const parse = isShortcutNotification(input.message)
      ? parseShortcutNotification
      : parseShortcutCardMessage;
    return parse({
      command: input,
      resolveOccurrenceYear: resolvePaymentOccurrenceYear,
    });
  }
}

export function createShortcutCardMessageParserApplication(): ShortcutCardMessageParserInputPort {
  return new DefaultShortcutCardMessageParserApplication();
}
