// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { memo, type ComponentProps } from "react";
import { deferredView } from "./deferred-view";

type Props=ComponentProps<typeof import("./MarkdownMessage").MarkdownMessage>;

// When a renderer is unavailable, React escapes the original text. Do not
// insert unparsed HTML or trust links while waiting for the sanitizer.
export const MarkdownMessage=memo(deferredView<Props>(
  ()=>import("./MarkdownMessage").then(m=>m.MarkdownMessage),
  ({content})=><span className="markdown-plain-preview">{content}</span>,
));
