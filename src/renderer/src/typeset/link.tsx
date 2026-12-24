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

/**
 * The site a link really goes to, as a browser reads it: whatever is before an @ is only a user name, and a name
 * in look-alike letters comes out in its xn-- form. Null where there is none, as in a mail address.
 */
export function linkHost(href: string): string | null {
  return URL.parse(href)?.host || null;
}

/** An address with its site first, so cutting its end off cannot make it look like another. */
export function siteFirst(href: string): string {
  const url = URL.parse(href);
  return url?.host ? `${url.host}${url.pathname === '/' ? '' : url.pathname}${url.search}` : href;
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

export function LinkAddress({ href, host }: { href: string; host: string | null }) {
  return (
    <div className="selectable wrap-anywhere max-h-48 min-w-0 flex-1 overflow-y-auto py-1 font-sans text-sm">
      {host && <div className="font-medium text-fg">{host}</div>}
      <div className="text-muted">{href}</div>
    </div>
  );
}

function ExternalLink({ href, children, ...props }: AnchorProps & { href: string }) {
  const host = linkHost(href);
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
            className={`${POPUP_CLASS} flex max-w-[min(440px,calc(100vw-32px))] items-start gap-2 py-1 pr-1 pl-3`}
          >
            {/* Both in full: an address cut short can pass for another site's. */}
            <LinkAddress href={href} host={host} />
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
