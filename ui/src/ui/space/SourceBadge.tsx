/** The badge of a space automation started (docs/spaces.md "Started by
 *  automation"): the provider's icon, "GitHub: <title>" on hover, and a
 *  click opens the issue, PR, thread or schedule it came from. Shown in
 *  the sidebar row and the space header; a mirrored space carries its
 *  host's source, so it shows there too. */
import { Clock, Hashtag, LogoGithub, Ticket } from '@gravity-ui/icons';
import { Button, Tooltip } from '@heroui/react';
import type { ComponentType, SVGProps } from 'react';
import { openExternal } from '../../core/openExternal';
import type { SpaceSource, SpaceSourceKind } from '../../gen/contract';

export const SOURCE_LABEL: Record<SpaceSourceKind, string> = {
  github: 'GitHub',
  linear: 'Linear',
  slack: 'Slack',
  schedule: 'Schedule',
};

const SOURCE_ICON: Record<
  SpaceSourceKind,
  ComponentType<SVGProps<SVGSVGElement>>
> = {
  github: LogoGithub,
  linear: Ticket,
  slack: Hashtag,
  schedule: Clock,
};

export type BadgeSource = Pick<SpaceSource, 'kind' | 'url' | 'title'>;

/** "GitHub: acme/widgets#12: Fix login", the badge's hover text. */
export function sourceHint(s: BadgeSource): string {
  return `${SOURCE_LABEL[s.kind]}: ${s.title}`;
}

/** Only an https link opens; anything else is shown, never followed. */
export function sourceHref(s: BadgeSource): string | null {
  return s.url.startsWith('https://') ? s.url : null;
}

export function SourceBadge({ source }: { source: BadgeSource }) {
  const Icon = SOURCE_ICON[source.kind] ?? Clock;
  const hint = sourceHint(source);
  const href = sourceHref(source);
  return (
    // Inside a sidebar row: the click opens the link and goes no further.
    <span
      className="space-source inline-flex shrink-0"
      onClick={(e) => e.stopPropagation()}
    >
      <Tooltip>
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          className="size-5 min-w-5 text-muted"
          aria-label={`Started from ${hint}`}
          data-kind={source.kind}
          isDisabled={!href}
          onPress={() => href && openExternal(href)}
        >
          <Icon className="size-3.5" />
        </Button>
        <Tooltip.Content>{hint}</Tooltip.Content>
      </Tooltip>
    </span>
  );
}
