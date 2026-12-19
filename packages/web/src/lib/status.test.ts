import { describe, expect, it } from "vitest";
import { connectionStatusText } from "./status";

describe("connectionStatusText", () => {
  it("names each connection state", () => {
    expect(connectionStatusText("connected")).toBe("Connected");
    expect(connectionStatusText("reconnecting")).toBe("Reconnecting…");
    expect(connectionStatusText("closed")).toBe("Disconnected");
    expect(connectionStatusText("connecting")).toBe("Connecting…");
  });

  it("explains a stop, and an override wins over everything", () => {
    expect(connectionStatusText("closed", "kicked")).toBe("The host removed you from the game.");
    expect(connectionStatusText("closed", "kicked", "Not connected")).toBe("Not connected");
  });
});
