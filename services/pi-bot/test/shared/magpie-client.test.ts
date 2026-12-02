import { describe, expect, it } from "vitest";

import { MagpieRemoteClient } from "../../src/shared/magpie-client.js";

describe("MagpieRemoteClient", () => {
  it("normalizes protocol version suffixes off the gateway root URL", () => {
    expect(
      new MagpieRemoteClient({ gatewayUrl: "http://magpie-gateway.flycast/v1", token: "k" })
        .rootUrl,
    ).toBe("http://magpie-gateway.flycast");
    expect(
      new MagpieRemoteClient({ gatewayUrl: "http://magpie-gateway.flycast/v1beta", token: "k" })
        .rootUrl,
    ).toBe("http://magpie-gateway.flycast");
    expect(
      new MagpieRemoteClient({ gatewayUrl: "http://magpie-gateway.flycast/", token: "k" }).rootUrl,
    ).toBe("http://magpie-gateway.flycast");
    expect(
      new MagpieRemoteClient({ gatewayUrl: "http://magpie-gateway.flycast", token: "k" }).rootUrl,
    ).toBe("http://magpie-gateway.flycast");
  });
});
