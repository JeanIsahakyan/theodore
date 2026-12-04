import { TextIndent } from '@gravity-ui/icons';
import { ToggleButton, Tooltip } from '@heroui/react';
import { observer } from 'mobx-react-lite';
import { useUi } from '../../stores/context';

/** "Hide whitespace" in a diff's toolbar (review, a space's changes): the
 *  remembered `ui.hideWhitespace`, also on `W` and in ⌘K. */
export const WhitespaceToggle = observer(function WhitespaceToggle() {
  const ui = useUi();
  return (
    <Tooltip>
      <ToggleButton
        isIconOnly
        size="sm"
        aria-label="Hide whitespace"
        className="hide-whitespace"
        isSelected={ui.hideWhitespace}
        onChange={(on) => ui.toggleHideWhitespace(on)}
      >
        <TextIndent className="size-4" />
      </ToggleButton>
      <Tooltip.Content>
        {ui.hideWhitespace ? 'Show whitespace changes' : 'Hide whitespace'}{' '}
        <kbd className="ms-1 text-muted">W</kbd>
      </Tooltip.Content>
    </Tooltip>
  );
});
