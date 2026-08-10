import { describe, expect, it } from "vitest";

import { InvalidClientMessageError, parseClientMessage } from "./messages";

describe("parseClientMessage", () => {
  it("accepts bounded attach and input messages", () => {
    expect(parseClientMessage('{"type":"attach","columns":80,"rows":24}')).toEqual({
      type: "attach",
      columns: 80,
      rows: 24,
    });
    expect(parseClientMessage('{"type":"input","keys":"iλ<LT>"}')).toEqual({
      type: "input",
      keys: "iλ<LT>",
    });
  });

  it("accepts the narrow mouse protocol", () => {
    expect(
      parseClientMessage(
        '{"type":"mouse","button":"left","action":"press","modifiers":"C-S-","grid":0,"row":4,"column":7}',
      ),
    ).toMatchObject({ button: "left", action: "press", modifiers: "C-S-", row: 4, column: 7 });
  });

  it.each([
    "not json",
    "null",
    '{"type":"attach","columns":1,"rows":24}',
    '{"type":"focus","focused":"yes"}',
    '{"type":"mouse","button":"side","action":"press","modifiers":"","grid":0,"row":0,"column":0}',
    '{"type":"unknown"}',
  ])("rejects an invalid message: %s", (message) => {
    expect(() => parseClientMessage(message)).toThrow(InvalidClientMessageError);
  });
});

