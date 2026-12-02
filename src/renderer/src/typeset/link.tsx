import { Popover } from '@base-ui/react/popover';
import { Check, Copy } from 'lucide-react';
import { type AnchorHTMLAttributes, type MouseEvent, useState } from 'react';
import { POPUP_CLASS } from '../components/ui/menu';
import { copyText } from '../lib/clipboard';

export type LinkKind = 'none' | 'fragment' | 'external';

/** A link whose scheme the sanitiser removed has no href; a footnote link points inside the reply. */
export function linkKind(href: string | undefined): LinkKind {
  if (!href) return 'none';
  return href.startsWith('#') ? 'fragment' : 'external';
}

type AnchorProps = AnchorHTMLAttributes<HTMLAnchorElement>;

// Main blocks every navigation, and Locret opens no web pages, so a link in a reply never goes
// anywhere: a click shows where it points and offers to copy it.
export function TypesetLink({ href, children, ...props }: AnchorProps) {
  const kind = linkKind(href);
  if (kind === 'none') return <span {...props}>{children}</span>;
  if (kind === 'fragment') {
    const jump = (event: MouseEvent) => {
      event.preventDefault();
      document.getElementById(decodeURIComponent(href?.slice(1) ?? ''))?.scrollIntoView({ block: 'center' });
    };
    return (
      <a href={href} onClick={jump} {...props}>
        {children}
      </a>
    );
  }
  return (
    <ExternalLink href={href ?? ''} {...props}>
      {children}
    </ExternalLink>
  );
}

function ExternalLink({ href, children, ...props }: AnchorProps & { href: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyText(href);
    setCopied(true);
    setTimeout(() => setCopied(false), 1_500);
  };
  return (
    <Popover.Root onOpenChange={(open) => open || setCopied(false)}>
      <Popover.Trigger
        nativeButton={false}
        render={<a href={href} {...props} data-external-link="" onClick={(event) => event.preventDefault()} />}
      >
        {children}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={6} collisionPadding={12} className="z-40">
          <Popover.Popup
            className={`${POPUP_CLASS} flex max-w-[min(440px,calc(100vw-32px))] items-center gap-1 py-1 pr-1 pl-3`}
          >
            <span className="selectable min-w-0 flex-1 truncate font-sans text-muted text-sm" title={href}>
              {href}
            </span>
            <button
              type="button"
              onClick={() => void copy()}
              className="flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] px-2 font-medium font-sans text-fg text-sm hover:bg-surface-3"
            >
              {copied ? <Check size={13} strokeWidth={2} /> : <Copy size={13} strokeWidth={1.75} />}
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
