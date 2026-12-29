// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { memo, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { deferredView } from "./deferred-view";

type Props=ComponentProps<typeof import("./MarkdownMessage").MarkdownMessage>;

// When a renderer is unavailable, React escapes the original text. Do not
// insert unparsed HTML or trust links while waiting for the sanitizer.
const RichText=memo(deferredView<Props>(
  ()=>import("./MarkdownMessage").then(m=>m.MarkdownMessage),
  ({content})=><span className="markdown-plain-preview">{content}</span>,
));

// Coalesce bursts only at the presentation boundary. History, terminal events
// and copy actions keep the authoritative content, even in a background window.
export const MarkdownMessage = memo(function MarkdownMessage(props: Props) {
  const { content, streaming } = props;
  const [painted, setPainted] = useState(content);
  const pending = useRef(content);
  const timer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    pending.current = content;
    if (!streaming || !content.startsWith(painted)) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
      if (painted !== content) setPainted(content);
    } else if (content !== painted && timer.current === undefined) {
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        setPainted(pending.current);
      }, 48);
    }
  }, [content, streaming, painted]);
  useLayoutEffect(() => () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  return <RichText {...props} content={streaming && painted && content.startsWith(painted) ? painted : content} />;
});
