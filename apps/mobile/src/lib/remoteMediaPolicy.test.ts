import { describe, expect, it } from "vite-plus/test";

import { resolveMobileMarkdownMediaSource } from "./markdownMediaSource";

describe("remote media policy", () => {
  it("makes embedded remote media unavailable when remote media is blocked", () => {
    const embed = { threadId: undefined, workspaceRoot: "/project", imageEmbed: true };
    const blocked = resolveMobileMarkdownMediaSource("https://example.com/image.png", embed, true);
    expect(blocked).toMatchObject({ access: "unavailable", kind: "image" });
    expect(blocked).not.toHaveProperty("uri");
    expect(
      resolveMobileMarkdownMediaSource("data:image/png;base64,iVBORw0KGgo=", embed, true),
    ).toMatchObject({ access: "direct" });
    expect(
      resolveMobileMarkdownMediaSource(
        "https://example.com/image.png",
        { threadId: undefined, workspaceRoot: "/project" },
        true,
      ),
    ).toMatchObject({ access: "direct" });
    expect(
      resolveMobileMarkdownMediaSource("https://example.com/image.png", embed, false),
    ).toMatchObject({ access: "direct" });
  });
});
