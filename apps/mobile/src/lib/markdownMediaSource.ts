import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import {
  resolveMediaSource,
  type ResolveMediaSourceInput,
} from "@t3tools/client-runtime/media-source";

import { REMOTE_MEDIA_BLOCKED } from "./remoteMediaPolicy";

export function resolveMobileMarkdownMediaSource(
  href: string,
  input: ResolveMediaSourceInput,
  blockRemoteEmbeds: boolean = REMOTE_MEDIA_BLOCKED,
) {
  const media = resolveMediaSource(href, input);
  if (
    blockRemoteEmbeds &&
    input.imageEmbed === true &&
    media?.access === "direct" &&
    /^https?:/i.test(media.uri)
  ) {
    const { uri: _uri, ...rest } = media;
    return { ...rest, access: "unavailable" as const };
  }
  if (media?.access !== "unavailable" || !input.workspaceRoot) return media;
  const source = classifyMarkdownImageSource(href, input.workspaceRoot);
  if (source._tag !== "WorkspaceFile") return media;
  return {
    ...media,
    access: "environment" as const,
    resource: {
      _tag: "draft-workspace-file" as const,
      cwd: input.workspaceRoot,
      path: source.path,
    },
  };
}
