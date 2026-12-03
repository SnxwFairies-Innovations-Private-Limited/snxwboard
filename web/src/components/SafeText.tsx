import { Fragment } from 'react';
import { SAFE_LINK_REL, splitTextWithSafeLinks } from '../lib/security';

export interface SafeTextProps {
  text: string;
}

/**
 * Renders user- and agent-supplied text safely as plain text nodes, converting
 * only verified http:// and https:// URLs into external links.
 */
export function SafeText({ text }: SafeTextProps) {
  const segments = splitTextWithSafeLinks(text);
  return (
    <>
      {segments.map((segment, index) =>
        segment.type === 'link' ? (
          <a
            key={`${index}-${segment.href}`}
            href={segment.href}
            target="_blank"
            rel={SAFE_LINK_REL}
            className="safe-link break-all"
            onClick={(e) => e.stopPropagation()}
          >
            {segment.label}
          </a>
        ) : (
          <Fragment key={index}>{segment.value}</Fragment>
        ),
      )}
    </>
  );
}
